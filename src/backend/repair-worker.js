'use strict';

const { parentPort, workerData } = require('worker_threads');
const { repairPaths } = require('./repair');

try {
  parentPort.postMessage({ ok: true, result: repairPaths(workerData.paths) });
} catch (err) {
  parentPort.postMessage({ ok: false, error: String((err && err.message) || err) });
}