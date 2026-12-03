'use strict';
/* Playback engine (Phase 1): one hidden <audio> element + a Web Audio graph.
   The audio element streams through the albuman-media:// protocol (see
   main.js + src/media-protocol.js); crossOrigin="anonymous" is required so
   the custom scheme counts as CORS-safe and the MediaElementSource — and
   therefore the AnalyserNode used by the visualizer framework (Phase 5) —
   actually receives samples instead of silence.

   The AudioContext is created lazily on the first play call so autoplay
   policy is satisfied by the user gesture that triggered playback.

   Phase 1 keeps a minimal internal track list; Phase 2 replaces the
   internals with src/player/queue-model.js. Exposed as `playerEngine` for
   renderer.js (loaded as a classic script before renderer.js so the
   global lexical binding is shared). */

const playerEngine = (() => {
  const audio = document.createElement('audio');
  audio.crossOrigin = 'anonymous';
  audio.preload = 'auto';
  // One graph, built once per element (createMediaElementSource throws on
  // a second attach): audio → analyser → gain → destination.
  let ctx = null, analyser = null, gain = null;

  let tracks = [];          // [{ path, title, artist, album, duration }]
  let pos = -1;             // index into tracks of the current track
  let volume = 0.9;
  let muted = false;
  const listeners = [];

  const mediaUrlFor = (p) => `albuman-media://media/${encodeURIComponent(String(p || ''))}`;

  function ensureGraph() {
    if (ctx) return;
    ctx = new AudioContext();
    analyser = ctx.createAnalyser();
    analyser.fftSize = 2048;
    analyser.smoothingTimeConstant = 0.8;
    gain = ctx.createGain();
    gain.gain.value = muted ? 0 : volume;
    const src = ctx.createMediaElementSource(audio);
    src.connect(analyser);
    analyser.connect(gain);
    gain.connect(ctx.destination);
  }

  function current() {
    return (pos >= 0 && pos < tracks.length) ? tracks[pos] : null;
  }

  function emit(ev, detail) {
    const snap = snapshot();
    for (const fn of listeners) fn(snap, ev, detail);
  }

  function snapshot() {
    const t = current();
    return {
      playing: !audio.paused && !audio.ended,
      current: t,
      index: pos,
      count: tracks.length,
      position: audio.currentTime || 0,
      duration: Number.isFinite(audio.duration) ? audio.duration : (t ? (t.duration || 0) : 0),
      volume,
      muted,
      // Web Audio side (null until the first play created the context):
      analyser,
      context: ctx,
    };
  }

  function load(index, autoplay = true) {
    if (!tracks.length || index < 0 || index >= tracks.length) return;
    pos = index;
    const t = tracks[pos];
    ensureGraph();
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    audio.src = mediaUrlFor(t.path);
    if (autoplay) audio.play().catch(() => {});
    emit('track');
  }

  // Wire element events once.
  audio.addEventListener('ended', () => {
    if (pos + 1 < tracks.length) load(pos + 1);
    else emit('ended');
  });
  audio.addEventListener('timeupdate', () => emit('time'));
  audio.addEventListener('play', () => emit('play'));
  audio.addEventListener('pause', () => emit('pause'));
  audio.addEventListener('error', () => {
    const t = current();
    emit('error', t ? `could not play ${t.title}` : 'playback error');
  });

  return {
    // Start a playback session: an ordered list of track refs and the index
    // to play. Tracks must come from the library scan (paths inside the
    // root — the protocol re-checks them in main regardless).
    play(list, index = 0) {
      tracks = Array.isArray(list) ? list.slice() : [];
      if (!tracks.length) return;
      load(Math.min(Math.max(0, index), tracks.length - 1));
    },
    toggle() {
      ensureGraph();
      if (ctx.state === 'suspended') ctx.resume().catch(() => {});
      if (!audio.src) { if (tracks.length) load(Math.max(0, pos)); return; }
      if (audio.paused) audio.play().catch(() => {});
      else audio.pause();
    },
    next() { if (pos + 1 < tracks.length) load(pos + 1); },
    prev() {
      // Standard behaviour: restart if more than 3 s in, else previous.
      if (audio.currentTime > 3) { audio.currentTime = 0; return; }
      if (pos > 0) load(pos - 1);
      else audio.currentTime = 0;
    },
    seek(seconds) {
      if (!Number.isFinite(audio.duration)) return;
      const t = Math.min(Math.max(0, Number(seconds) || 0), audio.duration);
      audio.currentTime = t;
      emit('time');
    },
    setVolume(v) {
      volume = Math.min(1, Math.max(0, Number(v)));
      muted = false;
      if (gain) gain.gain.value = volume;
      else audio.volume = volume;
      emit('volume');
    },
    toggleMute() {
      muted = !muted;
      if (gain) gain.gain.value = muted ? 0 : volume;
      audio.muted = muted;
      emit('volume');
    },
    stop() {
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
      tracks = []; pos = -1;
      emit('stop');
    },
    on(fn) {
      listeners.push(fn);
      return () => {
        const i = listeners.indexOf(fn);
        if (i >= 0) listeners.splice(i, 1);
      };
    },
    snapshot,
    analyserNode() { return analyser; },
    audioContext() { return ctx; },
  };
})();
