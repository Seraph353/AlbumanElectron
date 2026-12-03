'use strict';
// Unit tests for the play queue model (src/player/queue-model.js).
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { QueueModel, QUEUE_MAX, shuffledOrder, mulberry32 } = require('../src/player/queue-model');

const trk = (n) => ({ path: `/lib/Artist/Album/${String(n).padStart(2, '0')}.flac`, title: `T${n}` });
const T = (n) => trk(n);

describe('queue model basics', () => {
  it('sets items and positions at the start index', () => {
    const q = new QueueModel();
    q.setItems([T(1), T(2), T(3)], 1);
    assert.strictEqual(q.pos, 1);
    assert.deepStrictEqual(q.current(), T(2));
    assert.deepStrictEqual(q.order, [0, 1, 2]);
  });

  it('next walks forward and stops at the end with repeat off', () => {
    const q = new QueueModel({ items: [T(1), T(2), T(3)], start: 0 });
    assert.deepStrictEqual(q.next(), T(2));
    assert.deepStrictEqual(q.next(), T(3));
    assert.strictEqual(q.next(), null);
    assert.deepStrictEqual(q.current(), T(3));
  });

  it('repeat all wraps, repeat one replays the current', () => {
    const q = new QueueModel({ items: [T(1), T(2)], start: 1 });
    q.setRepeat('all');
    assert.deepStrictEqual(q.next(), T(1));
    assert.deepStrictEqual(q.next(), T(2));
    q.setRepeat('one');
    assert.deepStrictEqual(q.next(), T(2));
    assert.deepStrictEqual(q.current(), T(2));
  });

  it('prev steps back and stays on the first track', () => {
    const q = new QueueModel({ items: [T(1), T(2), T(3)], start: 2 });
    assert.deepStrictEqual(q.prev(), T(2));
    assert.deepStrictEqual(q.prev(), T(1));
    assert.deepStrictEqual(q.prev(), T(1));
  });

  it('repeat all prev wraps to the last track', () => {
    const q = new QueueModel({ items: [T(1), T(2), T(3)], start: 0 });
    q.setRepeat('all');
    assert.deepStrictEqual(q.prev(), T(3));
  });
});

