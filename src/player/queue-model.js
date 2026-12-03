'use strict';
// Play queue model — pure, Electron-free and DOM-free, so it runs in
// unit tests (test/queue-model.test.js) and is imported by the renderer's
// playback engine (renderer/player-engine.js). Owns play order: base
// order plus an optional deterministic seeded shuffle, repeat modes,
// insert-next/append, removal and reorder. The persistence layer
// (src/player-state.js) serializes what snapshot() returns.

const QUEUE_MAX = 2000;

// Deterministic PRNG (mulberry32) so shuffle order is reproducible from a
// seed — tests assert exact permutations and a restored session resumes
// in the same order it saved with.
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffledOrder(n, keep, rnd) {
  // Fisher–Yates over 0..n-1, then move `keep` (the current index) to
  // the front so shuffling mid-play never abandons the playing track.
  const arr = Array.from({ length: n }, (_, i) => i);
  for (let i = n - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  const k = arr.indexOf(keep);
  if (k > 0) { arr.splice(k, 1); arr.unshift(keep); }
  return arr;
}

class QueueModel {
  // opts: { items, order, pos, shuffle, repeat, seed, start } — restore
  // path passes a snapshot(); the play path passes { items, start }.
  constructor(opts = {}) {
    this.items = [];
    this.order = [];
    this.pos = -1;        // index into order of the current track
    this.shuffle = false;
    this.repeat = 'off';  // 'off' | 'all' | 'one'
    this.seed = 0;
    if (opts.items) this.setItems(opts.items, opts.start || 0);
    if (opts.restore) this.restore(opts.restore);
  }

  _reshuffle() {
    this.seed = (this.seed + 1) >>> 0;
    this.order = shuffledOrder(this.items.length, this.pos >= 0 ? this.order[this.pos] : 0, mulberry32(this.seed));
    if (this.pos >= 0) this.pos = 0;
  }

  // Replace the whole queue with a fresh list and position at `start`.
  setItems(items, start = 0) {
    const list = Array.isArray(items) ? items.slice(0, QUEUE_MAX) : [];
    if (list.length !== (items || []).length && Array.isArray(items)) {
      throw new Error(`queue too long (max ${QUEUE_MAX})`);
    }
    this.items = list;
    this.pos = -1;
    if (this.shuffle) this._reshuffle();
    else this.order = list.map((_, i) => i);
    return this.jump(start);
  }

  // Append to the end of the queue (capped; returns count added).
  append(items) {
    const list = Array.isArray(items) ? items : [items];
    const free = QUEUE_MAX - this.items.length;
    if (free <= 0) return 0;
    this.items.push(...list.slice(0, free));
    if (!this.shuffle) this.order = this.items.map((_, i) => i);
    // in shuffle mode the new items join the existing (seeded) order tail
    else {
      const rnd = mulberry32(this.seed ^ this.items.length);
      const tail = shuffledOrder(this.items.length, this.order[this.pos], rnd);
      // keep already-played positions stable: simplest correct-enough
      // approach is to reshuffle the remaining order after the current pos
      const before = this.order.slice(0, this.pos + 1);
      const rest = tail.filter(i => !before.includes(i));
      this.order = before.concat(rest);
    }
    return Math.min(list.length, free);
  }

  // Insert at the front of the "up next" section. With no current track
  // the items go to the very front of the queue.
  insertNext(items) {
    const list = Array.isArray(items) ? items : [items];
    if (!list.length || this.items.length + list.length > QUEUE_MAX) return 0;
    if (this.pos < 0) {
      this.items.unshift(...list);
      if (!this.shuffle) {
        this.order = this.items.map((_, i) => i);
        this.pos = 0;
      } else {
        this.order = this.order.map(o => o + list.length);
        this.order.unshift(...list.map((_, k) => k));
      }
      return list.length;
    }
    const curEntry = this.order[this.pos];
    if (!this.shuffle) {
      // identity order: splice into items right after the current slot;
      // the current item's index (== queue position) does not move
      this.items.splice(this.pos + 1, 0, ...list);
      this.order = this.items.map((_, i) => i);
    } else {
      // shuffle: items join the array at the end, order entries join the
      // shuffled sequence right after the current position
      const at = this.items.length;
      this.items.push(...list);
      this.order.splice(this.pos + 1, 0, ...list.map((_, k) => at + k));
    }
    this.pos = this.order.indexOf(curEntry);
    return list.length;
  }

  // Remove a queue item by items index. Removing the current track keeps
  // the queue position (the next entry takes the slot); removing an item
  // before the current one shifts the current position down.
  removeAt(itemIndex) {
    const i = Number(itemIndex);
    if (!(i >= 0 && i < this.items.length)) return false;
    const wasCurrent = this.pos >= 0 && this.order[this.pos] === i;
    this.items.splice(i, 1);
    if (!this.shuffle) {
      this.order = this.items.map((_, k) => k);
      if (wasCurrent) this.pos = Math.min(this.pos, this.items.length - 1);
      else if (this.pos >= 0 && i < this.pos) this.pos -= 1;
    } else {
      this.order = this.order.filter(o => o !== i).map(o => (o > i ? o - 1 : o));
      if (wasCurrent) this.pos = Math.min(this.pos, this.items.length - 1);
    }
    if (!this.items.length) this.pos = -1;
    return true;
  }

  // Drag-reorder within the queue: move one item (items index) to
  // `to` (items index). Keeps the current track playing.
  reorder(from, to) {
    const f = Number(from), t = Number(to);
    if (!(f >= 0 && f < this.items.length)) return false;
    if (!(t >= 0 && t < this.items.length)) return false;
    if (f === t) return true;
    const curEntry = this.pos >= 0 ? this.order[this.pos] : -1;
    const [it] = this.items.splice(f, 1);
    this.items.splice(t, 0, it);
    if (!this.shuffle) {
      // identity order: pos is the current item's index in items; it only
      // moves when the drag crosses it
      let cur = curEntry;
      if (f === curEntry) cur = t;
      else if (f < curEntry && t >= curEntry) cur = curEntry - 1;
      else if (f > curEntry && t <= curEntry) cur = curEntry + 1;
      this.order = this.items.map((_, i) => i);
      this.pos = cur >= 0 && cur < this.items.length ? cur : -1;
    } else {
      // order entries are items indices: remap each entry by the move
      this.order = this.order.map(o => (o === f ? t : o > f && o <= t ? o - 1 : o < f && o >= t ? o + 1 : o));
      // the current entry keeps its queue slot (only its item index changed)
    }
    return true;
  }

  // Move a displayed row (position in the play order) to another display
  // position — drag & drop and the up/down buttons. In natural mode the
  // items array is physically rearranged so identity order is preserved;
  // in shuffle mode the order permutation is spliced. The current row
  // shifts with the move (dragging the playing row repositions playback).
  moveOrder(fromPos, toPos) {
    const f = Math.floor(Number(fromPos)), t = Math.floor(Number(toPos));
    const n = this.order.length;
    if (!(f >= 0 && f < n) || !(t >= 0 && t < n) || f === t) return false;
    if (!this.shuffle) {
      // natural: display == items order; move the item, keep identity
      const [it] = this.items.splice(f, 1);
      this.items.splice(t, 0, it);
      this.order = this.items.map((_, i) => i);
    } else {
      const [entry] = this.order.splice(f, 1);
      this.order.splice(t, 0, entry);
    }
    // the current row tracks the same display row across the move
    if (this.pos === f) this.pos = t;
    else if (f < this.pos && t >= this.pos) this.pos -= 1;
    else if (f > this.pos && t <= this.pos) this.pos += 1;
    return true;
  }

  // Swap two displayed rows (positions in the play order) — the queue
  // panel's up/down buttons. In shuffle mode the order permutation itself
  // swaps; in natural mode display == items order, so the items trade
  // places and the identity order is preserved (later appends/inserts
  // rebuild identity losslessly). Swapping the current row with another
  // makes the other track the current one — the engine reloads it.
  swapOrder(posA, posB) {
    const a = Number(posA), b = Number(posB);
    const n = this.order.length;
    if (!(a >= 0 && a < n) || !(b >= 0 && b < n)) return false;
    if (a === b) return true;
    if (!this.shuffle) {
      const ia = this.order[a], ib = this.order[b];
      [this.items[ia], this.items[ib]] = [this.items[ib], this.items[ia]];
      this.order = this.items.map((_, i) => i);
    } else {
      [this.order[a], this.order[b]] = [this.order[b], this.order[a]];
    }
    return true;
  }

  // Jump to a queue position (index into order) or an item index.
  jump(pos) {
    if (typeof pos === 'number' && pos >= 0 && pos < this.order.length) {
      this.pos = Math.floor(pos);
      return this.current();
    }
    return null;
  }

  jumpToItem(itemIndex) {
    const i = this.order.indexOf(Number(itemIndex));
    return i >= 0 ? this.jump(i) : null;
  }

  current() {
    return this.pos >= 0 && this.pos < this.order.length ? this.items[this.order[this.pos]] || null : null;
  }

  // Advance. Returns the next track, or null when the queue is over
  // (repeat 'off' at the end). repeat 'one' always replays the current.
  next() {
    if (!this.items.length) return null;
    if (this.repeat === 'one' && this.pos >= 0) return this.current();
    if (this.pos + 1 < this.order.length) { this.pos++; return this.current(); }
    if (this.repeat === 'all') { this.pos = 0; return this.current(); }
    return null;
  }

  prev() {
    if (!this.items.length || this.pos < 0) return null;
    if (this.pos > 0) { this.pos--; return this.current(); }
    if (this.repeat === 'all') { this.pos = this.order.length - 1; return this.current(); }
    return this.current(); // stay on the first track
  }

  setShuffle(on) {
    const want = !!on;
    if (want === this.shuffle) return this.current();
    this.shuffle = want;
    const cur = this.pos >= 0 ? this.order[this.pos] : -1;
    if (want) {
      this.seed = (this.seed + 1) >>> 0;
      this.order = shuffledOrder(this.items.length, cur >= 0 ? cur : 0, mulberry32(this.seed));
      this.pos = cur >= 0 ? this.order.indexOf(cur) : -1;
    } else {
      this.order = this.items.map((_, i) => i);
      this.pos = cur >= 0 && cur < this.items.length ? cur : (this.items.length ? 0 : -1);
    }
    return this.current();
  }

  setRepeat(mode) {
    if (!['off', 'all', 'one'].includes(mode)) throw new Error('unknown repeat mode');
    this.repeat = mode;
    return mode;
  }

  snapshot() {
    return {
      items: this.items.map(it => it), // shallow copy; refs stay frozen
      order: this.order.slice(),
      pos: this.pos,
      shuffle: this.shuffle,
      repeat: this.repeat,
      seed: this.seed,
    };
  }

  restore(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('bad queue state');
    if (!Array.isArray(data.items) || data.items.length > QUEUE_MAX) throw new Error('bad queue items');
    if (!Array.isArray(data.order) || data.order.length !== data.items.length) throw new Error('bad queue order');
    for (const i of data.order) if (!(Number.isInteger(i) && i >= 0 && i < data.items.length)) throw new Error('bad order entry');
    this.items = data.items.slice();
    this.order = data.order.slice();
    if (!Number.isInteger(data.pos) || data.pos < -1 || data.pos >= this.order.length) {
      throw new Error('bad queue position');
    }
    this.pos = data.pos;
    this.shuffle = !!data.shuffle;
    this.seed = data.seed >>> 0;
    const r = data.repeat;
    this.repeat = ['off', 'all', 'one'].includes(r) ? r : 'off';
    return this;
  }
}

// CommonJS for tests/backend tooling; classic-script global for the
// renderer (index.html loads this file directly — the sandboxed renderer
// cannot require()).
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { QueueModel, QUEUE_MAX, shuffledOrder, mulberry32 };
} else {
  globalThis.AlbumanQueue = { QueueModel, QUEUE_MAX };
}
