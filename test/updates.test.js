'use strict';
// Tests for the auto-updater's pure helpers (src/updates.js): tag
// normalization, compare URL building and commit-list parsing. No network.
const { describe, it } = require('node:test');
const assert = require('node:assert');

const u = require('../src/updates');

describe('update tags & compare url', () => {
  it('v-prefixes bare semver and leaves tagged versions alone', () => {
    assert.strictEqual(u.tagFor('2.0.1'), 'v2.0.1');
    assert.strictEqual(u.tagFor('v2.0.2'), 'v2.0.2');
    assert.strictEqual(u.tagFor(''), 'v');
  });

  it('builds a GitHub compare url between the two release tags', () => {
    assert.strictEqual(
      u.compareUrl('Seraph353', 'AlbumanElectron', '2.0.1', '2.1.0'),
      'https://api.github.com/repos/Seraph353/AlbumanElectron/compare/v2.0.1...v2.1.0'
    );
  });

  it('escapes owner and repo in the url', () => {
    const url = u.compareUrl('a/b', 'c d', '1.0.0', '1.0.1');
    assert.ok(url.includes('/a%2Fb/'));
    assert.ok(url.includes('/c%20d/'));
  });
});

describe('parseCompare (changelog for the update window)', () => {
  it('keeps sha, subject line, author and date', () => {
    const commits = u.parseCompare({
      commits: [{
        sha: '0123456789abcdef',
        commit: {
          message: 'feat: do the thing (§5.2)\n\nlong body\nthat should be dropped',
          author: { name: 'Enveeous', date: '2026-12-01T10:00:00Z' },
        },
      }],
    });
    assert.deepStrictEqual(commits, [{
      sha: '0123456', message: 'feat: do the thing (§5.2)',
      author: 'Enveeous', date: '2026-12-01T10:00:00Z',
    }]);
  });

  it('drops commits with an empty subject and tolerates junk payloads', () => {
    assert.deepStrictEqual(u.parseCompare({ commits: [{ sha: 'a', commit: { message: 'x' } }, { sha: 'b', commit: { message: '\n\nbody only' } }] }), [
      { sha: 'a', message: 'x', author: '', date: '' },
    ]);
    assert.deepStrictEqual(u.parseCompare({}), []);
    assert.deepStrictEqual(u.parseCompare(null), []);
  });
});