describe('queue mutations', () => {
  it('append extends the queue and stays playable', () => {
    const q = new QueueModel({ items: [T(1)], start: 0 });
    assert.strictEqual(q.append([T(2), T(3)]), 2);
    q.next();
    assert.deepStrictEqual(q.current(), T(2));
  });

  it('append respects the queue cap', () => {
    const q = new QueueModel({ items: Array.from({ length: QUEUE_MAX }, (_, i) => T(i + 1)), start: 0 });
    assert.strictEqual(q.append([T(9999)]), 0);
  });

  it('setItems throws over the cap', () => {
    const q = new QueueModel();
    assert.throws(() => q.setItems(Array.from({ length: QUEUE_MAX + 1 }, (_, i) => T(i))), /too long/);
  });

  it('insertNext puts tracks right after the current one', () => {
    const q = new QueueModel({ items: [T(1), T(2), T(3)], start: 0 });
    q.insertNext([T(9), T(8)]);
    // insert itself: current slot unchanged, inserted tracks follow it
    assert.strictEqual(q.pos, 0);
    assert.deepStrictEqual(q.items, [T(1), T(9), T(8), T(2), T(3)]);
    assert.deepStrictEqual(q.current(), T(1));
    q.next();
    assert.deepStrictEqual(q.current(), T(9));
    assert.deepStrictEqual(q.next(), T(8));
    assert.deepStrictEqual(q.next(), T(2));
  });

  it('insertNext with no current track queues at the front', () => {
    const q = new QueueModel();
    q.append([T(1)]);
    q.insertNext([T(0)]);
    assert.strictEqual(q.pos, 0);
    assert.deepStrictEqual(q.current(), T(0));
  });

  it('removeAt removes an upcoming item and keeps position', () => {
    const q = new QueueModel({ items: [T(1), T(2), T(3)], start: 0 });
    q.next(); // now at T2 (pos 1)
    assert.strictEqual(q.removeAt(2), true);
    assert.deepStrictEqual(q.next(), null);
    assert.deepStrictEqual(q.current(), T(2));
  });

  it('removeAt before the current item shifts the position down', () => {
    const q = new QueueModel({ items: [T(1), T(2), T(3)], start: 2 });
    assert.strictEqual(q.removeAt(0), true);
    // the current track is unchanged, its slot moved 2 → 1
    assert.deepStrictEqual(q.current(), T(3));
    assert.strictEqual(q.pos, 1);
  });

  it('removeAt of the current item keeps the slot (next takes over)', () => {
    const q = new QueueModel({ items: [T(1), T(2), T(3)], start: 1 });
    assert.strictEqual(q.removeAt(1), true);
    assert.deepStrictEqual(q.current(), T(3));
    assert.strictEqual(q.pos, 1);
  });

  it('removing the last remaining item empties the queue', () => {
    const q = new QueueModel({ items: [T(1)], start: 0 });
    q.removeAt(0);
    assert.strictEqual(q.items.length, 0);
    assert.strictEqual(q.current(), null);
  });

  it('reorder moves items and keeps the current track playing', () => {
    const q = new QueueModel({ items: [T(1), T(2), T(3)], start: 0 });
    assert.strictEqual(q.reorder(2, 1), true);
    assert.deepStrictEqual(q.items, [T(1), T(3), T(2)]);
    assert.deepStrictEqual(q.current(), T(1));
    q.next();
    assert.deepStrictEqual(q.current(), T(3));
  });

  it('reorder crossing the current item keeps the same track current', () => {
    const q = new QueueModel({ items: [T(1), T(2), T(3)], start: 1 });
    q.reorder(0, 2); // T1 moves after T3; current T2 was at pos 1 → now pos 0
    assert.deepStrictEqual(q.current(), T(2));
    assert.strictEqual(q.pos, 0);
    assert.deepStrictEqual(q.next(), T(3));
    assert.deepStrictEqual(q.next(), T(1));
  });

  it('jumpToItem positions the order at the given item', () => {
    const q = new QueueModel({ items: [T(1), T(2), T(3)], start: 0 });
    assert.deepStrictEqual(q.jumpToItem(2), T(3));
    assert.deepStrictEqual(q.next(), null);
  });

  it('swapOrder trades two displayed rows in natural mode (items swap, identity kept)', () => {
    const q = new QueueModel({ items: [T(1), T(2), T(3)], start: 1 });
    assert.strictEqual(q.swapOrder(0, 2), true);
    assert.deepStrictEqual(q.items, [T(3), T(2), T(1)]);
    assert.deepStrictEqual(q.order, [0, 1, 2]);
    assert.deepStrictEqual(q.current(), T(2)); // display pos 1 unchanged
    assert.strictEqual(q.swapOrder(0, 3), false);
    assert.strictEqual(q.swapOrder(1, 1), true);
  });

  it('swapOrder trades two displayed rows in shuffle mode (order permutation)', () => {
    const q = new QueueModel({ items: [T(1), T(2), T(3), T(4)], start: 2 });
    q.setShuffle(true);
    const cur = q.current();
    const curPos = q.pos;
    const a = q.items[q.order[q.pos + 1]];
    const b = q.items[q.order[q.pos + 2]];
    q.swapOrder(q.pos + 1, q.pos + 2);
    // current row unchanged, the two displayed rows traded places
    assert.deepStrictEqual(q.current(), cur);
    assert.strictEqual(q.pos, curPos);
    assert.strictEqual(q.items[q.order[q.pos + 1]], b);
    assert.strictEqual(q.items[q.order[q.pos + 2]], a);
  });

  it('a manual natural-mode reorder survives a later append', () => {
    const q = new QueueModel({ items: [T(1), T(2), T(3)], start: 0 });
    q.swapOrder(0, 1); // display: T2, T1, T3 (items follow)
    q.append([T(4)]);
    assert.deepStrictEqual(q.items, [T(2), T(1), T(3), T(4)]);
    assert.deepStrictEqual(q.order, [0, 1, 2, 3]);
    assert.deepStrictEqual(q.next(), T(1));
  });

  it('moveOrder drags a row to a new display position (natural mode)', () => {
    const q = new QueueModel({ items: [T(1), T(2), T(3)], start: 0 });
    assert.strictEqual(q.moveOrder(2, 0), true);
    assert.deepStrictEqual(q.items, [T(3), T(1), T(2)]);
    assert.deepStrictEqual(q.order, [0, 1, 2]);
    // current T1 shifted from display row 0 to 1
    assert.strictEqual(q.pos, 1);
    assert.deepStrictEqual(q.current(), T(1));
    assert.strictEqual(q.moveOrder(0, 3), false);
  });

  it('moveOrder of the playing row repositions playback, not the track', () => {
    const q = new QueueModel({ items: [T(1), T(2), T(3)], start: 1 });
    assert.strictEqual(q.moveOrder(1, 2), true);
    assert.deepStrictEqual(q.current(), T(2));
    assert.strictEqual(q.pos, 2);
    assert.deepStrictEqual(q.next(), null); // T3 was before it, played or not?
    // order now T1, T3, T2 — T3 sits at display row 1 (before current)
    assert.deepStrictEqual(q.items[1], T(3));
  });

  it('moveOrder drags rows in shuffle mode via the order permutation', () => {
    const q = new QueueModel({ items: [T(1), T(2), T(3), T(4)], start: 2 });
    q.setShuffle(true);
    const cur = q.current();
    const curPos = q.pos; // display row 0 (shuffle pins the playing row first)
    const a = q.items[q.order[1]];
    // drag display row 1 to the end
    assert.strictEqual(q.moveOrder(1, 3), true);
    assert.strictEqual(q.items[q.order[3]], a);
    assert.deepStrictEqual(q.current(), cur);
    assert.strictEqual(q.pos, curPos); // rows after the playing row moved
  });

  it('moveOrder of the playing row in shuffle mode moves playback position', () => {
    const q = new QueueModel({ items: [T(1), T(2), T(3), T(4)], start: 2 });
    q.setShuffle(true);
    const cur = q.current();
    assert.strictEqual(q.pos, 0);
    assert.strictEqual(q.moveOrder(0, 3), true);
    assert.deepStrictEqual(q.current(), cur); // same track, new display slot
    assert.strictEqual(q.pos, 3);
  });
});

