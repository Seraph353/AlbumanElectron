'use strict';
// Unit tests for the persistent playback session (src/player-state.js).
// Redirects XDG_CONFIG_HOME into a temp dir so the real user config is
// never touched (repo test rule).
const { describe, it } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');
const os = require('os');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-playerstate-'));
process.env.XDG_CONFIG_HOME = tmp;

const playerState = require('../src/player-state');

const goodState = () => ({
  root: '/music',
  queue: {
    items: [{ path: '/music/Artist/Album/01.flac', title: 'T1', artist: 'A', album: 'B', duration: 100 }],
    order: [0],
    pos: 0,
    shuffle: false,
    repeat: 'off',
    seed: 7,
  },
  position: 12.5,
  volume: 0.8,
  muted: false,
});

describe('player state persistence', () => {
  it('saves and loads a session round-trip', () => {
    assert.strictEqual(playerState.saveState(goodState()), true);
    const loaded = playerState.loadState();
    assert.deepStrictEqual(loaded, goodState());
    assert.strictEqual(playerState.statePath(), path.join(tmp, 'albuman', 'player_state.json'));
  });

  it('rejects junk payloads (hostile renderer cannot persist garbage)', () => {
    assert.throws(() => playerState.validateState(null), /bad player state/);
    assert.throws(() => playerState.validateState([]), /bad player state/);
    assert.throws(() => playerState.validateState({ root: '' }), /bad player state root/);
    assert.throws(() => playerState.validateState({ root: '/music', queue: null }), /bad player queue/);
    assert.throws(() => playerState.validateState({
      root: '/music',
      queue: { items: [{ path: 'not-absolute' }], order: [0], pos: 0 },
    }), /bad queue item/);
    assert.throws(() => playerState.validateState({
      root: '/music',
      queue: { items: [], order: [0], pos: 0 },
    }), /bad player queue order/);
    const long = goodState();
    long.queue.items = Array.from({ length: playerState.STATE_MAX_ITEMS + 1 }, () => ({ path: '/x/a.flac' }));
    long.queue.order = long.queue.items.map((_, i) => i);
    assert.throws(() => playerState.validateState(long), /too long/);
  });

  it('returns null when nothing was saved', () => {
    playerState.clearState();
    assert.strictEqual(playerState.loadState(), null);
  });

  it('a corrupt state file is discarded, not fatal', () => {
    fs.mkdirSync(path.join(tmp, 'albuman'), { recursive: true });
    fs.writeFileSync(playerState.statePath(), '{not json', 'utf8');
    assert.strictEqual(playerState.loadState(), null);
    assert.strictEqual(fs.existsSync(playerState.statePath()), false);
  });
});
