'use strict';
/* Detachable queue popout (WMP-style): a remote control over the engine
   that lives in the main window. State arrives on popout:state (relayed
   by main from the main window's popout:sync); every action goes back as
   a popout:cmd command, dispatched by the main window's player-ui.
   No model of its own, no file paths decided here — the synced queue
   items carry the resolved album art paths, which fs:readImageB64
   re-validates against the trust boundary like any renderer call. */

const $qo = (id) => document.getElementById(id);
let qoSeeking = false;

const cmd = (op, extra = {}) => window.albuman.invoke('popout:cmd', { op, ...extra }).catch(() => {});

// -- theme (T1): this window paints from the same stylesheet but never
//    sees the main window's applyTheme — apply the theme itself on load
//    (settings:get) and follow live changes through the popout:state
//    relay (the snapshot carries the theme field plus a followSystem
//    flag). Follow-system resolution mirrors renderer.js's
//    THEME_FAMILIES (source of truth); the non-dark palette ids mirror
//    renderer.js's THEMES.
const POPOUT_THEMES = ['light', 'paper', 'paper-dark'];
const POPOUT_FAMILIES = {
  dark: { dark: 'dark', light: 'light' },
  paper: { dark: 'paper-dark', light: 'paper' },
};
let qoThemeSetting = 'dark';
let qoFollowSystem = false;
let qoAccentColor = null;
function qoSystemDark() {
  return !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
}
function qoResolveTheme() {
  if (!qoFollowSystem) return qoThemeSetting;
  const fam = POPOUT_FAMILIES[qoThemeSetting] || POPOUT_FAMILIES.dark;
  return fam[qoSystemDark() ? 'dark' : 'light'];
}
function qoApplyTheme(resolved) {
  const el = document.documentElement;
  const t = POPOUT_THEMES.includes(resolved) ? resolved : '';
  if (t) el.dataset.theme = t;
  else delete el.dataset.theme;
  // accent override (§3.6): inject derived tokens as inline props, or
  // clear them so the palette's own accent shows
  const d = AlbumanAccent.derive(qoAccentColor, resolved || 'dark');
  AlbumanAccent.PROPS.forEach((p) => {
    if (!d) el.style.removeProperty(p);
    else el.style.setProperty(p, d[p === '--accent' ? '' : p.slice(9)]);
  });
}
function qoThemeTick() { qoApplyTheme(qoResolveTheme()); }
window.albuman.invoke('settings:get').then((r) => {
  if (r && r.ok && r.result) {
    qoThemeSetting = r.result.theme || 'dark';
    qoFollowSystem = !!r.result.follow_system;
    qoAccentColor = (/^#[0-9a-fA-F]{6}$/.test(r.result.accent_color || '') ? r.result.accent_color : null);
    qoThemeTick();
  }
}).catch(() => {});
// OS light/dark flips re-resolve a follow-system theme live
try {
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', qoThemeTick);
} catch {}

// -- transport --
$qo('qo-play').onclick = () => cmd('toggle');
$qo('qo-next').onclick = () => cmd('next');
$qo('qo-prev').onclick = () => cmd('prev');
$qo('qo-shuffle').onclick = () => cmd('shuffleToggle');
$qo('qo-repeat').onclick = () => cmd('repeatCycle');
const seek = $qo('qo-seek');
seek.addEventListener('input', () => { qoSeeking = true; });
seek.addEventListener('change', () => {
  cmd('seekTo', { frac: Number(seek.value) / 1000 });
  qoSeeking = false;
});
$qo('qo-vol').addEventListener('input', (e) => cmd('volume', { value: Number(e.target.value) / 100 }));
$qo('qo-mute').onclick = () => cmd('muteToggle');

// -- window buttons: both close the popout; reattach also reopens the drawer --
$qo('qo-reattach').onclick = () => window.albuman.invoke('popout:close').catch(() => {});
$qo('qo-close').onclick = () => window.albuman.invoke('popout:close').catch(() => {});

// -- queue list --
AlbumanQueueView.renderList($qo('qo-list'), { items: [], order: [], pos: -1 }, () => null, {
  onJump: () => {}, onRemove: () => {}, onMove: () => {},
});
let qoStamp = '';
function paint(state) {
  const t = state.queue.items[state.queue.pos >= 0 ? state.queue.order[state.queue.pos] : -1];
  $qo('qo-title').textContent = t ? (t.title || '') : '—';
  $qo('qo-sub').textContent = t ? [t.artist, t.album].filter(Boolean).join(' · ') : '';
  $qo('qo-play').innerHTML = AlbumanIcons.svg(state.playing ? 'pause' : 'play');
  $qo('qo-shuffle').classList.toggle('on', !!state.queue.shuffle);
  const rep = $qo('qo-repeat');
  rep.classList.toggle('on', state.queue.repeat !== 'off');
  rep.title = `Repeat: ${state.queue.repeat}`;
  rep.innerHTML = AlbumanIcons.svg(state.queue.repeat === 'one' ? 'repeatOne' : 'repeat');
  $qo('qo-pos').textContent = AlbumanQueueView.fmtTime(state.position);
  $qo('qo-dur').textContent = AlbumanQueueView.fmtTime(state.duration);
  if (!qoSeeking) {
    seek.value = state.duration ? String(Math.round((state.position / state.duration) * 1000)) : '0';
  }
  $qo('qo-vol').value = String(Math.round((state.volume || 0.9) * 100));
  $qo('qo-mute').innerHTML = AlbumanIcons.svg(state.muted ? 'mute' : 'volume');
  const stamp = `${state.queue.items.length}:${state.queue.pos}:${state.queue.shuffle}:${state.queue.repeat}:${state.queue.seed}`;
  if (stamp !== qoStamp) {
    qoStamp = stamp;
    AlbumanQueueView.renderList($qo('qo-list'), state.queue, (item) => item.art || null, {
      onJump: (itemIdx) => cmd('jump', { item: itemIdx }),
      onRemove: (itemIdx) => cmd('remove', { item: itemIdx }),
      onMove: (from, to) => cmd('move', { from, to }),
      // album/artist opening navigates the main window (relayed command)
      onOpenAlbum: (item) => cmd('openTrack', { path: item.path, target: 'album' }),
      onOpenArtist: (item) => cmd('openTrack', { path: item.path, target: 'artist' }),
    });
  }
}

// -- current track art (separate from the list thumbs; cached per path) --
const nowArt = new Map();
async function loadNowArt(artFile) {
  const img = $qo('qo-art');
  if (!artFile) { img.hidden = true; img.removeAttribute('src'); return; }
  let url = nowArt.get(artFile);
  if (!url) {
    try {
      const r = await window.albuman.invoke('fs:readImageB64', artFile);
      if (r && r.ok && r.result && r.result.b64) {
        url = `data:${r.result.mime || 'image/jpeg'};base64,${r.result.b64}`;
        nowArt.set(artFile, url);
      }
    } catch {}
  }
  if (url) { img.src = url; img.hidden = false; }
}

let lastArtFile = undefined;
window.albuman.on('popout:state', (state) => {
  if (!state || !state.queue) return;
  let themeChanged = false;
  if (typeof state.theme === 'string') { qoThemeSetting = state.theme; themeChanged = true; }
  if (typeof state.followSystem === 'boolean') {
    if (qoFollowSystem !== state.followSystem) themeChanged = true;
    qoFollowSystem = state.followSystem;
  }
  if (themeChanged) qoThemeTick();
  if ('accent' in state) {
    const acc = (/^#[0-9a-fA-F]{6}$/.test(state.accent || '') ? state.accent : null);
    if (acc !== qoAccentColor) { qoAccentColor = acc; qoThemeTick(); }
  }
  paint(state);
  const t = state.queue.items[state.queue.pos >= 0 ? state.queue.order[state.queue.pos] : -1];
  const art = t ? t.art : null;
  if (art !== lastArtFile) {
    lastArtFile = art;
    loadNowArt(art);
  }
});
// This window may load after a sync was already broadcast (events sent to
// a not-yet-loaded page are dropped) — ask the main window to re-publish
// the current engine state once, so the popout never sits empty.
window.albuman.invoke('popout:cmd', { op: 'resync' }).catch(() => {});
