'use strict';
// Tests for hooks/commit-msg — the mechanical guard for the AGENTS.md
// commit-message format (hook mode and CI range mode).
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const HOOK = path.join(__dirname, '..', 'hooks', 'commit-msg');
const TRAILER = 'Co-authored-by: X <x@example.com>';

function runHook(args, opts = {}) {
  return spawnSync('sh', [HOOK, ...args], { encoding: 'utf8', timeout: 15000, ...opts });
}
function msgFile(dir, text) {
  const f = path.join(dir, 'msg.txt');
  fs.writeFileSync(f, text);
  return f;
}

describe('commit-msg guard (hook mode)', () => {
  const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-cmsg-'));

  it('accepts a well-formed message', () => {
    const r = runHook([msgFile(tmp(), `fix: repair the widget (B1)\n\n- one bullet\n\n${TRAILER}\n`)]);
    assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  });

  it('rejects a missing type prefix', () => {
    const r = runHook([msgFile(tmp(), `Rework the thing\n\n${TRAILER}\n`)]);
    assert.strictEqual(r.status, 1);
    assert.match(r.stdout, /type/);
  });

  it('rejects an unknown type', () => {
    const r = runHook([msgFile(tmp(), `refactor: rework the thing\n\n${TRAILER}\n`)]);
    assert.strictEqual(r.status, 1);
    assert.match(r.stdout, /refactor/);
  });

  it('rejects a type prefix with no description', () => {
    const r = runHook([msgFile(tmp(), `fix:\n\n${TRAILER}\n`)]);
    assert.strictEqual(r.status, 1);
    assert.match(r.stdout, /description/);
  });

  it('rejects a missing Co-authored-by trailer', () => {
    const r = runHook([msgFile(tmp(), 'fix: repair the widget (B1)\n\n- one bullet\n')]);
    assert.strictEqual(r.status, 1);
    assert.match(r.stdout, /Co-authored-by/);
  });

  it('exempts merges, reverts and release-tag subjects', () => {
    for (const subject of ['Merge branch \'feature\'', 'Revert "feat: thing"', '2.0.0']) {
      const r = runHook([msgFile(tmp(), `${subject}\n`)]);
      assert.strictEqual(r.status, 0, `subject "${subject}" should be exempt: ${r.stdout}`);
    }
  });
});

describe('commit-msg guard (range mode)', () => {
  it('flags bad commits in a range and passes clean ones', () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-cmsgrepo-'));
    const git = (args) => {
      const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', timeout: 15000 });
      assert.strictEqual(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
      return r.stdout.trim();
    };
    git(['init', '-q']);
    git(['config', 'user.email', 't@example.com']);
    git(['config', 'user.name', 't']);
    const commit = (msg) => {
      fs.appendFileSync(path.join(repo, 'log'), Math.random() + '\n');
      git(['add', '.']);
      git(['commit', '-q', '-m', msg]);
    };
    commit(`feat: first (Q1)\n\n- bullet\n\n${TRAILER}`);
    commit('bad subject with no type');
    commit(`fix: third (B2)\n\n- bullet\n\n${TRAILER}`);

    const bad = runHook(['--range', 'HEAD~2..HEAD~1'], { cwd: repo });
    assert.strictEqual(bad.status, 1, 'the bad commit must fail the range');
    assert.match(bad.stdout, /bad subject with no type/);

    const good = runHook(['--range', 'HEAD~1..HEAD'], { cwd: repo });
    assert.strictEqual(good.status, 0, good.stdout + good.stderr);
    assert.match(good.stdout, /OK/);
  });
});
