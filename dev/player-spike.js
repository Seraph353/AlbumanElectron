'use strict';
/* Phase 1 spike (not committed as a test): runs the real main-process
   protocol layer headlessly — registers albuman-media:// exactly like
   main.js, points the trust root at the local context corpus, and fetches
   through Electron's net.fetch (which exercises protocol.handle the same
   way a renderer does). Verifies 200, Range → 206 + partial bytes,
   403 outside the root, and 416 on bad ranges.
   Usage: node dev/player-spike.js [audioFile] */
const path = require('path');

process.env.ELECTRON_DISABLE_SECURITY_WARNINGS = '1';

const { app, protocol } = require('electron');
const { Readable } = require('stream');
const fs = require('fs');
const media = require(path.join(__dirname, '..', 'src', 'media-protocol'));
const trust = require(path.join(__dirname, '..', 'src', 'trust'));

const corpusRoot = path.join(__dirname, '..', 'context', 'real');
const sample = process.argv[2] ||
  path.join(corpusRoot, 'acloudyskye', 'Real MP3', '01 - Shoots.mp3');

protocol.registerSchemesAsPrivileged([{
  scheme: media.SCHEME,
  privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true },
}]);

let ok = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { ok++; console.log(`  ✔ ${name}${extra ? ' — ' + extra : ''}`); }
  else { fail++; console.error(`  ✘ ${name}${extra ? ' — ' + extra : ''}`); }
}

app.whenReady().then(async () => {
  // same handler shape as main.js registerMediaProtocol()
  protocol.handle(media.SCHEME, (request) => {
    let p;
    try {
      p = media.parseMediaUrl(request.url);
      if (!p) throw new Error('bad media url');
      media.validateMediaPath(p, trust.underRoot);
    } catch {
      return new Response('forbidden', { status: 403 });
    }
    let st;
    try {
      st = fs.statSync(p);
      if (!st.isFile()) throw new Error('not a file');
    } catch {
      return new Response('not found', { status: 404 });
    }
    const size = st.size;
    let range = null;
    try { range = media.parseRange(request.headers.get('range'), size); }
    catch {
      return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
    }
    const start = range ? range.start : 0;
    const end = range ? range.end : size - 1;
    const headers = {
      'Content-Type': media.contentTypeFor(p),
      'Content-Length': String(end - start + 1),
      'Accept-Ranges': 'bytes',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store',
    };
    if (range) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    return new Response(Readable.toWeb(fs.createReadStream(p, { start, end })), {
      status: range ? 206 : 200, headers,
    });
  });

  trust.setLibraryRoot(corpusRoot);
  const url = media.mediaUrlFor(sample);

  console.log(`spike: ${sample}`);
  console.log(`  url: ${url}`);

  const full = await require('electron').net.fetch(url);
  check('200 on full fetch', full.status === 200, `status ${full.status}`);
  check('audio content type', /^audio\//.test(full.headers.get('content-type') || ''),
    full.headers.get('content-type'));
  check('accept-ranges present', full.headers.get('accept-ranges') === 'bytes');
  const realSize = fs.statSync(sample).size;
  check('content-length matches file size', Number(full.headers.get('content-length')) === realSize,
    `${full.headers.get('content-length')} vs ${realSize}`);
  const buf = Buffer.from(await full.arrayBuffer());
  check('body length matches', buf.length === realSize);
  check('body starts with ID3 or fLaC or MPEG sync',
    buf.slice(0, 3).toString('ascii') === 'ID3' || buf.slice(0, 4).toString('ascii') === 'fLaC' ||
    (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0),
    buf.slice(0, 4).toString('ascii'));

  const rangeResp = await require('electron').net.fetch(url, {
    headers: { range: 'bytes=0-4095' },
  });
  const rb = Buffer.from(await rangeResp.arrayBuffer());
  check('206 on range fetch', rangeResp.status === 206, `status ${rangeResp.status}`);
  check('content-range header', rangeResp.headers.get('content-range') === `bytes 0-4095/${realSize}`,
    rangeResp.headers.get('content-range'));
  check('range body length', rb.length === 4096);
  check('range body matches file head', rb.equals(buf.slice(0, 4096)));

  const mid = await require('electron').net.fetch(url, {
    headers: { range: `bytes=${realSize - 100}-` },
  });
  const mb = Buffer.from(await mid.arrayBuffer());
  check('open-ended range near end → 206', mid.status === 206);
  check('suffix body matches file tail', mb.equals(buf.slice(realSize - 100)));

  const outside = media.mediaUrlFor(path.join(__dirname, '..', 'package.json'));
  const denied = await require('electron').net.fetch(outside);
  check('403 outside library root', denied.status === 403, `status ${denied.status}`);

  const badExt = media.mediaUrlFor(path.join(corpusRoot, 'x.cover'));
  const denied2 = await require('electron').net.fetch(badExt);
  check('403 on non-audio extension', denied2.status === 403, `status ${denied2.status}`);

  const unsat = await require('electron').net.fetch(url, {
    headers: { range: `bytes=${realSize + 999999}-` },
  });
  check('416 on unsatisfiable range', unsat.status === 416, `status ${unsat.status}`);
  check('416 content-range */size', unsat.headers.get('content-range') === `bytes */${realSize}`);

  const suffix = await require('electron').net.fetch(url, { headers: { range: 'bytes=-50' } });
  const sb = Buffer.from(await suffix.arrayBuffer());
  check('suffix -50 → 206 with last 50 bytes', suffix.status === 206 && sb.length === 50 &&
    sb.equals(buf.slice(realSize - 50)));

  console.log(`\nspike: ${ok} passed, ${fail} failed`);
  app.exit(fail ? 1 : 0);
}).catch((e) => { console.error(e); app.exit(1); });
