'use strict';
// Config dir, settings.json, logging — port of albuman/util.py
const fs = require('fs');
const path = require('path');
const os = require('os');

const APP_NAME = 'albuman';

function appdataBase() {
  const xdg = process.env.XDG_CONFIG_HOME;
  const base = (xdg && xdg.length > 0)
    ? path.join(xdg, APP_NAME)
    : path.join(os.homedir(), '.config', APP_NAME);
  try { fs.mkdirSync(base, { recursive: true }); } catch {}
  return base;
}

function settingsPath() { return path.join(appdataBase(), 'settings.json'); }

function loadSettings() {
  try {
    const p = settingsPath();
    if (!fs.existsSync(p)) return {};
    const data = JSON.parse(fs.readFileSync(p, 'utf8') || '{}');
    return (data && typeof data === 'object' && !Array.isArray(data)) ? data : {};
  } catch { return {}; }
}

function saveSettings(obj) {
  try {
    const p = settingsPath();
    const tmp = p + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
    fs.renameSync(tmp, p);
  } catch { try { fs.unlinkSync(settingsPath() + '.tmp'); } catch {} }
}

function getSetting(key, fallback) {
  const s = loadSettings();
  return (key in s) ? s[key] : fallback;
}

function setSetting(key, value) {
  const s = loadSettings();
  s[key] = value;
  saveSettings(s);
}
// Read-merge-save so concurrent writers (e.g. last_root from the library
// loader vs flac_root from the FLAC window) can't drop each other's keys
// (B11). Returns the merged settings object.
function mergeSettings(partial) {
  const p = (partial && typeof partial === 'object' && !Array.isArray(partial)) ? partial : {};
  const merged = { ...loadSettings(), ...p };
  saveSettings(merged);
  return merged;
}

function defaultMusicRoot() {
  const cand = path.join(os.homedir(), 'Music');
  try { return fs.statSync(cand).isDirectory() ? cand : null; } catch { return null; }
}

// Minimal rotating log: albuman.log, 1MB x 3, format "<iso> [LEVEL] name: msg"
function log(name, level, msg) {
  try {
    const file = path.join(appdataBase(), 'albuman.log');
    const line = `${new Date().toISOString()} [${String(level).toUpperCase()}] ${name}: ${msg}\n`;
    let size = 0;
    try { size = fs.statSync(file).size; } catch {}
    if (size + line.length > 1_000_000) {
      try {
        for (let i = 2; i >= 0; i--) {
          const a = i === 0 ? file : `${file}.${i}`;
          const b = `${file}.${i + 1}`;
          if (fs.existsSync(a)) fs.renameSync(a, b);
        }
      } catch {}
    }
    fs.appendFileSync(file, line, 'utf8');
  } catch {}
}

function setupLogging() {
  log('Albuman', 'info', 'logging initialised');
  return { info: (m) => log('Albuman', 'info', m) };
}

module.exports = {
  APP_NAME, appdataBase, loadSettings, saveSettings, mergeSettings,
  getSetting, setSetting, defaultMusicRoot, log, setupLogging,
};
