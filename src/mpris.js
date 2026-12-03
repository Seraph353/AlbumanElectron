'use strict';
// MPRIS2 (phase 6): expose playback on the Linux session bus so desktop
// media keys, GNOME/KDE shell widgets and tools like `playerctl` control
// Albuman. The D-Bus wiring lives in createMpris() (requires
// @jellybrick/dbus-next — the maintained fork with a clean dependency
// tree; the original dbus-next drags in a deprecated request chain with
// unfixable critical advisories). Everything the unit tests can reach
// without a bus is kept pure: metadata mapping, repeat/loop status
// mapping and the µs↔s conversions.
//
// Degradation is deliberate: with no session bus (headless, CI,
// unusual setups) createMpris() resolves null and the app runs exactly
// as before — MPRIS is a bonus, never a requirement.
//
// Commands flow through the existing popout relay: main maps MPRIS
// method calls to popout:cmd operations handled by the renderer's
// dispatcher (single engine, one command path).

// --- pure helpers (unit-tested) ---

function secToUs(s) {
  return Math.round((Number(s) || 0) * 1e6);
}
function usToSec(us) {
  return (Number(us) || 0) / 1e6;
}
function repeatToLoop(repeat) {
  return repeat === 'one' ? 'Track' : repeat === 'all' ? 'Playlist' : 'None';
}
function loopToRepeat(loop) {
  return loop === 'Track' ? 'one' : loop === 'Playlist' ? 'all' : 'off';
}

// Build the MPRIS Metadata dict (a{sv}) from a renderer state report.
// state: { current: { title, artist, album }, duration, artFile, index, count }
function buildMetadata(state) {
  const t = (state && state.current) || {};
  const sv = {};
  const put = (k, type, v) => { if (v != null && v !== '') sv[k] = { type, value: v }; };
  // trackid must be a valid object path — one per queue slot
  const idx = Number(state && state.index) || 0;
  sv['mpris:trackid'] = { type: 'o', value: `/org/albuman/track/${Math.max(0, idx)}` };
  if (state && Number.isFinite(state.duration) && state.duration > 0) {
    sv['mpris:length'] = { type: 'x', value: secToUs(state.duration) };
  }
  if (state && state.artFile) {
    // artUrl is fetched by the desktop client itself (same user/filesystem)
    sv['mpris:artUrl'] = { type: 's', value: `file://${encodeURI(state.artFile)}` };
  }
  put('xesam:title', 's', t.title || null);
  if (t.artist) put('xesam:artist', 'as', [t.artist]);
  if (t.album) put('xesam:album', 's', t.album);
  return sv;
}

// --- bus wiring ---

