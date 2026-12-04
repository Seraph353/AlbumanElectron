'use strict';
/* Shared queue list renderer (classic script; no window-specific state).
   Used by the player shell's queue drawer (index.html) and the detachable
   queue popout window (queue-popout.html). YTM-style rows: per-item
   thumbnail (album art, cached), title + artist, click to jump, ✕ to
   remove, drag to reorder. `handlers` supplies the engine operations so
   each window wires its own engine access:

   AlbumanQueueView.renderList(ol, queue, {
     onJump(itemIdx), onRemove(itemIdx), onMove(fromPos, toPos),
     onOpenAlbum(item), onOpenArtist(item),   // optional: right-click menu
   }) */

const AlbumanQueueView = (() => {
  const artCache = new Map(); // art_file path → data URL (per window)

  async function thumbArt(img, artFile) {
    if (!artFile) return;
    let url = artCache.get(artFile);
    if (!url) {
      try {
        const data = await window.albuman.invoke('fs:readImageB64', artFile).then(r => (r && r.ok) ? r.result : null);
        if (data) {
          url = data.b64 ? `data:${data.mime || 'image/jpeg'};base64,${data.b64}` : (typeof data === 'string' ? `data:image/jpeg;base64,${data}` : null);
          if (url) artCache.set(artFile, url);
        }
      } catch { return; }
    }
    if (url) { img.src = url; img.hidden = false; }
  }

  // Resolve a queue item's album art: `artFor(item)` returns the art_file
  // path (or null). The drawer maps track path → album via the scan
  // model; the popout receives the resolved art paths inside the synced
  // queue and just reads them back.
  function renderList(ol, queue, artFor, handlers) {
    ol.innerHTML = '';
    const curItem = queue.pos >= 0 ? queue.order[queue.pos] : -1;
    let dragFrom = -1;
    queue.order.forEach((itemIdx, orderPos) => {
      const t = queue.items[itemIdx];
      if (!t) return;
      const li = document.createElement('li');
      li.className = 'qv-row';
      if (itemIdx === curItem) li.classList.add('cur');
      else if (queue.pos >= 0 && orderPos < queue.pos) li.classList.add('past');
      li.draggable = true;
      li.dataset.pos = String(orderPos);

      const img = document.createElement('img');
      img.className = 'qv-thumb';
      img.hidden = true;
      img.alt = '';
      const art = artFor(t);
      if (art) thumbArt(img, art);

      const meta = document.createElement('div');
      meta.className = 'qv-meta';
      const title = document.createElement('div');
      title.className = 'qv-title';
      title.textContent = t.title || t.path.split('/').pop();
      const sub = document.createElement('div');
      sub.className = 'qv-sub';
      sub.textContent = t.artist || '';
      meta.append(title, sub);

      const del = document.createElement('button');
      del.className = 'qv-x';
      del.title = 'Remove from queue';
      del.innerHTML = AlbumanIcons.svg('close');
      del.onclick = (e) => { e.stopPropagation(); handlers.onRemove(itemIdx); };

      li.append(img, meta, del);
      li.onclick = () => handlers.onJump(itemIdx);
      // right-click menu: open album / open artist / remove (per host)
      li.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const items = [];
        if (handlers.onOpenAlbum) items.push({ label: 'Open album', fn: () => handlers.onOpenAlbum(t) });
        if (handlers.onOpenArtist) items.push({ label: 'Open artist', fn: () => handlers.onOpenArtist(t) });
        if (handlers.onRemove) items.push({ label: 'Remove from queue', fn: () => handlers.onRemove(itemIdx) });
        if (items.length) showQueueMenu(e.clientX, e.clientY, items);
      });

      // drag & drop reorder (display positions)
      li.addEventListener('dragstart', (e) => {
        try {
          dragFrom = orderPos;
          li.classList.add('dragging');
          e.dataTransfer.setData('text/plain', String(orderPos));
          e.dataTransfer.effectAllowed = 'move';
        } catch { /* synthetic events carry no dataTransfer */ }
      });
      li.addEventListener('dragend', () => {
        li.classList.remove('dragging');
        ol.querySelectorAll('.qv-over').forEach(x => x.classList.remove('qv-over'));
      });
      li.addEventListener('dragover', (e) => {
        e.preventDefault();
        try { e.dataTransfer.dropEffect = 'move'; } catch {}
        if (orderPos !== dragFrom) li.classList.add('qv-over');
      });
      li.addEventListener('dragleave', () => li.classList.remove('qv-over'));
      li.addEventListener('drop', (e) => {
        e.preventDefault();
        li.classList.remove('qv-over');
        let from = dragFrom;
        if (from < 0) { try { from = Number(e.dataTransfer.getData('text/plain')); } catch {} }
        // dropping onto a row inserts before it (after it when moving down)
        let to = orderPos;
        if (from >= 0 && from !== to) handlers.onMove(from, to);
        dragFrom = -1;
      });

      ol.appendChild(li);
    });
  }

  // --- right-click context menu (drawer, fullscreen pane, popout) ---
  // Built from the per-surface handlers: album/artist opening is wired by
  // each host (the popout relays a command to the main window), removal
  // is always available.
  function closeQueueMenu() {
    document.querySelectorAll('.qv-menu').forEach(m => {
      if (m.classList.contains('closing')) return;
      m.classList.add('closing');
      setTimeout(() => m.remove(), 110); // matches menu-out duration
    });
  }
  function showQueueMenu(x, y, items) {
    closeQueueMenu();
    const menu = document.createElement('div');
    menu.className = 'qv-menu';
    for (const it of items) {
      const b = document.createElement('button');
      b.className = 'qv-menuitem';
      b.textContent = it.label;
      b.onclick = (e) => { e.stopPropagation(); closeQueueMenu(); it.fn(); };
      menu.appendChild(b);
    }
    document.body.appendChild(menu);
    // offsetWidth/Height ignore the running scale-in transform, so the
    // edge clamp stays accurate during the menu-in animation
    const r = { width: menu.offsetWidth, height: menu.offsetHeight };
    menu.style.left = `${Math.max(4, Math.min(x, window.innerWidth - r.width - 8))}px`;
    menu.style.top = `${Math.max(4, Math.min(y, window.innerHeight - r.height - 8))}px`;
    // dismiss on any click outside the menu (capture so removal cannot eat
    // the menu item's own click) or on the next contextmenu elsewhere
    const closer = (e) => { if (!menu.contains(e.target)) closeQueueMenu(); };
    setTimeout(() => {
      document.addEventListener('mousedown', closer, true);
      document.addEventListener('contextmenu', closer, true);
    }, 0);
  }

  // "3:24" style formatting shared by every queue surface
  function fmtTime(s) {
    if (!Number.isFinite(s) || s < 0) s = 0;
    s = Math.floor(s);
    const m = Math.floor(s / 60), h = Math.floor(m / 60);
    const two = (n) => String(n).padStart(2, '0');
    return h ? `${h}:${two(m % 60)}:${two(s % 60)}` : `${m}:${two(s % 60)}`;
  }

  return { renderList, fmtTime, showQueueMenu, closeQueueMenu };
})();
