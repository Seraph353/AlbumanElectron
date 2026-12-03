'use strict';
// Unit tests for the visualizer registry's pure parts
// (renderer/visualizers.js — the drawing itself is canvas work).
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { AlbumanViz } = require('../renderer/visualizers');

describe('visualizer registry', () => {
  it('ships the four built-ins', () => {
    const names = AlbumanViz.names();
    assert.deepStrictEqual(names, ['bars', 'wave', 'radial', 'meter']);
    const labels = AlbumanViz.list();
    assert.ok(labels.every(l => typeof l.label === 'string' && l.label.length));
  });

  it('next() cycles through the registry', () => {
    assert.strictEqual(AlbumanViz.next('bars'), 'wave');
    assert.strictEqual(AlbumanViz.next('wave'), 'radial');
    assert.strictEqual(AlbumanViz.next('radial'), 'meter');
    assert.strictEqual(AlbumanViz.next('meter'), 'bars');
    // unknown names wrap to the first
    assert.strictEqual(AlbumanViz.next('nope'), 'bars');
  });

  it('rejects junk defs', () => {
    assert.throws(() => AlbumanViz.register(null), /bad visualizer/);
    assert.throws(() => AlbumanViz.register({ name: 'x' }), /bad visualizer/);
    assert.throws(() => AlbumanViz.register({ draw() {} }), /bad visualizer/);
  });

  it('create() falls back to the first visualizer for unknown names', () => {
    // no canvas in node — create() would throw on getContext, so only the
    // name fallback is asserted via a stubbed canvas
    const fakeCanvas = { getContext: () => ({ setTransform() {}, clearRect() {}, fillRect() {} }), width: 0, height: 0, clientWidth: 100, clientHeight: 40 };
    const inst = AlbumanViz.create('unknown', fakeCanvas, () => null);
    assert.strictEqual(inst.name, 'bars');
    assert.strictEqual(inst.label, 'Spectrum bars');
    inst.setName('radial');
    assert.strictEqual(inst.name, 'radial');
    inst.setName('junk');
    assert.strictEqual(inst.name, 'radial'); // unchanged
    inst.start();
    inst.stop(); // must be safe without a real rAF loop running
  });
});
