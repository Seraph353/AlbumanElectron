'use strict';
// Tests for the generic long-job runner (C11): unit semantics of
// jobs.runItems/cancel plus the end-to-end worker bridge behaviour
// (progress streaming + broadcast cancel). No Electron.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const { Worker } = require('worker_threads');
const path = require('path');
const fs = require('fs');
const os = require('os');

process.env.XDG_CONFIG_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-jobs-'));
const jobs = require('../src/backend/jobs');

describe('jobs.runItems (unit)', () => {
  it('reports done/total and a decreasing ETA', async () => {
    const progress = [];
    const r = await jobs.runItems([1, 2, 3, 4], async () => { await jobs.sleep(10); },
      { emit: (p) => progress.push(p) });
    assert.deepStrictEqual(r, { cancelled: false, done: 4, total: 4 });
    assert.strictEqual(progress.length, 4);
    assert.deepStrictEqual(progress.map(p => p.done), [1, 2, 3, 4]);
    assert.ok(progress[0].eta_ms > progress[2].eta_ms, 'eta decreases as items complete');
    assert.strictEqual(progress[3].eta_ms, null, 'no eta after the last item');
  });

  it('stops after the current item when the job is cancelled', async () => {
    const job = jobs.createJob('tok-u');
    const ran = [];
    setTimeout(() => { jobs.cancelJob('tok-u'); }, 30);
    const r = await jobs.runItems([1, 2, 3, 4, 5, 6], async (n) => {
      await jobs.sleep(20);
      ran.push(n);
    }, { job });
    jobs.releaseJob(job);
    assert.strictEqual(r.cancelled, true);
    assert.ok(r.done < 6, `expected early stop, done=${r.done}`);
    assert.ok(ran.length === r.done);
  });

  it('checkCancelled throws a .cancelled error', () => {
    const job = jobs.createJob('tok-c');
    jobs.cancelJob('tok-c');
    assert.throws(() => jobs.checkCancelled(job), (e) => e.cancelled === true);
  });

  it('cancelJob on an unknown token is a no-op', () => {
    assert.strictEqual(jobs.cancelJob('nope'), false);
  });

  it('runItems rethrows non-cancellation errors', async () => {
    await assert.rejects(() => jobs.runItems([1], async () => { throw new Error('boom'); }), /boom/);
  });
});

// ---- worker bridge (same protocol main.js uses) ----
let worker;
let seq = 0;
const listeners = new Set();
function wire() {
  worker.on('message', (msg) => {
    for (const l of [...listeners]) l(msg);
  });
}
function call(channel, ...args) {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    const onMessage = (msg) => {
      if (msg.id !== id || msg.progress) return;
      listeners.delete(onMessage);
      if (msg.ok) resolve(msg.result);
      else reject(new Error(msg.error));
    };
    listeners.add(onMessage);
    worker.postMessage({ id, channel, args });
  });
}
function progressOf(token, cb) {
  const onMessage = (msg) => {
    if (msg.progress && msg.progress.token === token) cb(msg.progress);
  };
  listeners.add(onMessage);
  return () => { listeners.delete(onMessage); };
}
function cancel(token) { worker.postMessage({ control: 'cancel', token }); }

before(async () => {
  worker = new Worker(path.join(__dirname, '..', 'src', 'backend-worker.js'));
  wire();
});
after(async () => { await worker.terminate(); });

describe('jobs over the worker bridge', () => {
  it('streams tagged progress and completes', async () => {
    const seen = [];
    const off = progressOf('bridge-ok', (p) => seen.push(p));
    const r = await call('jobs:demo', [1, 2, 3], 'bridge-ok');
    off();
    assert.deepStrictEqual(r, { cancelled: false, done: 3, total: 3 });
    assert.strictEqual(seen.length, 3);
    assert.strictEqual(seen[0].done, 1);
    assert.ok(seen[0].eta_ms != null);
  });

  it('broadcast cancel stops the job after the current item', async () => {
    const seen = [];
    const off = progressOf('bridge-cancel', (p) => seen.push(p));
    // each item takes ~120ms; cancel mid-item 2 → exactly 1 progress event
    setTimeout(() => cancel('bridge-cancel'), 150);
    const r = await call('jobs:demo', [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 'bridge-cancel');
    off();
    assert.strictEqual(r.cancelled, true, JSON.stringify(r));
    assert.strictEqual(r.done, 1, `expected stop after item 1, done=${r.done}`);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].done, 1);
  });
});
