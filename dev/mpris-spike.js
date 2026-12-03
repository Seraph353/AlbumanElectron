'use strict';
/* MPRIS smoke spike (not committed as a test): exposes the real
   MPRIS2 interface on the real session bus, then drives it with gdbus
   (glib's standard client) — property Get/Set and method calls
   round-trip through onCommand. Verifies bus ownership, state mapping
   (status/metadata/loop/shuffle), interpolating position and command
   routing. All calls are async because this node process IS the MPRIS
   service — a synchronous client would deadlock the round-trip.
   Usage: node dev/mpris-spike.js */
const { execFile } = require('child_process');
const path = require('path');
const mprisMod = require(path.join(__dirname, '..', 'src', 'mpris'));

let ok = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { ok++; console.log(`  ✔ ${name}${extra ? ' — ' + extra : ''}`); }
  else { fail++; console.error(`  ✘ ${name}${extra ? ' — ' + extra : ''}`); }
}

const G = ['call', '--session', '--dest', 'org.mpris.MediaPlayer2.albuman', '--object-path', '/org/mpris/MediaPlayer2', '--method'];
function gdbus(method, ...args) {
  return new Promise((resolve) => {
    execFile('gdbus', [...G, method, ...args], { encoding: 'utf8', timeout: 15000 }, (err, stdout) => {
      resolve(err ? `ERR: ${(err.stderr || err.message || '').split('\n')[0]}` : stdout);
    });
  });
}
const getProp = (iface, name) => gdbus('org.freedesktop.DBus.Properties.Get', iface, name);
const setProp = (iface, name, value) => gdbus('org.freedesktop.DBus.Properties.Set', iface, name, value);
const player = (method, ...args) => gdbus(`org.mpris.MediaPlayer2.Player.${method}`, ...args);
const rootCall = (method) => gdbus(`org.mpris.MediaPlayer2.${method}`);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const commands = [];
const mpris = mprisMod.createMpris({
  onCommand: (c) => commands.push(c),
});

async function main() {
  if (!mpris) { console.error('no session bus — MPRIS spike needs a desktop session'); process.exit(2); }
  // requestName is async on the bus — let the claim land before querying
  await sleep(1200);

  let out = await getProp('org.mpris.MediaPlayer2.Player', 'PlaybackStatus');
  check('name owned on the session bus (Get works)', !out.startsWith('ERR'), out.trim());
  check('initial PlaybackStatus is Stopped', out.includes("Stopped"));

  mpris.update({
    playing: true, position: 12, duration: 180, repeat: 'all', shuffle: true,
    index: 1,
    current: { title: 'My Track', artist: 'My Artist', album: 'My Album' },
    artFile: '/synthetic/cover.jpg',
  });
  out = await getProp('org.mpris.MediaPlayer2.Player', 'PlaybackStatus');
  check('update() reflects Playing', out.includes("Playing"), out.trim());
  out = await getProp('org.mpris.MediaPlayer2.Player', 'Metadata');
  check('metadata carries title/artist/album/length/artUrl',
    out.includes('My Track') && out.includes('My Artist') && out.includes('My Album') &&
    out.includes('cover.jpg') && out.includes('180000000'),
    out.replace(/\s+/g, ' ').slice(0, 90));
  out = await getProp('org.mpris.MediaPlayer2.Player', 'LoopStatus');
  check('repeat all → LoopStatus Playlist', out.includes("Playlist"), out.trim());
  out = await getProp('org.mpris.MediaPlayer2.Player', 'Shuffle');
  check('shuffle reflected', /\btrue\b/.test(out));

  const p1 = Number(((await getProp('org.mpris.MediaPlayer2.Player', 'Position')).match(/int64 (\d+)/) || [])[1]);
  await sleep(600);
  const p2 = Number(((await getProp('org.mpris.MediaPlayer2.Player', 'Position')).match(/int64 (\d+)/) || [])[1]);
  check('Position interpolates while playing', p2 > p1, `${p1} → ${p2} µs`);

  await player('Next');
  await player('Previous');
  await player('PlayPause');
  await player('Seek', 'int64 5000000');
  await player('SetPosition', "objectpath '/org/albuman/track/1'", 'int64 90000000');
  await setProp('org.mpris.MediaPlayer2.Player', 'Shuffle', '<false>');
  await setProp('org.mpris.MediaPlayer2.Player', 'LoopStatus', '<"Track">');
  await rootCall('Raise');
  await sleep(300);

  const ops = commands.map(c => c.op);
  check('Next command routed', ops.includes('next'), ops.join(','));
  check('Previous command routed', ops.includes('prev'));
  check('PlayPause toggles', ops.includes('toggle'));
  check('Seek routes µs → seconds', commands.some(c => c.op === 'seekBy' && Math.abs(c.seconds - 5) < 0.01),
    JSON.stringify(commands.find(c => c.op === 'seekBy') || {}));
  check('SetPosition routes absolute seek', commands.some(c => c.op === 'seekAbs' && Math.abs(c.seconds - 90) < 0.01));
  check('Shuffle property set routes', commands.some(c => c.op === 'shuffleSet' && c.value === false));
  check('LoopStatus Track → repeat one', commands.some(c => c.op === 'repeatSet' && c.value === 'one'));
  check('Raise routes', ops.includes('raise'));
  const ident = await getProp('org.mpris.MediaPlayer2', 'Identity');
  check('root Identity is Albuman', ident.includes("Albuman"), ident.trim());

  mpris.close();
  console.log(`\nspike: ${ok} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