function createMpris({ identity = 'Albuman', onCommand, onError }) {
  let dbus;
  try {
    // lazy require so a broken dependency never blocks the app
    dbus = require('@jellybrick/dbus-next');
  } catch (e) {
    return null;
  }

  const state = {
    playing: false,
    position: 0,      // seconds, as last reported
    reportedAt: Date.now(),
    duration: 0,
    repeat: 'off',
    shuffle: false,
    current: null,
    artFile: null,
    index: 0,
    volume: 1,
  };

  const cmd = (op, extra) => {
    try { onCommand({ op, ...extra }); } catch {}
  };

  let conn = null;
  try {
    conn = dbus.sessionBus();
  } catch (e) {
    return null; // no session bus configured — degrade quietly
  }
  // the connection is established asynchronously: failures (headless
  // machines, vanished bus) surface through the error event, never a
  // throw — surface them to the app's log and keep running without MPRIS
  conn.on('error', (e) => {
    try { onError && onError(e); } catch {}
  });

  const { Interface, ACCESS_READ, ACCESS_READWRITE } = dbus.interface;
  const { Variant } = dbus;
  // The bus marshaller needs real Variant instances for the `v` type —
  // buildMetadata's plain {type,value} map stays pure for unit tests;
  // this converts at the property boundary.
  const toVariantDict = (sv) => {
    const out = {};
    for (const [k, { type, value }] of Object.entries(sv || {})) out[k] = new Variant(type, value);
    return out;
  };
  const estimatedUs = () => {
    if (!state.current) return 0;
    const s = state.playing
      ? Math.min(state.duration || Infinity, state.position + (Date.now() - state.reportedAt) / 1000)
      : state.position;
    return secToUs(s);
  };

  class Player extends Interface {
    // --- methods (prototype functions; args arrive unmarshalled) ---
    Play() { cmd('toggle', { force: 'play' }); }
    Pause() { cmd('toggle', { force: 'pause' }); }
    PlayPause() { cmd('toggle'); }
    Stop() { cmd('stop'); }
    Next() { cmd('next'); }
    Previous() { cmd('prev'); }
    Seek(x) { cmd('seekBy', { seconds: usToSec(x) }); }
    SetPosition(_trackid, x) { cmd('seekAbs', { seconds: usToSec(x) }); }
    // --- property getters/setters ---
    get PlaybackStatus() { return state.playing ? 'Playing' : state.current ? 'Paused' : 'Stopped'; }
    get LoopStatus() { return repeatToLoop(state.repeat); }
    set LoopStatus(v) { cmd('repeatSet', { value: loopToRepeat(String(v)) }); }
    get Shuffle() { return !!state.shuffle; }
    set Shuffle(v) { cmd('shuffleSet', { value: !!v }); }
    get Metadata() { return toVariantDict(buildMetadata(state)); }
    get Position() { return estimatedUs(); }
    get Volume() { return state.volume; }
    set Volume(v) { cmd('volume', { value: Math.min(1, Math.max(0, Number(v))) }); }
    get Rate() { return 1; }
    get CanPlay() { return true; }
    get CanPause() { return true; }
    get CanSeek() { return true; }
    get CanControl() { return true; }
    get CanGoNext() { return true; }
    get CanGoPrevious() { return true; }
    // --- signal (call to emit) ---
    Seeked(x) {}
  }
  Player.configureMembers({
    methods: {
      Play: {}, Pause: {}, PlayPause: {}, Stop: {}, Next: {}, Previous: {},
      Seek: { inSignature: 'x', noReply: true },
      SetPosition: { inSignature: 'ox', noReply: true },
    },
    properties: {
      PlaybackStatus: { signature: 's', access: ACCESS_READ },
      LoopStatus: { signature: 's', access: ACCESS_READWRITE },
      Shuffle: { signature: 'b', access: ACCESS_READWRITE },
      Metadata: { signature: 'a{sv}', access: ACCESS_READ },
      Position: { signature: 'x', access: ACCESS_READ },
      Volume: { signature: 'd', access: ACCESS_READWRITE },
      Rate: { signature: 'd', access: ACCESS_READ },
      CanPlay: { signature: 'b', access: ACCESS_READ },
      CanPause: { signature: 'b', access: ACCESS_READ },
      CanSeek: { signature: 'b', access: ACCESS_READ },
      CanControl: { signature: 'b', access: ACCESS_READ },
      CanGoNext: { signature: 'b', access: ACCESS_READ },
      CanGoPrevious: { signature: 'b', access: ACCESS_READ },
    },
    signals: {
      Seeked: { signature: 'x' },
    },
  });

  class Root extends Interface {
    Raise() { cmd('raise'); }
    Quit() { cmd('quit'); }
    get CanQuit() { return true; }
    get CanRaise() { return true; }
    get HasTrackList() { return false; }
    get Identity() { return identity; }
    get DesktopEntry() { return 'albuman'; }
    get SupportedUriSchemes() { return []; }
    get SupportedMimeTypes() { return []; }
  }
  Root.configureMembers({
    methods: { Raise: {}, Quit: {} },
    properties: {
      CanQuit: { signature: 'b', access: ACCESS_READ },
      CanRaise: { signature: 'b', access: ACCESS_READ },
      HasTrackList: { signature: 'b', access: ACCESS_READ },
      Identity: { signature: 's', access: ACCESS_READ },
      DesktopEntry: { signature: 's', access: ACCESS_READ },
      SupportedUriSchemes: { signature: 'as', access: ACCESS_READ },
      SupportedMimeTypes: { signature: 'as', access: ACCESS_READ },
    },
  });

  const player = new Player('org.mpris.MediaPlayer2.Player');
  const root = new Root('org.mpris.MediaPlayer2');
  // Workaround for the fork's constructor shadowing: it defines
  // $properties/$methods/$signals as instance props (undefined), which
  // hides the prototype members configureMembers wrote. Copy them over.
  for (const iface of [player, root]) {
    const proto = Object.getPrototypeOf(iface);
    for (const key of ['$properties', '$methods', '$signals']) {
      if (iface[key] == null && proto[key] != null) iface[key] = proto[key];
    }
  }
  conn.export('/org/mpris/MediaPlayer2', player);
  conn.export('/org/mpris/MediaPlayer2', root);
  conn.requestName('org.mpris.MediaPlayer2.albuman', dbus.NameFlag.REPLACE_EXISTING)
    .catch(() => {}); // another instance owns the name — still functional

  function emitSeeked(seconds) {
    try { player.Seeked(secToUs(seconds)); } catch {}
  }

  return {
    // Push a renderer state report; position jumps beyond 1.5 s (seek)
    // also emit the Seeked signal.
    update(next) {
      const before = this.estimate();
      Object.assign(state, {
        playing: !!next.playing,
        position: Number(next.position) || 0,
        reportedAt: Date.now(),
        duration: Number(next.duration) || 0,
        repeat: next.repeat || state.repeat,
        shuffle: !!next.shuffle,
        current: next.current || null,
        artFile: next.artFile || null,
        index: Number(next.index) || 0,
        volume: Number.isFinite(next.volume) ? next.volume : state.volume,
      });
      const after = this.estimate();
      if (Math.abs(after - before) > 1.5 && before !== 0) emitSeeked(after);
    },
    // Best-effort current position in seconds (interpolated while playing).
    estimate() {
      if (!state.current) return 0;
      if (!state.playing) return state.position;
      return Math.min(state.duration || Infinity, state.position + (Date.now() - state.reportedAt) / 1000);
    },
    close() {
      try { conn.disconnect(); } catch {}
    },
    // exposed for the smoke spike
    _state: state,
    _player: player,
    _bus: conn,
  };
}

module.exports = {
  createMpris, buildMetadata, repeatToLoop, loopToRepeat, secToUs, usToSec,
};
