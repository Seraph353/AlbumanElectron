'use strict';
/* Playback engine: one hidden <audio> element + a Web Audio graph, driven
   by the pure queue model (src/player/queue-model.js — loaded as a classic
   script; renderer scripts cannot require()). The audio element streams
   through the albuman-media:// protocol (see main.js +
   src/media-protocol.js); crossOrigin="anonymous" is required so the
   custom scheme counts as CORS-safe and the MediaElementSource — and with
   it the visualizer AnalyserNode — actually receives samples instead of
   silence. The AudioContext is created lazily on the first play so the
   autoplay policy is satisfied by the user gesture that started it.

   Mode separation (owner rule): this engine is the single playback brain.
   Everything that mutates the queue lives behind its API and is only
   reachable from the player shell; the manager shell gets a read-only
   view of the running session. Session persistence (queue between
   launches) flows through player:saveState/player:loadState (main writes
   the fixed player_state.json via src/player-state.js). */

const playerEngine = (() => {
  const audio = document.createElement('audio');
  audio.crossOrigin = 'anonymous';
  audio.preload = 'auto';
  // One graph, built once per element (createMediaElementSource throws on
  // a second attach): audio → analyser → gain → destination.
  let ctx = null, analyser = null, gain = null;

  const model = new AlbumanQueue.QueueModel();
  let libRoot = null;          // set by the renderer once the library loads
  let volume = 0.9;
  let muted = false;
  const listeners = [];
  let lastSave = 0;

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

  function current() { return model.current(); }

  function emit(ev, detail) {
    for (const fn of listeners) fn(snapshot(), ev, detail);
  }

  function snapshot() {
    const t = current();
    return {
      playing: !audio.paused && !audio.ended && !!audio.src,
      hasSession: !!audio.src || model.items.length > 0,
      current: t,
      index: model.pos,          // position in the play order
      queue: model.snapshot(),   // { items, order, pos, shuffle, repeat, seed }
      position: audio.currentTime || 0,
      duration: Number.isFinite(audio.duration) ? audio.duration : (t ? (t.duration || 0) : 0),
      volume,
      muted,
      analyser,                  // null until the first play built the graph
      context: ctx,
    };
  }

  function save(force = false) {
    if (!libRoot) return;
    const now = Date.now();
    if (!force && now - lastSave < 4000) return;
    lastSave = now;
    const t = current();
    api('player:saveState', {
      root: libRoot,
      queue: model.snapshot(),
      position: (t && !audio.paused) ? (audio.currentTime || 0) : (audio.currentTime || 0),
      volume,
      muted,
    }).catch(() => {});
  }

  // Load the model's current track into the element. autoplay=false
  // restores a saved session paused at the saved position.
  function loadCurrent(autoplay = true, seekTo = null) {
    const t = current();
    if (!t) return;
    ensureGraph();
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    const url = mediaUrlFor(t.path);
    const fresh = audio.src !== url;
    if (fresh) audio.src = url;
    const onReady = () => {
      if (seekTo != null && Number.isFinite(audio.duration)) {
        audio.currentTime = Math.min(seekTo, Math.max(0, audio.duration - 0.5));
      }
      if (autoplay) audio.play().catch(() => {});
      audio.removeEventListener('loadedmetadata', onReady);
    };
    if (fresh) {
      audio.addEventListener('loadedmetadata', onReady);
      audio.load();
    } else {
      onReady();
    }
    emit('track');
    save(true);
  }

  // Wire element events once.
  audio.addEventListener('ended', () => {
    const nxt = model.next();
    if (nxt) loadCurrent(true);
    else emit('ended');
  });
  audio.addEventListener('timeupdate', () => { emit('time'); save(); });
  audio.addEventListener('play', () => { emit('play'); save(true); });
  audio.addEventListener('pause', () => { emit('pause'); save(true); });
  audio.addEventListener('error', () => {
    const t = current();
    emit('error', t ? `could not play ${t.title}` : 'playback error');
  });
  window.addEventListener('beforeunload', () => save(true));

  return {
    // Called by the renderer once a library root is loaded — sessions are
    // per-root; switching roots drops the old root's session, and only a
    // state saved under the new root is restored afterwards.
    setRoot(root) {
      if (libRoot === root) return;
      libRoot = root;
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
      model.setItems([]);
      emit('queue');
    },
    // Start a session: ordered track refs + the position to start at.
    // Player shell only — the manager shell has no enqueue surface.
    play(list, index = 0) {
      if (!Array.isArray(list) || !list.length) return;
      model.setItems(list, index);
      loadCurrent(true);
    },
    restore(state) {
      try {
        model.restore(state.queue || {});
        volume = Number.isFinite(state.volume) ? Math.min(1, Math.max(0, state.volume)) : volume;
        loadCurrent(false, Number(state.position) || 0);
        emit('restored');
      } catch { /* corrupt state — start fresh */ }
    },
    toggle() {
      ensureGraph();
      if (ctx.state === 'suspended') ctx.resume().catch(() => {});
      if (!audio.src) { loadCurrent(true); return; }
      if (audio.paused) audio.play().catch(() => {});
      else audio.pause();
    },
    next() {
      const nxt = model.next();
      if (nxt) loadCurrent(true);
      else if (model.repeat === 'off') { audio.pause(); emit('ended'); }
    },
    prev() {
      // Standard behaviour: restart if more than 3 s in, else previous.
      if (audio.currentTime > 3) { audio.currentTime = 0; emit('time'); return; }
      const p = model.prev();
      if (p) loadCurrent(true);
    },
    seek(seconds) {
      if (!Number.isFinite(audio.duration)) return;
      audio.currentTime = Math.min(Math.max(0, Number(seconds) || 0), audio.duration);
      emit('time');
      save(true);
    },
    setVolume(v) {
      volume = Math.min(1, Math.max(0, Number(v)));
      muted = false;
      if (gain) gain.gain.value = volume;
      audio.muted = false;
      emit('volume');
      save(true);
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
      this.clearQueue();
      emit('stop');
    },
    // --- queue surface (player shell; manager shell reads only) ---
    addToQueue(list) {
      const n = model.append(list);
      if (n) { emit('queue'); save(true); }
      return n;
    },
    playNext(list) {
      const n = model.insertNext(list);
      if (n) { emit('queue'); save(true); }
      return n;
    },
    removeQueueItem(itemIndex) {
      const before = current();
      const ok = model.removeAt(itemIndex);
      if (!ok) return false;
      const after = current();
      if (before !== after) loadCurrent(!audio.paused);
      else if (!model.items.length) { audio.pause(); audio.removeAttribute('src'); }
      emit('queue');
      save(true);
      return true;
    },
    reorderQueue(from, to) {
      const ok = model.reorder(from, to);
      if (ok) { emit('queue'); save(true); }
      return ok;
    },
    // Move a queue row within the displayed (play) order — drag & drop
    // and the up/down controls. Positions are display positions; moving
    // the current row repositions playback (the track keeps playing).
    moveQueueRow(fromPos, toPos) {
      const before = current();
      const ok = model.moveOrder(fromPos, toPos);
      if (!ok) return false;
      if (before && current() !== before) loadCurrent(!audio.paused);
      emit('queue');
      save(true);
      return true;
    },
    jumpToItem(itemIndex) {
      const t = model.jumpToItem(itemIndex);
      if (t) loadCurrent(true);
      return !!t;
    },
    setShuffle(on) {
      const cur = current();
      model.setShuffle(!!on);
      // the model keeps the current track; nothing reloads unless empty
      if (!cur && model.items.length) loadCurrent(true);
      else if (cur && current() !== cur) loadCurrent(!audio.paused);
      emit('queue');
      save(true);
      return model.shuffle;
    },
    setRepeat(mode) {
      model.setRepeat(mode);
      emit('queue');
      save(true);
      return model.repeat;
    },
    clearQueue() {
      model.setItems([]);
      emit('queue');
      save(true);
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
