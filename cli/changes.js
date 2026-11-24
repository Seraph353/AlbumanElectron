#!/usr/bin/env node
'use strict';
// changes CLI — mirrors root changes.py
const backend = require('../src/backend');
const os = require('os');
const path = require('path');

function main() {
  const argv = process.argv.slice(2);
  let logPath = null, library = null, json = false, dbPath = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--log') logPath = argv[++i];
    else if (a === '--library') library = argv[++i];
    else if (a === '--json') json = true;
    else if (a === '--db') dbPath = argv[++i];
  }
  const music = path.join(os.homedir(), 'Music');
  logPath = logPath || path.join(music, 'changes.txt');
  library = library || music;
  const draft = backend.changes.draftChanges(logPath, library, null, dbPath || undefined);
  if (json) console.log(JSON.stringify(backend.changes.toPayload(draft), null, 2));
  else console.log(draft.text);
}
main();