describe('queue shuffle', () => {
  it('seeded shuffle is deterministic and bijective', () => {
    const o1 = shuffledOrder(6, 2, mulberry32(42));
    const o2 = shuffledOrder(6, 2, mulberry32(42));
    assert.deepStrictEqual(o1, o2);
    assert.deepStrictEqual([...o1].sort((a, b) => a - b), [0, 1, 2, 3, 4, 5]);
    assert.strictEqual(o1[0], 2); // kept item plays first
  });

  it('turning shuffle on keeps the current track playing', () => {
    const q = new QueueModel({ items: [T(1), T(2), T(3), T(4)], start: 2 });
    const cur = q.current();
    q.setShuffle(true);
    assert.deepStrictEqual(q.current(), cur);
    assert.deepStrictEqual(q.order[0], 2);
  });

  it('turning shuffle off restores identity order at the same track', () => {
    const q = new QueueModel({ items: [T(1), T(2), T(3), T(4)], start: 2 });
    q.setShuffle(true);
    q.setShuffle(false);
    assert.deepStrictEqual(q.order, [0, 1, 2, 3]);
    assert.deepStrictEqual(q.current(), T(3));
  });

  it('next in shuffle mode visits every track exactly once', () => {
    const q = new QueueModel({ items: [T(1), T(2), T(3), T(4), T(5)], start: 0 });
    q.setShuffle(true);
    const seen = [q.current().path];
    while (q.next()) seen.push(q.current().path);
    assert.strictEqual(seen.length, 5);
    assert.strictEqual(new Set(seen).size, 5);
    assert.strictEqual(q.next(), null);
  });

  it('repeat all in shuffle mode wraps back to the first', () => {
    const q = new QueueModel({ items: [T(1), T(2), T(3)], start: 0 });
    q.setShuffle(true);
    const first = q.current();
    while (q.next()) { /* drain */ }
    q.setRepeat('all');
    assert.deepStrictEqual(q.next(), first);
  });
});

describe('queue snapshot / restore', () => {
  it('round-trips through snapshot + restore, shuffle included', () => {
    const q = new QueueModel({ items: [T(1), T(2), T(3), T(4)], start: 1 });
    q.setShuffle(true);
    q.setRepeat('all');
    const snap = q.snapshot();
    const r = new QueueModel();
    r.restore(JSON.parse(JSON.stringify(snap)));
    assert.deepStrictEqual(r.items, q.items);
    assert.deepStrictEqual(r.order, q.order);
    assert.strictEqual(r.pos, q.pos);
    assert.strictEqual(r.shuffle, true);
    assert.strictEqual(r.repeat, 'all');
    assert.deepStrictEqual(r.current(), q.current());
  });

  it('restore rejects junk state', () => {
    const q = new QueueModel();
    assert.throws(() => q.restore(null), /bad queue state/);
    assert.throws(() => q.restore([]), /bad queue state/);
    assert.throws(() => q.restore({ items: [], order: [0, 1] }), /bad queue order/);
    assert.throws(() => q.restore({ items: [{}], order: [3] }), /bad order entry/);
    assert.throws(() => q.restore({ items: [{}], order: [0], pos: 99 }), /bad queue position/);
  });

  it('restore tolerates an unknown repeat mode (falls back to off)', () => {
    const q = new QueueModel();
    q.restore({ items: [{}], order: [0], pos: 0, repeat: 'chaos' });
    assert.strictEqual(q.repeat, 'off');
  });
});
