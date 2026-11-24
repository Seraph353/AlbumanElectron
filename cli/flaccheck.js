#!/usr/bin/env node
'use strict';
// flaccheck CLI — mirrors root flaccheck.py: check (report only) / remux (container fix).
const backend = require('../src/backend');

function usage(exit = 2) {
  console.error(`usage:
  flaccheck check <path...> [-e exts] [-v] [--deep] [--json] [--no-progress]
  flaccheck remux <path...> [-e exts] [-o output] [--in-place] [--no-backup] [--overwrite] [--verify] [--dry-run] [--json]`);
  process.exit(exit);
}
function parseExts(val, def) {
  if (val == null) return def;
  if (String(val).toLowerCase() === 'any') return null;
  return String(val).split(',').map(s => s.trim()).filter(Boolean).map(s => s.startsWith('.') ? s.toLowerCase() : '.' + s.toLowerCase());
}
async function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  if (!cmd || !['check', 'remux'].includes(cmd)) usage();
  const paths = [];
  const opts = { ext: '.flac', verify: false, deep: false, json: false, progress: true, output: null, inPlace: false, noBackup: false, overwrite: false, dryRun: false };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-e' || a === '--ext') opts.ext = argv[++i];
    else if (a === '-v' || a === '--verify') opts.verify = true;
    else if (a === '--deep') opts.deep = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--no-progress') opts.progress = false;
    else if (a === '-o' || a === '--output') opts.output = argv[++i];
    else if (a === '--in-place') opts.inPlace = true;
    else if (a === '--no-backup') opts.noBackup = true;
    else if (a === '--overwrite') opts.overwrite = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '-q' || a === '--quiet') opts.quiet = true;
    else if (a.startsWith('-')) { console.error(`unknown flag ${a}`); usage(); }
    else paths.push(a);
  }
  if (!paths.length) usage();
  const useTty = process.stderr.isTTY && opts.progress && !opts.json;

  if (cmd === 'check') {
    const exts = parseExts(opts.ext, ['.flac']);
    let n = 0;
    const onReport = opts.json ? null : (sum, rep) => {
      if (opts.quiet && rep.status === 'info') return;
      console.log(backend.flaccheck.formatReport(rep, true));
      if (useTty) process.stderr.write(`\r  ${sum.scanned}`);
    };
    const sum = await backend.flaccheck.checkPaths(paths, {
      extensions: exts, verify: opts.verify, deep: opts.deep,
      progress: useTty ? ((d, t) => process.stderr.write(`\r  ${d}/${t}`)) : null,
      onReport,
    });
    if (useTty) process.stderr.write('\n');
    if (opts.json) {
      console.log(JSON.stringify({
        scanned: sum.scanned, ok: sum.ok, suspect: sum.suspect, bad: sum.bad,
        lossy: sum.lossy, need_remux: sum.need_remux, unverifiable: sum.unverifiable,
        files: sum.reports,
      }, null, 2));
    } else if (!opts.quiet || sum.bad || sum.suspect) {
      console.log(backend.flaccheck.formatSummary(sum));
    }
    process.exit((sum.bad || sum.suspect) ? 1 : 0);
  } else {
    // remux
    if (opts.output && paths.length !== 1) { console.error('--output needs exactly one input file'); process.exit(2); }
    if (opts.output && opts.inPlace) { console.error('--output and --in-place contradict each other'); process.exit(2); }
    const stat0 = (() => { try { return require('fs').statSync(paths[0]).isFile(); } catch { return false; } })();
    if (paths.length > 1 && !opts.output && !opts.inPlace) { console.error('several inputs: pass --in-place to fix them in their own folders'); process.exit(2); }
    const exts = parseExts(opts.ext, ['.flac']);
    const files = [];
    for (const p of paths) files.push(...backend.flaccheck.iterAudioFiles(p, exts));
    // single file with neither --output nor --in-place writes beside source via defaultTarget
    let failures = 0, okCount = 0;
    const outJson = [];
    for (const f of files) {
      const rep = await backend.flaccheck.probe(f, { verify: opts.verify });
      const plan = await backend.remux.planRemux(f, {
        target: (opts.output && stat0) ? opts.output : null,
        report: rep, overwrite: opts.overwrite, replace: opts.inPlace,
      });
      if (!plan.ok) {
        console.error(`  skip  ${f}: ${plan.reason}`);
        outJson.push({ path: f, ok: false, reason: plan.reason });
        failures++;
        continue;
      }
      console.log(`  plan  ${backend.remux.describePlan(plan)}`);
      if (opts.dryRun) { outJson.push({ path: f, ok: true, dry_run: true, target: plan.target }); okCount++; continue; }
      const res = await backend.remux.runRemux(plan, { replace: opts.inPlace, keepBackup: !opts.noBackup, overwrite: opts.overwrite });
      if (res.ok) { console.log(`  ok    ${res.message}`); outJson.push({ path: f, ok: true, target: plan.target, message: res.message, replaced: res.replaced, backup: res.backup, size: res.target_size }); okCount++; }
      else { console.error(`  fail  ${f}: ${res.message}`); outJson.push({ path: f, ok: false, reason: res.message }); failures++; }
    }
    if (opts.json) console.log(JSON.stringify({ files: outJson, failures }, null, 2));
    else console.log(`${opts.dryRun ? 'planned' : 'remuxed'} ${okCount}/${files.length}${failures ? `, ${failures} skipped` : ''}`);
    process.exit(failures ? 1 : 0);
  }
}
main().catch(e => { console.error(e.message); process.exit(2); });
