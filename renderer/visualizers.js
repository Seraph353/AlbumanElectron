'use strict';
/* Visualizer framework (phase 5): a small registry of canvas-2D
   renderers driven by the playback engine's AnalyserNode. Zero
   dependencies, no Electron — loaded as a classic script by both
   renderer windows; CJS export for unit tests.

   A visualizer def: { name, label, draw(ctx, frame) } where frame is
   { freq, time, w, h, accent, state } (freq/time are Uint8Arrays,
   state is per-instance scratch space). The host creates an instance
   with create(name, canvas, getAnalyser) which owns the rAF loop,
   resize handling and frame buffers; drawing only ever sees ready
   values. With no analyser (nothing played this session) the frame
   carries nulls and the framework paints an idle baseline, so every
   visualizer degrades gracefully. */

const AlbumanViz = (() => {
  const defs = new Map();

  function register(def) {
    if (!def || typeof def.name !== 'string' || typeof def.draw !== 'function') {
      throw new Error('bad visualizer def');
    }
    defs.set(def.name, def);
  }

  // --- built-ins (accent colour comes from the active theme) ---

  // Spectrum bars over the lower half of the spectrum, alpha by energy.
  register({
    name: 'bars',
    label: 'Spectrum bars',
    draw(ctx, f) {
      const bins = 56;
      const bw = f.w / bins;
      for (let i = 0; i < bins; i++) {
        // slight log tilt so the bass does not dominate the picture
        const idx = Math.floor(Math.pow(i / bins, 1.6) * (f.freq ? f.freq.length * 0.7 : 0));
        const v = f.freq ? f.freq[idx] / 255 : 0;
        const bh = v * (f.h - 6);
        ctx.globalAlpha = 0.35 + v * 0.65;
        ctx.fillStyle = f.accent;
        ctx.fillRect(i * bw + 1, f.h - bh - 3, Math.max(1, bw - 2), bh);
      }
      ctx.globalAlpha = 1;
    },
  });

  // Oscilloscope over the time domain.
  register({
    name: 'wave',
    label: 'Oscilloscope',
    draw(ctx, f) {
      ctx.lineWidth = 2;
      ctx.strokeStyle = f.accent;
      ctx.beginPath();
      const n = f.time ? f.time.length : 0;
      for (let i = 0; i < n; i++) {
        const x = (i / n) * f.w;
        const y = f.time ? ((f.time[i] - 128) / 128) * (f.h / 2 - 4) + f.h / 2 : f.h / 2;
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.stroke();
    },
  });

  // Radial spectrum: bars radiating from a centre disc.
  register({
    name: 'radial',
    label: 'Radial spectrum',
    draw(ctx, f) {
      const cx = f.w / 2, cy = f.h / 2;
      const r0 = Math.min(f.w, f.h) * 0.18;
      const rMax = Math.min(f.w, f.h) * 0.48;
      const bars = 72;
      for (let i = 0; i < bars; i++) {
        const idx = Math.floor(Math.pow(i / bars, 1.5) * (f.freq ? f.freq.length * 0.7 : 0));
        const v = f.freq ? f.freq[idx] / 255 : 0;
        const a = (i / bars) * Math.PI * 2 - Math.PI / 2;
        const r1 = r0 + v * (rMax - r0);
        ctx.globalAlpha = 0.4 + v * 0.6;
        ctx.strokeStyle = f.accent;
        ctx.lineWidth = Math.max(1.5, (Math.PI * 2 * r0) / bars - 2);
        ctx.beginPath();
        ctx.moveTo(cx + Math.cos(a) * r0, cy + Math.sin(a) * r0);
        ctx.lineTo(cx + Math.cos(a) * r1, cy + Math.sin(a) * r1);
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
      ctx.fillStyle = f.accent;
      ctx.globalAlpha = 0.25;
      ctx.beginPath();
      ctx.arc(cx, cy, r0 * 0.8, 0, Math.PI * 2);
      ctx.fill();
      ctx.globalAlpha = 1;
    },
  });

  // Level meter with a held peak marker.
  register({
    name: 'meter',
    label: 'Level meter',
    draw(ctx, f) {
      let sum = 0;
      if (f.time) {
        for (let i = 0; i < f.time.length; i++) sum += Math.abs(f.time[i] - 128);
        sum = (sum / f.time.length) / 128;
      }
      const level = Math.min(1, sum * 3);
      const hgt = f.h * 0.34;
      const y = f.h / 2 - hgt / 2;
      // peak hold with slow decay
      f.state.peak = Math.max(level, (f.state.peak || 0) - 0.006);
      ctx.fillStyle = f.accent;
      ctx.globalAlpha = 0.85;
      ctx.fillRect(4, y, (f.w - 8) * level, hgt);
      ctx.globalAlpha = 0.3;
      ctx.fillRect(4, y, f.w - 8, hgt);
      ctx.globalAlpha = 1;
      const px = 4 + (f.w - 8) * (f.state.peak || 0);
      ctx.fillStyle = f.accent;
      ctx.fillRect(Math.min(px, f.w - 8), y - 3, 2, hgt + 6);
    },
  });

  function list() {
    return [...defs.values()].map(d => ({ name: d.name, label: d.label }));
  }

  // Cycle helper for click-to-switch hosts.
  function next(name) {
    const names = [...defs.keys()];
    const i = names.indexOf(name);
    return names[(i + 1) % names.length] || names[0];
  }

  // Theme-derived colours for the frame payload, cached (T5d:
  // getComputedStyle every animation frame is wasteful) and invalidated
  // on theme change (applyTheme fires albuman:theme). The literals are
  // last-resort fallbacks for contexts with no CSS at all (unit tests).
  let themeCache = null;
  function themeColors() {
    if (themeCache) return themeCache;
    let cs = null;
    try { cs = getComputedStyle(document.documentElement); } catch {}
    themeCache = {
      accent: ((cs && cs.getPropertyValue('--accent')) || '').trim() || '#1db954',
      wash: ((cs && cs.getPropertyValue('--viz-wash')) || '').trim() || 'rgba(0,0,0,0.25)',
    };
    return themeCache;
  }
  try { window.addEventListener('albuman:theme', () => { themeCache = null; }); } catch {}

  // Instance: owns the canvas rAF loop. getAnalyser() is polled every
  // frame so late-created analysers (first play) are picked up.
  function create(name, canvas, getAnalyser) {
    let current = defs.has(name) ? name : (defs.keys().next().value || null);
    let running = false;
    const ctx2d = canvas.getContext('2d');
    const state = {};
    const freq = new Uint8Array(1024);
    const time = new Uint8Array(1024);

    function accent() { return themeColors().accent; }

    function resize() {
      const dpr = Math.max(1, window.devicePixelRatio || 1);
      const w = canvas.clientWidth || 300;
      const h = canvas.clientHeight || 80;
      if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
      }
      ctx2d.setTransform(dpr, 0, 0, dpr, 0, 0);
      return { w, h };
    }

    // rAF may be absent (unit tests under plain node) — degrade to off
    const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : null;
    const caf = typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame : null;
    let rafId = 0;

    function frame() {
      if (!running || !raf) return;
      const { w, h } = resize();
      ctx2d.clearRect(0, 0, w, h);
      // idle background wash so the canvas reads as a surface, not void
      ctx2d.fillStyle = themeColors().wash;
      ctx2d.fillRect(0, 0, w, h);
      const an = getAnalyser();
      let fd = null, td = null;
      if (an) {
        fd = freq.length >= an.frequencyBinCount ? freq : new Uint8Array(an.frequencyBinCount);
        td = time.length >= an.fftSize ? time : new Uint8Array(an.fftSize);
        try {
          an.getByteFrequencyData(fd);
          an.getByteTimeDomainData(td);
        } catch { fd = null; td = null; }
      }
      const def = defs.get(current);
      if (def) {
        try {
          def.draw(ctx2d, { freq: fd, time: td, w, h, accent: accent(), state });
        } catch { /* a broken visualizer must not kill the loop */ }
      }
      rafId = raf(frame);
    }

    return {
      start() {
        if (running || !raf) return;
        running = true;
        rafId = raf(frame);
      },
      stop() {
        running = false;
        if (caf && rafId) caf(rafId);
        rafId = 0;
      },
      get name() { return current; },
      get label() { return (defs.get(current) || {}).label || ''; },
      setName(n) {
        if (defs.has(n)) current = n;
        return current;
      },
    };
  }

  return { register, list, next, create, names: () => [...defs.keys()] };
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { AlbumanViz };
} else {
  globalThis.AlbumanViz = AlbumanViz;
}
