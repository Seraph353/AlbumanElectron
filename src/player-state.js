'use strict';
// Persistent playback session (queue between launches). Fixed file
// `player_state.json` in the config dir — the renderer never names a
// path for this (no trust rule needed, same pattern as the settings and
// cache files). Main handles the player:saveState/player:loadState
// channels; validation and the atomic write live here so they are
// unit-testable. Kept Electron-free.
const fs = require('fs');
const path = require('path');
const util = require('./backend/util');

const STATE_MAX_ITEMS = 2000;

function statePath() {
  return path.join(util.appdataBase(), 'player_state.json');
}

// Shape-validate a state payload (what the renderer sends). Track refs
// must be {path,title,artist,album,duration} with string paths; the queue
// is capped. Throws on junk so a hostile renderer cannot persist garbage.
function validateState(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) {
    throw new Error('bad player state');
  }
  if (typeof state.root !== 'string' || !state.root) throw new Error('bad player state root');
  const q = state.queue;
  if (!q || typeof q !== 'object' || Array.isArray(q)) throw new Error('bad player queue');
  if (!Array.isArray(q.items) || q.items.length > STATE_MAX_ITEMS) {
    throw new Error(`queue too long (max ${STATE_MAX_ITEMS})`);
  }
  for (const it of q.items) {
    if (!it || typeof it !== 'object' || typeof it.path !== 'string' || !it.path.startsWith('/')) {
      throw new Error('bad queue item');
    }
  }
  if (!Array.isArray(q.order) || q.order.length !== q.items.length) throw new Error('bad player queue order');
  return state;
}

function saveState(state) {
  const clean = validateState(state);
  const p = statePath();
  const tmp = p + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(clean), 'utf8');
    fs.renameSync(tmp, p);
    return true;
  } catch {
    try { fs.unlinkSync(tmp); } catch {}
    return false;
  }
}

// Returns the stored state or null (missing/corrupt — playback just
// starts fresh; a corrupt file is removed so it cannot wedge every
// future launch).
function loadState() {
  const p = statePath();
  if (!fs.existsSync(p)) return null;
  try {
    const state = JSON.parse(fs.readFileSync(p, 'utf8') || 'null');
    return validateState(state);
  } catch (e) {
    try { fs.unlinkSync(p); } catch {}
    util.log('Albuman.Player', 'warn', `discarded unreadable player state: ${e && e.message}`);
    return null;
  }
}

function clearState() {
  try { fs.unlinkSync(statePath()); } catch {}
  return true;
}

module.exports = { statePath, saveState, loadState, clearState, validateState, STATE_MAX_ITEMS };
