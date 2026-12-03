'use strict';
// Generic long-job runner (C11): cooperative cancellation, determinate
// progress with ETA sampling, and a token registry so a cancelled job
// stops after its current item (never mid-item). Consumers pass an emit
// callback (streamed over the worker bridge as progress) and check the
// job with job.cancelled inside long per-item work. Replaces the
// bespoke per-channel progress/flag patterns for new features.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const active = new Map(); // token -> job state

function createJob(token) {
  const job = { cancelled: false, token: token != null ? String(token) : null };
  if (job.token) active.set(job.token, job);
  return job;
}
function cancelJob(token) {
  const job = active.get(String(token));
  if (job) job.cancelled = true;
  return !!job;
}
function releaseJob(job) {
  if (job && job.token) active.delete(job.token);
}
// Throws a .cancelled=true Error when the job has been cancelled.
function checkCancelled(job) {
  if (job && job.cancelled) {
    const e = new Error('cancelled');
    e.cancelled = true;
    throw e;
  }
}

// Sequential runner over items with progress/ETA/cancel between items.
// fn(item) may itself check job.cancelled for fine-grained stops.
// emit({done, total, eta_ms, item}) after every item.
async function runItems(items, fn, { job, emit, onItem } = {}) {
  const total = items.length;
  const t0 = Date.now();
  let done = 0, cancelled = false;
  for (const item of items) {
    if (job && job.cancelled) { cancelled = true; break; }
    try {
      await fn(item);
      done++;
    } catch (e) {
      if (e && e.cancelled) { cancelled = true; break; }
      throw e;
    }
    if (emit) {
      const elapsed = Date.now() - t0;
      const eta_ms = done > 0 && done < total ? Math.round((elapsed / done) * (total - done)) : null;
      try { emit({ done, total, eta_ms, item: onItem ? onItem(item) : null }); } catch {}
    }
  }
  return { cancelled, done, total };
}

module.exports = { createJob, cancelJob, releaseJob, checkCancelled, runItems, sleep };
