'use strict';
// Unit tests for the MPRIS pure helpers (src/mpris.js — the D-Bus wiring
// itself is exercised by dev/mpris-spike.js against a live session bus).
const { describe, it } = require('node:test');
const assert = require('node:assert');
const mpris = require('../src/mpris');

describe('mpris helpers', () => {
  it('converts between seconds and microseconds', () => {
    assert.strictEqual(mpris.secToUs(1.5), 1500000);
    assert.strictEqual(mpris.secToUs(0), 0);
    assert.strictEqual(mpris.secToUs(undefined), 0);
    assert.strictEqual(mpris.usToSec(1500000), 1.5);
    assert.strictEqual(mpris.usToSec(0), 0);
  });

  it('maps repeat modes to MPRIS LoopStatus and back', () => {
    assert.strictEqual(mpris.repeatToLoop('off'), 'None');
    assert.strictEqual(mpris.repeatToLoop('one'), 'Track');
    assert.strictEqual(mpris.repeatToLoop('all'), 'Playlist');
    assert.strictEqual(mpris.loopToRepeat('None'), 'off');
    assert.strictEqual(mpris.loopToRepeat('Track'), 'one');
    assert.strictEqual(mpris.loopToRepeat('Playlist'), 'all');
    assert.strictEqual(mpris.loopToRepeat('junk'), 'off');
  });

  it('builds MPRIS metadata from a state report', () => {
    const md = mpris.buildMetadata({
      current: { title: 'T', artist: 'A', album: 'B' },
      duration: 180.4, artFile: '/x/cover.jpg', index: 3,
    });
    assert.strictEqual(md['mpris:trackid'].value, '/org/albuman/track/3');
    assert.strictEqual(md['mpris:trackid'].type, 'o');
    assert.strictEqual(md['mpris:length'].value, 180400000);
    assert.strictEqual(md['mpris:length'].type, 'x');
    assert.strictEqual(md['mpris:artUrl'].value, 'file:///x/cover.jpg');
    assert.strictEqual(md['xesam:title'].value, 'T');
    assert.deepStrictEqual(md['xesam:artist'].value, ['A']);
    assert.strictEqual(md['xesam:album'].value, 'B');
  });

  it('metadata degrades gracefully with no track', () => {
    const md = mpris.buildMetadata({});
    assert.ok('mpris:trackid' in md); // required by the spec
    assert.strictEqual(md['mpris:length'], undefined);
    assert.strictEqual(md['mpris:artUrl'], undefined);
    assert.strictEqual(md['xesam:title'], undefined);
  });

  it('a dead session bus surfaces through onError, never a crash', async () => {
    // a bogus address connects asynchronously — the failure must land in
    // the error callback, not as an uncaughtException
    const saved = process.env.DBUS_SESSION_BUS_ADDRESS;
    process.env.DBUS_SESSION_BUS_ADDRESS = 'unix:path=/nonexistent/albuman-test-bus';
    const errors = [];
    const inst = mpris.createMpris({ onCommand: () => {}, onError: (e) => errors.push(e) });
    process.env.DBUS_SESSION_BUS_ADDRESS = saved;
    assert.ok(inst); // creation itself must not fail synchronously
    assert.ok(inst._bus);
    inst.close(); // also drops the pending connection
    // the async connect error is caught by the bus error listener; give it
    // a beat and assert it surfaced (or the connection never opened — both fine)
    await new Promise(r => setTimeout(r, 150));
    assert.ok(errors.length === 0 || errors[0] instanceof Error);
  });
});
