// Polytopia Planner v3 – CORE: state, persistence, grid, board rendering, gestures, modes, UI helpers.
window.PP = window.PP || {};
(function (PP) {
  'use strict';

  const $ = s => document.querySelector(s);
  const LS_KEY = 'polyplan.v2';
  const BLANK = { w: 1200, h: 1600 };
  const DEFAULT_GRID = { ox: 600, oy: 200, ux: 60, uy: 36, vx: -60, vy: 36 };
  const EMOJI_FONT = '"Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji",system-ui,sans-serif';
  const COLOR = { me: '#3a86ff', enemy: '#ef476f', meCity: '#2758b0', enemyCity: '#a82a4a' };
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
  const clone = v => JSON.parse(JSON.stringify(v));

  // ---------------------------------------------------------------- utils
  PP.util = PP.util || {};
  PP.util.uid = () => Date.now().toString(36).slice(-4) + Math.random().toString(36).slice(2, 8);
  PP.util.clamp = clamp;

  // ---------------------------------------------------------------- state
  function defaults() {
    return {
      version: 6,
      board: null,
      grid: Object.assign({}, DEFAULT_GRID),
      units: [],      // UNITS coins { id, c, r, side, type, hp, vet, bonus, color? }
      cities: [],     // legacy (engine.effectiveBonus); not drawn in v6
      combat: { attackers: [], targets: [] },
      build: { stars: 5, income: 2, owned: [], planned: [], unitCounts: {}, placements: [], rewards: {} },
      tiles: {},      // '<c>,<r>' → { terrain, res:[], bld, src }  (COST + MARKET)
      marks: [],      // DRAW { id, kind:'arrow'|'cross'|'ring', c1, r1, c2?, r2?, color, size }
      market: { region: null, includePlanned: true },
      // CORE-only UI prefs
      ui: { showGrid: false, mode: null, drawerOpen: true, drawerW: 0, sheetFull: false, last: { side: 'me', type: 'warrior', tab: 'unit' } },
    };
  }
  function fillDefaults(t, d) {
    for (const k of Object.keys(d)) {
      const dv = d[k], tv = t[k];
      if (tv === undefined || (dv !== null && tv === null && k !== 'board')) t[k] = clone(dv);
      else if (Array.isArray(dv) && !Array.isArray(tv)) t[k] = clone(dv);
      else if (isObj(dv)) { if (!isObj(tv)) t[k] = clone(dv); else fillDefaults(tv, dv); }
    }
    return t;
  }
  function loadState() {
    let s = null;
    try { s = JSON.parse(localStorage.getItem(LS_KEY)); } catch (e) { s = null; }
    if (!isObj(s)) s = {};
    const oldVersion = +s.version || 0;
    delete s.world; delete s.arrows; // v5 fields
    fillDefaults(s, defaults());
    if (oldVersion < 6) { s.ui.showGrid = false; s.ui.drawerOpen = true; delete s.ui.panelCollapsed; s.ui.mode = null; }
    s.version = 6;
    if (!['image', 'blank', null].includes(s.board)) s.board = null;
    for (const k of ['ox', 'oy', 'ux', 'uy', 'vx', 'vy']) if (!isFinite(s.grid[k])) s.grid = Object.assign({}, DEFAULT_GRID);
    return s;
  }
  PP.state = loadState();
  const S = () => PP.state;

  let saveTimer = 0;
  let switching = false; // v49: a saved game is being opened – no saving of the old state while the page reloads
  // v49 (games got mixed up / lost): every tab remembers which game it shows. If another tab opens another game (or
  // changes this one), this tab is "stale": it must not write its old state over the shared slot any more – its changes
  // go to its own game's slot, and a bar asks to reload. Each game is also mirrored into its own IndexedDB slot.
  let stale = false, saveFailed = false, mirrorTimer = 0, lastSaved = 0;
  function saveNow() {
    clearTimeout(saveTimer); saveTimer = 0;
    if (switching) return;
    if (MY_GAME) PP.state.gameId = MY_GAME; // which game this state belongs to (checked at start)
    const json = JSON.stringify(PP.state);
    if (!stale) {
      try { ownWrite = json; localStorage.setItem(LS_KEY, json); lastSaved = Date.now(); if (saveFailed) { saveFailed = false; PP.ui && PP.ui.toast && PP.ui.toast('Saved again ✓'); } }
      catch (e) { console.warn('save failed', e); if (!saveFailed) { saveFailed = true; PP.ui && PP.ui.toast && PP.ui.toast('⚠ Could not save – the browser storage is full. Delete old games in Menu › Games.', 6000); } }
    }
    clearTimeout(mirrorTimer); mirrorTimer = setTimeout(() => mirrorGame(json), stale ? 0 : 1500);
    if (!stale && PP.gameIO && PP.gameIO.onSaved) { try { PP.gameIO.onSaved(); } catch (e) { console.warn(e); } } // v53 device sync
  }
  let ownWrite = null;
  // v32 undo: every save compares the state (without the view settings in .ui) with the last one; a change puts the
  // old state on the undo stack. A new screenshot clears it (the image itself cannot be undone).
  const UNDO_MAX = 50;
  let undoStack = [], lastSnap = null;
  const snapOf = st => JSON.stringify(Object.assign({}, st, { ui: null }));
  function trackUndo() {
    const cur = snapOf(PP.state);
    if (lastSnap !== null && cur !== lastSnap) { undoStack.push(lastSnap); if (undoStack.length > UNDO_MAX) undoStack.shift(); }
    lastSnap = cur;
    updateUndo();
  }
  function updateUndo() { const b = document.getElementById('undoBtn'); if (b) b.disabled = !undoStack.length; }
  function clearUndo() { undoStack = []; lastSnap = snapOf(PP.state); updateUndo(); }
  function undo() {
    if (!undoStack.length) return false;
    const prev = undoStack.pop(), s = JSON.parse(prev);
    s.ui = PP.state.ui; PP.state = s; lastSnap = prev;
    sanitize(); saveNow(); updateUndo();
    refresh();
    return true;
  }
  function save() { trackUndo(); clearTimeout(saveTimer); saveTimer = setTimeout(saveNow, 200); }
  window.addEventListener('pagehide', () => { if (saveTimer) saveNow(); });
  document.addEventListener('visibilitychange', () => { if (document.hidden && saveTimer) saveNow(); });

  // remove dangling references (deleted units/cities, side changes)
  function sanitize() {
    const st = S();
    const uById = new Map(st.units.map(u => [u.id, u]));
    st.combat.attackers = (st.combat.attackers || []).filter(id => uById.has(id) && uById.get(id).side === 'me');
    st.combat.targets = (st.combat.targets || []).filter(id => uById.has(id) && uById.get(id).side === 'enemy');
  }

  // IndexedDB for the screenshot (too big for localStorage)
  const idb = {
    open() {
      return new Promise((res, rej) => {
        const r = indexedDB.open('polyplan', 1);
        r.onupgradeneeded = () => r.result.createObjectStore('kv');
        r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
      });
    },
    // v52 (A1: "Screenshot not found" on phones): Safari/WebKit sometimes loses Blobs (above all Files from the photo
    // picker) kept in IndexedDB – they are stored as plain bytes + type now and turned back into a Blob when read
    async set(k, v) {
      try {
        if (typeof Blob !== 'undefined' && v instanceof Blob) {
          const buf = v.arrayBuffer ? await v.arrayBuffer() : await new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.onerror = () => rej(fr.error); fr.readAsArrayBuffer(v); });
          v = { ppBlob: 1, type: v.type || 'image/png', buf };
        }
        const db = await this.open();
        await new Promise((res, rej) => { const tx = db.transaction('kv', 'readwrite'); tx.objectStore('kv').put(v, k); tx.oncomplete = res; tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error); });
        return true;
      } catch (e) { console.warn('idb set failed', e); return false; }
    },
    async get(k) {
      try {
        const db = await this.open();
        const v = await new Promise(res => { const r = db.transaction('kv').objectStore('kv').get(k); r.onsuccess = () => res(r.result); r.onerror = () => res(null); });
        if (v && v.ppBlob && v.buf) return new Blob([v.buf], { type: v.type || 'image/png' });
        if (typeof Blob !== 'undefined' && v instanceof Blob && !v.size) return null; // a Blob that lost its data
        return v;
      } catch (e) { return null; }
    },
    async del(k) {
      try {
        const db = await this.open();
        await new Promise(res => { const tx = db.transaction('kv', 'readwrite'); tx.objectStore('kv').delete(k); tx.oncomplete = res; tx.onerror = res; });
      } catch (e) { /* ignore */ }
    },
  };

  // ---------------------------------------------------------------- saved games (v49)
  // The open game lives where it always did (localStorage LS_KEY + IndexedDB 'img'), so nothing changes for old data.
  // The other games are parked in IndexedDB ('game.<id>' = state JSON, 'img.<id>' = screenshot). Switching parks the
  // open game, puts the chosen one in place and reloads the page – the app starts from storage as usual.
  // List (small, localStorage): { cur: id, list: [{ id, name, t, thumb }] }
  const GAMES_KEY = 'polyplan.games';
  const gid = () => 'g' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  function gamesList() {
    let g = null;
    try { g = JSON.parse(localStorage.getItem(GAMES_KEY)); } catch (e) { g = null; }
    if (!isObj(g) || !Array.isArray(g.list) || !g.list.length || !g.list.some(x => x.id === g.cur)) {
      const id = gid(); g = { cur: id, list: [{ id, name: 'Game 1', t: Date.now(), thumb: null }] };
      try { localStorage.setItem(GAMES_KEY, JSON.stringify(g)); } catch (e) { /* full */ }
    }
    return g;
  }
  const saveGames = g => { try { localStorage.setItem(GAMES_KEY, JSON.stringify(g)); return true; } catch (e) { return false; } };
  const MY_GAME = (() => { try { return gamesList().cur; } catch (e) { return null; } })();
  // the open game is also kept in its own slot (what "Open" reads) – so nothing is lost if the shared slot gets mixed up
  // the screenshot of this tab's game: its own slot, and the shared one unless another tab has taken over
  // v52 (A1): check that the screenshot really is in storage – else say so right away (not only next time)
  let imgVer = 0; // v53: a new screenshot (device sync uploads it once)
  // v55 (sync bug): the newest screenshot in memory – the device sync used to read it from IndexedDB while it was still
  // being written and sent the OLD picture with the NEW grid (and never the new picture)
  let imgBlobNow = null;
  async function storeImg(blob) {
    imgVer++; imgBlobNow = blob;
    const a = MY_GAME ? idb.set('img.' + MY_GAME, blob) : Promise.resolve(true), b = !stale ? idb.set('img', blob) : Promise.resolve(true);
    const ok = (await a) && (await b);
    const back = ok ? await idb.get(MY_GAME ? 'img.' + MY_GAME : 'img') : null;
    // v53 (tester): calm note, only once per device (private mode / in-app browsers hit this every time)
    if (!ok || !back || !back.size) {
      let seen = false; try { seen = !!localStorage.getItem('polyplan.noKeepSeen'); localStorage.setItem('polyplan.noKeepSeen', '1'); } catch (e) { /* no storage */ }
      if (!seen && PP.ui && PP.ui.toast) PP.ui.toast('Note: this browser won’t keep the screenshot after you close the app – just load it again next time.', 5000);
    }
    // ask the browser to keep our data (phones clear site storage when space is short)
    try { if (navigator.storage && navigator.storage.persist && !(await navigator.storage.persisted())) navigator.storage.persist(); } catch (e) { /* not supported */ }
    return ok;
  }
  async function mirrorGame(json) { if (!MY_GAME || switching) return false; const ok = await idb.set('game.' + MY_GAME, json || JSON.stringify(PP.state)); if (ok) lastSaved = Date.now(); return ok; }
  function goStale(why) {
    if (stale) return; stale = true;
    const b = document.createElement('div'); b.id = 'staleBar';
    b.innerHTML = `<span>⚠ ${why} – this tab shows an old state. Your changes here are kept in this game.</span><button type="button">Reload</button>`;
    b.querySelector('button').onclick = () => location.reload();
    document.body.appendChild(b);
  }
  window.addEventListener('storage', e => {
    if (switching) return;
    if (e.key === GAMES_KEY) { let g = null; try { g = JSON.parse(e.newValue); } catch (er) { g = null; } if (g && g.cur && g.cur !== MY_GAME) goStale('Another tab opened another game'); }
    else if (e.key === LS_KEY && e.newValue !== ownWrite) goStale('This game was changed in another tab');
  });
  // small picture of the screenshot for the list (JPEG, 120 px wide)
  function thumbOf() {
    try {
      if (!img || S().board !== 'image') return null;
      const W = 120, H = Math.max(1, Math.round(W * img.naturalHeight / img.naturalWidth)), c = document.createElement('canvas');
      c.width = W; c.height = Math.min(H, 220);
      c.getContext('2d').drawImage(img, 0, 0, W, H);
      return c.toDataURL('image/jpeg', 0.6);
    } catch (e) { return null; }
  }
  // park the open game in its slot (state + screenshot); also refreshes its entry in the list
  async function parkCurrent(g) {
    saveNow();
    const id = MY_GAME || g.cur, e = g.list.find(x => x.id === id);
    if (!(await idb.set('game.' + id, JSON.stringify(PP.state)))) return false;
    // the screenshot: this tab's own copy (the shared 'img' may belong to another tab's game)
    const blob = S().board === 'image' ? (await idb.get('img.' + id)) || (!stale ? await idb.get('img') : null) : null;
    if (blob) { if (!(await idb.set('img.' + id, blob))) return false; } else if (S().board !== 'image') await idb.del('img.' + id);
    if (e) { e.t = Date.now(); const th = thumbOf(); if (th || S().board !== 'image') e.thumb = th; }
    lastSaved = Date.now();
    return true;
  }
  // make game id the open one (its parked state → LS_KEY, its screenshot → 'img'), then reload
  async function openGame(g, id, fresh) {
    const st = id ? await idb.get('game.' + id) : null;
    let s = null; try { s = st ? JSON.parse(st) : null; } catch (e) { s = null; }
    // a saved game whose data can't be read: don't open it as an empty game (that looked like "everything deleted")
    if (!fresh && !isObj(s)) { toast('⚠ This game could not be loaded from the browser storage', 5000); return; }
    // a new / empty game keeps the view settings (panel, last unit …) but nothing of the board
    if (!isObj(s)) s = { ui: Object.assign({}, S().ui, { mode: S().ui.mode }) };
    const blob = id ? await idb.get('img.' + id) : null;
    if (blob) await idb.set('img', blob); else { await idb.del('img'); if (s.board === 'image') s.board = null; }
    g.cur = id; saveGames(g);
    clearTimeout(saveTimer); saveTimer = 0; switching = true;
    localStorage.setItem(LS_KEY, JSON.stringify(s));
    location.reload();
  }
  // v49: one game as a file (state + screenshot) – to move it to another device or share it
  const blobToDataUrl = b => new Promise(res => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = () => res(null); r.readAsDataURL(b); });
  async function exportGame(g) {
    saveNow();
    const e = g.list.find(x => x.id === MY_GAME) || { name: 'Game' };
    const blob = S().board === 'image' ? (await idb.get('img.' + MY_GAME)) || (await idb.get('img')) : null;
    const data = { format: 'polytopia-planner-game', v: 1, name: e.name, saved: new Date().toISOString(), state: Object.assign({}, PP.state, { gameId: null }), image: blob ? await blobToDataUrl(blob) : null };
    const fname = 'polytopia-' + (e.name || 'game').replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '-').slice(0, 40) + '.json';
    const file = new File([JSON.stringify(data)], fname, { type: 'application/json' });
    // phone: the share sheet (AirDrop, messengers, mail …); else a download
    try { if (navigator.canShare && navigator.canShare({ files: [file] })) { await navigator.share({ files: [file], title: e.name }); return; } } catch (er) { if (er && er.name === 'AbortError') return; }
    const a = document.createElement('a'); a.href = URL.createObjectURL(file); a.download = fname; document.body.appendChild(a); a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
    toast('Game saved as ' + fname, 3000);
  }
  function importGame(g) {
    // v49: the input is put into the page (iPhone Safari does not report the chosen file of a detached input) and takes any
    // file (a .json filter greys the file out on some phones); every problem is said instead of silently doing nothing
    const inp = document.createElement('input'); inp.type = 'file';
    inp.style.cssText = 'position:fixed;left:-1000px;top:0;width:1px;height:1px;opacity:0';
    document.body.appendChild(inp);
    const cleanup = () => setTimeout(() => inp.remove(), 1000);
    inp.addEventListener('change', async () => {
      try {
        const f = inp.files && inp.files[0]; if (!f) { cleanup(); return; }
        toast('Importing “' + f.name + '”…', 4000);
        let d = null; try { d = JSON.parse(f.text ? await f.text() : await new Response(f).text()); } catch (er) { d = null; }
        if (!d || d.format !== 'polytopia-planner-game' || !isObj(d.state)) { toast('⚠ “' + f.name + '” is not a Polytopia Planner game file (Menu › Games › Export)', 6000); cleanup(); return; }
        if (!(await parkCurrent(g))) { toast('⚠ Could not save this game first – not importing (storage full?)', 6000); cleanup(); return; }
        const nid = gid(), st = Object.assign({}, d.state, { gameId: nid });
        st.ui = Object.assign({}, S().ui, { mode: (d.state.ui && d.state.ui.mode) || S().ui.mode }); // keep this device's view settings
        let okImg = true;
        if (d.image) {
          try { const bin = atob(d.image.split(',')[1] || ''), u8 = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
            const mime = (d.image.match(/^data:([^;,]+)/) || [])[1] || 'image/png'; okImg = await idb.set('img.' + nid, new Blob([u8], { type: mime })); }
          catch (er) { okImg = false; }
        }
        if (!d.image || !okImg) { if (st.board === 'image') st.board = null; if (d.image) toast('⚠ The screenshot could not be stored – the game comes without it', 5000); }
        if (!(await idb.set('game.' + nid, JSON.stringify(st)))) { toast('⚠ Could not import (storage full?)', 6000); cleanup(); return; }
        const used = new Set(g.list.map(x => x.name)); let name = String(d.name || 'Imported game').slice(0, 36); if (used.has(name)) name += ' (2)';
        g.list.push({ id: nid, name, t: Date.now(), thumb: null });
        cleanup();
        await openGame(g, nid);
      } catch (er) { toast('⚠ Import failed: ' + (er && er.message ? er.message : er), 6000); cleanup(); }
    });
    inp.click();
  }
  const ago = t => { const m = Math.round((Date.now() - t) / 60000); return m < 1 ? 'just now' : m < 60 ? m + ' min ago' : m < 1440 ? Math.round(m / 60) + ' h ago' : Math.round(m / 1440) + ' d ago'; };
  function openGames() {
    const g = gamesList();
    const cur = g.list.find(x => x.id === g.cur);
    if (cur) { const th = thumbOf(); if (th) { cur.thumb = th; saveGames(g); } }
    const row = x => {
      const on = x.id === g.cur;
      return `<div class="game${on ? ' on' : ''}">` +
        (x.thumb ? `<img src="${x.thumb}" alt="">` : '<span class="nothumb">🗺️</span>') +
        `<span class="gn"><b>${esc(x.name)}</b><small>${on ? 'open now' + (lastSaved ? ' · saved ' + new Date(lastSaved).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '') : 'saved ' + ago(x.t)}</small></span>` +
        (on ? `<button class="gopen" data-g="save" title="Save this game now">💾 Save</button>` : `<button class="gopen" data-g="open" data-id="${x.id}">Open</button>`) +
        `<button class="gic" data-g="ren" data-id="${x.id}" aria-label="Rename ${esc(x.name)}">✏️</button>` +
        `<button class="gic" data-g="del" data-id="${x.id}" aria-label="Delete ${esc(x.name)}">🗑️</button></div>`;
    };
    PP.ui.openSheet(`
      <div class="sheethead"><button class="back" data-g="back" aria-label="Back">‹</button><b>Games</b><button class="x" data-g="close" aria-label="Close">✕</button></div>
      <p class="note" style="margin-top:0">Keep several games apart (e.g. a few 24 h games) – each with its own screenshot, units, plans and notes.</p>
      <div class="games">${g.list.slice().sort((a, b) => (b.id === g.cur) - (a.id === g.cur) || b.t - a.t).map(row).join('')}</div>
      <button class="btn block" data-g="new">＋ New game</button>
      <button class="btn block" data-g="sync">🔗 Sync with another device${PP.sync && PP.sync.linked() ? ' <small>· on</small>' : ''}</button>
      <div class="gx"><button class="btn" data-g="export">⤴ Export this game</button><button class="btn" data-g="import">⤵ Import a game</button></div>
      <p class="note" style="margin-top:4px">Export makes one file (screenshot, marks, plan, notes) – open it with Import on another phone or computer.</p>
      <p class="note">Saved on this device only (this browser).</p>`,
    async (ev, b) => {
      if (!b || switching) return;
      const a = b.dataset.g, id = b.dataset.id, e = g.list.find(x => x.id === id);
      if (a === 'close') { PP.ui.closeSheet(); return; }
      if (a === 'back') { openMenu(); return; }
      if (a === 'ren' && e) {
        const nm = window.prompt('Name of this game', e.name);
        if (nm && nm.trim()) { e.name = nm.trim().slice(0, 40); saveGames(g); updateHeader(); openGames(); }
        return;
      }
      if (a === 'del' && e) {
        if (!PP.ui.confirm(`Delete “${e.name}”? Its screenshot, units, plans and notes are gone for good.`)) return;
        g.list = g.list.filter(x => x.id !== id);
        await idb.del('game.' + id); await idb.del('img.' + id);
        if (id === g.cur) { // the open game: go to the newest other one, or start a fresh one
          const nx = g.list.slice().sort((p, q) => q.t - p.t)[0];
          if (nx) { await openGame(g, nx.id); return; }
          const nid = gid(); g.list.push({ id: nid, name: 'Game 1', t: Date.now(), thumb: null }); await openGame(g, nid, true); return;
        }
        saveGames(g); openGames(); return;
      }
      if (a === 'open' && e) {
        toast('Opening “' + e.name + '”…');
        if (!(await parkCurrent(g))) { toast('⚠ Could not save this game first – not switching (storage full?)', 6000); return; }
        await openGame(g, id); return;
      }
      if (a === 'sync') { if (PP.sync) PP.sync.open(); return; }
      if (a === 'export') { exportGame(g); return; }
      if (a === 'import') { importGame(g); return; }
      if (a === 'save') { const ok = await parkCurrent(g); saveGames(g); toast(ok ? '💾 Saved' : '⚠ Could not save (storage full?)', 3000); openGames(); return; }
      if (a === 'new') {
        const used = new Set(g.list.map(x => x.name));
        let n = g.list.length + 1; while (used.has('Game ' + n)) n++;
        const name = (window.prompt('Name of the new game', 'Game ' + n) || '').trim();
        if (!name) return;
        if (!(await parkCurrent(g))) { toast('⚠ Could not save this game first – not switching (storage full?)', 6000); return; }
        const nid = gid(); g.list.push({ id: nid, name: name.slice(0, 40), t: Date.now(), thumb: null });
        await openGame(g, nid, true);
      }
    });
  }
  const curGameName = () => { try { const g = JSON.parse(localStorage.getItem(GAMES_KEY)); const e = g && g.list && g.list.find(x => x.id === g.cur); return e ? e.name : null; } catch (e) { return null; } };

  // ---------------------------------------------------------------- v53 device sync (js/sync.js) – what it needs from here
  // The game state without this device's view settings (ui); only the tribe colour and the turn go along.
  const SYNC_UI = ['myColor', 'turn'];
  PP.gameIO = {
    get id() { return MY_GAME; },
    get imgVer() { return imgVer; },
    get busy() { return stale || switching; },
    name: () => curGameName(),
    toast: (t, ms) => toast(t, ms),
    payload() {
      const ui = {}; SYNC_UI.forEach(k => { if (S().ui[k] !== undefined) ui[k] = S().ui[k]; });
      return Object.assign({}, S(), { ui, gameId: null });
    },
    async imageBlob() { return S().board === 'image' ? imgBlobNow || (MY_GAME && (await idb.get('img.' + MY_GAME))) || (!stale ? await idb.get('img') : null) : null; },
    // a newer state (and maybe screenshot) from the other device: replaces this game, keeps this device's view
    async applyRemote(remote, blob) {
      const s = Object.assign({}, remote), ui = Object.assign({}, S().ui);
      SYNC_UI.forEach(k => { if (remote.ui && remote.ui[k] !== undefined) ui[k] = remote.ui[k]; });
      s.ui = ui; fillDefaults(s, defaults()); s.gameId = MY_GAME;
      if (!blob && s.board === 'image' && !img) s.board = null;
      PP.state = s; sanitize(); clearUndo();
      if (blob) {
        imgBlobNow = blob;
        if (MY_GAME) await idb.set('img.' + MY_GAME, blob);
        if (!stale) await idb.set('img', blob);
        await loadImageBlob(blob, false);
      }
      saveNow(); refresh();
    },
    // a game from the other device as a new game here (then opened – the page reloads)
    async addGame(name, remote, blob, onId) {
      const g = gamesList();
      if (!(await parkCurrent(g))) return false;
      const nid = gid(), st = Object.assign({}, remote, { gameId: nid }), ui = Object.assign({}, S().ui);
      SYNC_UI.forEach(k => { if (remote.ui && remote.ui[k] !== undefined) ui[k] = remote.ui[k]; });
      st.ui = ui;
      if (blob) { if (!(await idb.set('img.' + nid, blob))) st.board = null; } else if (st.board === 'image') st.board = null;
      if (!(await idb.set('game.' + nid, JSON.stringify(st)))) return false;
      const used = new Set(g.list.map(x => x.name)); let nm = String(name || 'Synced game').slice(0, 36); if (used.has(nm)) nm += ' (synced)';
      g.list.push({ id: nid, name: nm, t: Date.now(), thumb: null });
      if (onId) onId(nid);
      await openGame(g, nid);
      return true;
    },
    // open one of the games on this device (the one linked to a sync link that was opened again)
    async openId(id) { const g = gamesList(); if (id === MY_GAME) return; if (!(await parkCurrent(g))) return; await openGame(g, id); },
    hasGame: id => gamesList().list.some(x => x.id === id),
    games: () => openGames(),
  };

  // ---------------------------------------------------------------- find
  PP.find = {
    unitAt: (c, r) => S().units.find(u => u.c === c && u.r === r) || null,
    cityAt: (c, r) => S().cities.find(x => x.c === c && x.r === r) || null,
    // v51 (issue #2): no city within 2 tiles of another one – a known city on one of the 24 tiles around (c, r)
    // v52: only cities the user set count (not the detection's suggestions, not ones taken away)
    cityNear: (c, r) => { const nc = (S().build && S().build.noCity) || []; return S().cities.find(x => x && x.src !== 'auto' && !(x.c === c && x.r === r) && nc.indexOf(x.c + ',' + x.r) < 0 && Math.max(Math.abs(x.c - c), Math.abs(x.r - r)) <= 2) || null; },
    unit: id => S().units.find(u => u.id === id) || null,
    city: id => S().cities.find(x => x.id === id) || null,
  };

  // ---------------------------------------------------------------- data fallbacks
  const FALLBACK_UNITS = { warrior: { name: 'Warrior', icon: '⚔️', hp: 10, atk: 2, def: 2, mov: 1, rng: 1, cost: 2, tech: null } };
  const UNITS = () => (PP.UNITS && Object.keys(PP.UNITS).length ? PP.UNITS : FALLBACK_UNITS);
  const unitDef = u => UNITS()[u.type] || Object.values(UNITS())[0];
  function maxHp(u) {
    if (PP.engine && PP.engine.maxHp) { try { const v = PP.engine.maxHp(u); if (isFinite(v)) return v; } catch (e) { /* fallthrough */ } }
    return (unitDef(u).hp || 10) + (u.vet ? 5 : 0);
  }
  function effBonus(u) {
    if (PP.engine && PP.engine.effectiveBonus) { try { return PP.engine.effectiveBonus(u, S().cities); } catch (e) { /* ignore */ } }
    return u.bonus || 1;
  }
  const arrowColors = () => (PP.ARROW_COLORS && PP.ARROW_COLORS.length ? PP.ARROW_COLORS : ['#ffaa00', '#06d6a0', '#ef476f', '#4cc9f0']);

  // ---------------------------------------------------------------- grid
  PP.grid = {
    center(c, r) { const g = S().grid; return { x: g.ox + c * g.ux + r * g.vx, y: g.oy + c * g.uy + r * g.vy }; },
    frac(x, y) {
      const g = S().grid, det = g.ux * g.vy - g.vx * g.uy || 1e-9, dx = x - g.ox, dy = y - g.oy;
      return { c: (dx * g.vy - g.vx * dy) / det, r: (g.ux * dy - g.uy * dx) / det };
    },
    toTile(x, y) { const f = PP.grid.frac(x, y); return { c: Math.round(f.c), r: Math.round(f.r) }; },
    dist: (a, b) => Math.max(Math.abs(a.c - b.c), Math.abs(a.r - b.r)),
    corners(c, r) {
      const g = S().grid, p = PP.grid.center(c, r);
      const sx = (g.ux + g.vx) / 2, sy = (g.uy + g.vy) / 2, dx = (g.ux - g.vx) / 2, dy = (g.uy - g.vy) / 2;
      return [{ x: p.x - sx, y: p.y - sy }, { x: p.x + dx, y: p.y + dy }, { x: p.x + sx, y: p.y + sy }, { x: p.x - dx, y: p.y - dy }];
    },
    // tile width w (horizontal neighbour distance), height/width ratio, rotation
    params() {
      const g = S().grid, dx = g.ux - g.vx, dy = g.uy - g.vy;
      const w = Math.hypot(dx, dy) || 1, h = Math.hypot(g.ux + g.vx, g.uy + g.vy);
      return { w, ratio: h / w, theta: Math.atan2(dy, dx) };
    },
    // rebuild basis; keeps tile (ac,ar) at its current image position
    setParams(w, ratio, theta, ac, ar) {
      const g = S().grid, keep = PP.grid.center(ac || 0, ar || 0);
      const h = w * ratio, ex = Math.cos(theta), ey = Math.sin(theta), nx = -ey, ny = ex;
      g.ux = ex * w / 2 + nx * h / 2; g.uy = ey * w / 2 + ny * h / 2;
      g.vx = -ex * w / 2 + nx * h / 2; g.vy = -ey * w / 2 + ny * h / 2;
      g.ox = keep.x - (ac || 0) * g.ux - (ar || 0) * g.vx; g.oy = keep.y - (ac || 0) * g.uy - (ar || 0) * g.vy;
    },
  };

  // ---------------------------------------------------------------- board / view
  let drawerEl = null;
  let cv, ctx, stage, dpr = 1, cw = 0, ch = 0, img = null, imgUrl = null, needFit = true;
  let hiRes = null; // upscaled + sharpened copy of the screenshot, used when zoomed in
  let view = { x: 0, y: 0, s: 0.3 }, fitView = null;
  let rafId = 0;
  let bgFn = null; // v5: background provider (world layer), drawn in image coordinates
  const worldSize = () => (S().board === 'image' && img ? { w: img.naturalWidth, h: img.naturalHeight } : BLANK);
  const toScreen = (x, y) => ({ x: x * view.s + view.x, y: y * view.s + view.y });
  const toImage = (sx, sy) => ({ x: (sx - view.x) / view.s, y: (sy - view.y) / view.s });
  const clampS = s => clamp(s, 0.01, 30);

  function tileScreenSize() {
    const g = S().grid;
    return { w: Math.max(Math.abs(g.ux + g.vx), Math.abs(g.ux - g.vx)) * view.s, h: Math.max(Math.abs(g.uy + g.vy), Math.abs(g.uy - g.vy)) * view.s };
  }
  function markerRadius() { const t = tileScreenSize(); return clamp(Math.min(t.w * 0.3, t.h * 0.5), 14, 24); }

  PP.board = {
    tileToScreen(c, r) { const p = PP.grid.center(c, r); return toScreen(p.x, p.y); },
    screenToTile(sx, sy) { const p = toImage(sx, sy); return PP.grid.toTile(p.x, p.y); },
    toScreen, toImage, tileScreenSize, markerRadius,
    redraw() { if (!rafId) rafId = requestAnimationFrame(() => { rafId = 0; draw(); }); },
    fit,
    get view() { return Object.assign({}, view); },
    get image() { return img; }, // current screenshot <img> (null on blank boards) – used by vision/ai
    size: () => ({ w: cw, h: ch }),
    worldSize,
    // v5: fn(ctx, B) draws the board background in image coordinates; return false → default screenshot.
    // B.drawImage() draws the screenshot (sharpened copy when zoomed in) with the current ctx state (e.g. globalAlpha).
    setBackground(fn) { bgFn = typeof fn === 'function' ? fn : null; PP.board.redraw(); },
    // v5: set the view directly ({x, y, s}: screen = image * s + (x, y))
    setView(v) {
      if (!v) return;
      view = { x: isFinite(v.x) ? +v.x : view.x, y: isFinite(v.y) ? +v.y : view.y, s: isFinite(v.s) ? clampS(+v.s) : view.s };
      needFit = false; PP.board.redraw();
    },
    // center tile (c,r) in the visible map area (not covered by the drawer / floating card), optional scale s
    centerOn(c, r, s) {
      const p = PP.grid.center(c, r), sc = isFinite(s) ? clampS(+s) : view.s, vr = visibleRect();
      view = { s: sc, x: vr.x + vr.w / 2 - p.x * sc, y: vr.y + vr.h / 2 - p.y * sc };
      needFit = false; PP.board.redraw();
    },
    // part of the stage (stage/canvas coordinates) that is not covered by the overlay drawer or a floating card
    visibleRect: () => visibleRect(),
    // area to zoom into: like visibleRect, but an expanded bottom sheet counts as collapsed to its peek height
    fitRect: () => visibleRect(false, true),
    // v6: set to false by a tool (UNITS) that draws the unit coins itself (core then draws no unit markers)
    drawUnits: true,
  };
  function visibleRect(noAct, asPeek) {
    let x0 = 0, x1 = cw, y0 = 0, y1 = ch;
    if (!stage) return { x: 0, y: 0, w: cw, h: ch };
    const sr = stage.getBoundingClientRect();
    let dr = drawerEl && !drawerEl.hidden && !drawerEl.classList.contains('collapsed') ? drawerEl.getBoundingClientRect() : null;
    // asPeek: an expanded bottom sheet ("Less") counts as its small peek height – auto-zoom must not shrink the map
    // into the few pixels above the expanded panel (it stays tiny after the panel goes back down)
    if (asPeek && dr && isSheet() && drawerEl.classList.contains('full')) {
      const ph = parseFloat(drawerEl.style.getPropertyValue('--ph')) || 96;
      dr = { left: dr.left, right: dr.right, width: dr.width, bottom: dr.bottom, top: Math.max(dr.top, dr.bottom - ph) };
    }
    if (dr && dr.width > 0 && dr.left < sr.right - 1 && dr.right > sr.left + 1 && dr.top < sr.bottom - 1) {
      // overlay drawer: use the biggest free part – left of it, above it (bottom sheet) or below it
      const left = Math.max(0, dr.left - sr.left), above = Math.max(0, dr.top - sr.top), below = Math.max(0, sr.bottom - dr.bottom);
      const best = Math.max(left * ch, above * cw, below * cw);
      if (best === above * cw) y1 = Math.max(60, above);
      else if (best === left * ch) x1 = Math.max(40, left);
      else y0 = ch - below;
    }
    const fl = $('#float');
    if (fl && !fl.hidden) { const fr = fl.getBoundingClientRect(); if (fr.height) y1 = Math.max(60, Math.min(y1, fr.top - sr.top)); }
    // the mode's action bar on the map (Market: "✓ Built") sits at the bottom of the free part – keep the map above it
    const ma = noAct ? null : $('#mapAct');
    if (ma && !ma.hidden) { const mr = ma.getBoundingClientRect(); if (mr.height) y1 = Math.max(60, Math.min(y1, mr.top - sr.top - 4)); }
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }

  function resize() {
    const r = stage.getBoundingClientRect();
    if (!r.width || !r.height) return;
    const ow = cw, oh = ch;
    cw = r.width; ch = r.height; dpr = window.devicePixelRatio || 1;
    cv.width = Math.round(cw * dpr); cv.height = Math.round(ch * dpr);
    if (needFit && boardReady()) fit();
    // v52 (A2: phone screenshot only a small strip): the image was fitted while the viewport was briefly small (photo
    // picker / keyboard / address bar) and stayed that small. Still the fitted view and now ≥ 30 % more room → fit again
    else if (boardReady() && fitView && view.s === fitView.s && view.x === fitView.x && view.y === fitView.y && (() => {
      const { w, h } = worldSize(), s2 = Math.min(Math.max(50, cw - 12) / w, Math.max(50, ch - 12) / h); return s2 > view.s * 1.3; })()) fit();
    // keep the map anchored to the top: the panel below changes height on many taps and must not move the map
    else { if (ow && oh) view.x += (cw - ow) / 2; draw(); }
  }
  const boardReady = () => S().board === 'blank' || (S().board === 'image' && !!img);
  function fit() {
    if (!cw || !boardReady()) { needFit = true; return; }
    const { w, h } = worldSize(), pad = 6;
    const aw = Math.max(50, cw - 2 * pad), ah = Math.max(50, ch - 2 * pad);
    const s = Math.min(aw / w, ah / h);
    view = { s, x: (cw - w * s) / 2, y: pad + (ah - h * s) / 2 };
    fitView = { s: view.s, x: view.x, y: view.y, w: cw, h: ch }; // v50: the view as fitted (wake re-fits it after a size change)
    needFit = false; draw();
  }

  // pixel access to the original screenshot (offscreen canvas, cached per image)
  let pix = null;
  function imagePixels() {
    if (!img) return null;
    if (pix && pix.src === img) return pix;
    try {
      const w = img.naturalWidth, h = img.naturalHeight, c = document.createElement('canvas');
      c.width = w; c.height = h;
      const x = c.getContext('2d', { willReadFrequently: true });
      x.drawImage(img, 0, 0);
      pix = { src: img, w, h, data: x.getImageData(0, 0, w, h).data };
    } catch (e) { console.warn('imagePixels failed', e); pix = null; }
    return pix;
  }
  // v29: RGBA pixels of the whole screenshot { src, w, h, data } (cached) – for the tile model
  PP.board.pixels = () => (S().board === 'image' && img ? imagePixels() : null);
  // ~60 RGB samples from the upper 2/3 of the tile diamond (lower third is often covered by the tile's side/units)
  PP.board.sampleTile = function (c, r) {
    if (S().board !== 'image' || !img) return null;
    const P = imagePixels(); if (!P) return null;
    const g = S().grid, ctr = PP.grid.center(c, r), hh = Math.abs(g.uy + g.vy), N = 9, out = [];
    for (let i = 0; i < N; i++) {
      for (let j = 0; j < N; j++) {
        const p = ((i + 0.5) / N - 0.5) * 0.9, q = ((j + 0.5) / N - 0.5) * 0.9;
        const dy = p * g.uy + q * g.vy;
        if (dy > hh / 6) continue;
        const x = Math.floor(ctr.x + p * g.ux + q * g.vx), y = Math.floor(ctr.y + dy);
        if (x < 0 || y < 0 || x >= P.w || y >= P.h) continue;
        const k = (y * P.w + x) * 4;
        out.push([P.data[k], P.data[k + 1], P.data[k + 2]]);
      }
    }
    return { pixels: out };
  };

  // ---------------------------------------------------------------- draw helpers (screen space)
  function rr(c, x, y, w, h, rad) {
    c.beginPath();
    if (c.roundRect) c.roundRect(x, y, w, h, rad); else c.rect(x, y, w, h);
  }
  PP.draw = {
    arrow(c, p, q, color, pad, width) {
      pad = pad || 0; width = width || 8;
      let dx = q.x - p.x, dy = q.y - p.y;
      const L = Math.hypot(dx, dy);
      if (L < 2 * pad + 6) return;
      dx /= L; dy /= L;
      const nx = -dy, ny = dx;
      const sx = p.x + dx * pad, sy = p.y + dy * pad, ex = q.x - dx * pad, ey = q.y - dy * pad;
      const len = L - 2 * pad, hl = Math.min(width * 2.1, len * 0.55), hw = width * 1.25, w2 = width / 2;
      const bx = ex - dx * hl, by = ey - dy * hl;
      c.save();
      c.fillStyle = color;
      c.beginPath();
      c.moveTo(sx + nx * w2, sy + ny * w2);
      c.lineTo(bx + nx * w2, by + ny * w2);
      c.lineTo(bx + nx * hw, by + ny * hw);
      c.lineTo(ex, ey);
      c.lineTo(bx - nx * hw, by - ny * hw);
      c.lineTo(bx - nx * w2, by - ny * w2);
      c.lineTo(sx - nx * w2, sy - ny * w2);
      c.closePath(); c.fill();
      c.restore();
    },
    pill(c, x, y, text, bg, size) {
      text = String(text); size = size || 12;
      c.save();
      c.font = `bold ${size}px system-ui,${EMOJI_FONT}`; c.textAlign = 'center'; c.textBaseline = 'middle';
      const w = c.measureText(text).width + 12, h = size + 6;
      c.fillStyle = bg || 'rgba(0,0,0,.78)';
      rr(c, x - w / 2, y - h / 2, w, h, h / 2); c.fill();
      c.fillStyle = '#fff'; c.fillText(text, x, y + 1);
      c.restore();
      return w;
    },
    badge(c, x, y, text, bg) {
      text = String(text);
      c.save();
      c.font = `bold 12px system-ui,${EMOJI_FONT}`; c.textAlign = 'center'; c.textBaseline = 'middle';
      const tw = c.measureText(text).width, w = Math.max(22, tw + 10), h = 22;
      c.fillStyle = bg || '#ef476f';
      rr(c, x - w / 2, y - h / 2, w, h, h / 2); c.fill();
      c.lineWidth = 2; c.strokeStyle = '#fff'; c.stroke();
      c.fillStyle = '#fff'; c.fillText(text, x, y + 1);
      c.restore();
      return w;
    },
    diamond(c, tc, tr, fill, stroke) {
      const pts = PP.grid.corners(tc, tr).map(p => toScreen(p.x, p.y));
      c.save();
      c.beginPath(); pts.forEach((p, i) => (i ? c.lineTo(p.x, p.y) : c.moveTo(p.x, p.y))); c.closePath();
      if (fill) { c.fillStyle = fill; c.fill(); }
      if (stroke) { c.lineWidth = 2.5; c.lineJoin = 'round'; c.strokeStyle = stroke; c.stroke(); }
      c.restore();
    },
    tileIcon(c, tc, tr, icon, label) {
      const p = PP.board.tileToScreen(tc, tr), t = tileScreenSize();
      const size = clamp(t.h * 0.6, 12, 28);
      c.save();
      c.font = `${Math.round(size)}px ${EMOJI_FONT}`; c.textAlign = 'center'; c.textBaseline = 'middle';
      c.fillText(icon, p.x, p.y + 1);
      c.restore();
      if (label != null && label !== '') PP.draw.pill(c, p.x, p.y + size * 0.55 + 7, label, 'rgba(0,0,0,.72)', 10);
    },
    markerRadius: () => markerRadius(),
  };
  const D = PP.draw;

  // ---------------------------------------------------------------- main draw
  function draw() {
    if (!cv || !cw) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    // the space around the map: dark blue; a look can make it transparent (then #stage's CSS background shows)
    if (PP.boardBg === 'transparent') ctx.clearRect(0, 0, cw, ch);
    else { ctx.fillStyle = PP.boardBg || '#0d1122'; ctx.fillRect(0, 0, cw, ch); }
    updateHint();
    const st = S();
    if (!st.board) return;
    const ws = worldSize();
    ctx.save(); ctx.translate(view.x, view.y); ctx.scale(view.s, view.s);
    let bgDone = false;
    if (bgFn) { try { bgDone = bgFn(ctx, BG_API) === true; } catch (e) { bgDone = false; reportError(e, 'background'); } }
    if (bgDone) { /* world layer drawn */ }
    else if (st.board === 'image' && img) drawShot();
    else if (st.board === 'blank') { ctx.fillStyle = '#2e6b4c'; ctx.fillRect(0, 0, ws.w, ws.h); }
    ctx.restore();
    const m = curMode(), calib = PP.modes.current === 'calibrate';
    if (st.ui.showGrid || calib || st.board === 'blank') drawGrid(calib);
    if (calib) { hook(m, 'drawOver', ctx, D); return; } // calibrating: screenshot + grid (+ the pinned corner / tap marks)
    hook(m, 'drawUnder', ctx, D);
    if (PP.board.drawUnits !== false) drawUnits(m); // fallback markers (UNITS turns this off and draws coins)
    // v6: persistent layers of all tools (coins, marks, planned icons …), active or not
    for (const id of layerOrder()) {
      const mm = registry[id];
      if (mm && typeof mm.drawAlways === 'function') {
        try { mm.drawAlways(ctx, D, id === PP.modes.current); } catch (e) { reportError(e, id + '.drawAlways'); }
      }
    }
    hook(m, 'drawOver', ctx, D);
  }

  function drawShot() {
    if (!img) return;
    ctx.imageSmoothingQuality = 'high';
    // zoomed in beyond 1 image px per device px → draw the sharpened high-res copy
    if (view.s * dpr > 1.15) wantHiRes();
    if (hiRes && hiRes.src === img && view.s * dpr > 1.15) ctx.drawImage(hiRes.canvas, 0, 0, img.naturalWidth, img.naturalHeight);
    else ctx.drawImage(img, 0, 0);
  }
  const BG_API = { drawImage: drawShot, get view() { return view; }, get dpr() { return dpr; }, get image() { return img; } };

  function drawGrid(strong) {
    const ws = worldSize();
    const tl = toScreen(0, 0), br = toScreen(ws.w, ws.h);
    const x0 = Math.max(0, tl.x), y0 = Math.max(0, tl.y), x1 = Math.min(cw, br.x), y1 = Math.min(ch, br.y);
    if (x1 <= x0 || y1 <= y0) return;
    const ts = tileScreenSize();
    if (ts.w < 6) return;
    const fr = [[x0, y0], [x1, y0], [x0, y1], [x1, y1]].map(([sx, sy]) => { const p = toImage(sx, sy); return PP.grid.frac(p.x, p.y); });
    const cmin = Math.floor(Math.min(...fr.map(f => f.c))) - 1, cmax = Math.ceil(Math.max(...fr.map(f => f.c))) + 1;
    const rmin = Math.floor(Math.min(...fr.map(f => f.r))) - 1, rmax = Math.ceil(Math.max(...fr.map(f => f.r))) + 1;
    if ((cmax - cmin) + (rmax - rmin) > 600) return;
    const P = (c, r) => { const p = PP.grid.center(c, r); return toScreen(p.x, p.y); };
    ctx.save();
    ctx.beginPath(); ctx.rect(x0, y0, x1 - x0, y1 - y0); ctx.clip();
    ctx.beginPath();
    for (let c = cmin; c <= cmax; c++) { const a = P(c + 0.5, rmin - 0.5), b = P(c + 0.5, rmax + 0.5); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); }
    for (let r = rmin; r <= rmax; r++) { const a = P(cmin - 0.5, r + 0.5), b = P(cmax + 0.5, r + 0.5); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); }
    if (strong) { ctx.strokeStyle = 'rgba(0,0,0,.45)'; ctx.lineWidth = 3.5; ctx.stroke(); ctx.strokeStyle = 'rgba(76,201,240,.95)'; ctx.lineWidth = 1.5; }
    else { ctx.strokeStyle = S().board === 'blank' ? 'rgba(255,255,255,.18)' : 'rgba(255,255,255,.3)'; ctx.lineWidth = 1; }
    ctx.stroke();
    ctx.restore();
  }

  // drawAlways order: market (bottom) → cost → units → draw (top) → anything else
  const LAYER_ORDER = ['market', 'cost', 'units', 'draw'];
  const layerOrder = () => LAYER_ORDER.concat(Object.keys(registry).filter(k => !LAYER_ORDER.includes(k)));
  const arrowWidth = () => clamp(tileScreenSize().h * 0.3, 5, 16);
  const arrowPad = () => Math.min(tileScreenSize().h * 0.18, 10);
  const visible = (p, m) => p.x > -m && p.y > -m && p.x < cw + m && p.y < ch + m;
  function deco(m, obj, kind) {
    const d = m.decorate ? hook(m, 'decorate', obj, kind) : null;
    return d || {};
  }

  // badge whose left edge sits near x (so long texts don't cover the marker)
  function sideBadge(x, y, text, bg) {
    ctx.save(); ctx.font = `bold 12px system-ui,${EMOJI_FONT}`;
    const w = Math.max(22, ctx.measureText(String(text)).width + 10);
    ctx.restore();
    D.badge(ctx, x + Math.max(0, w / 2 - 11), y, text, bg);
  }

  const tribeCol = o => (Array.isArray(o.color) && o.color.length >= 3 && o.color.slice(0, 3).every(v => isFinite(v)) ? `rgb(${o.color[0] | 0},${o.color[1] | 0},${o.color[2] | 0})` : null);
  function drawUnits(m) {
    const R0 = markerRadius();
    for (const u of S().units) {
      const p = PP.board.tileToScreen(u.c, u.r);
      if (!visible(p, 60)) continue;
      const dd = deco(m, u, 'unit'), R = R0;
      if (dd.hidden) continue;
      ctx.save();
      if (dd.dim) ctx.globalAlpha = 0.35;
      if (dd.ring) { ctx.beginPath(); ctx.arc(p.x, p.y, R + 4, 0, Math.PI * 2); ctx.lineWidth = 4; ctx.strokeStyle = dd.ring; ctx.stroke(); }
      ctx.beginPath(); ctx.arc(p.x, p.y, R, 0, Math.PI * 2);
      ctx.fillStyle = u.side === 'enemy' ? COLOR.enemy : COLOR.me; ctx.fill();
      ctx.lineWidth = 2; ctx.strokeStyle = 'rgba(255,255,255,.85)'; ctx.stroke();
      if (tribeCol(u)) { ctx.beginPath(); ctx.arc(p.x, p.y, R - 2.5, 0, Math.PI * 2); ctx.lineWidth = 3; ctx.strokeStyle = tribeCol(u); ctx.stroke(); } // v5: tribe colour ring
      ctx.font = `${Math.round(R * 1.0)}px ${EMOJI_FONT}`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillStyle = '#fff';
      ctx.fillText(unitDef(u).icon || '?', p.x, p.y + 1);
      const txt = dd.label != null ? dd.label : (u.hp + (u.vet ? ' ★' : ''));
      D.pill(ctx, p.x, p.y + R + 9, txt, dd.labelBg || 'rgba(0,0,0,.78)', R0 >= 18 ? 12 : 11);
      const b = effBonus(u);
      if (b > 1) D.pill(ctx, p.x - R, p.y - R + 2, b >= 4 ? '🧱' : '🛡', 'rgba(0,0,0,.78)', 10);
      if (dd.badge != null && dd.badge !== '') sideBadge(p.x + R * 0.8, p.y - R * 0.8, dd.badge, dd.badgeBg || '#ef476f');
      ctx.restore();
    }
  }

  // ---------------------------------------------------------------- modes
  const registry = {};
  let reported = 0;
  function reportError(e, where) {
    console.error(where, e);
    if (Date.now() - reported > 4000) { reported = Date.now(); toast('⚠️ Error in ' + where + ': ' + (e && e.message || e)); }
  }
  function hook(m, name, ...args) {
    if (!m || typeof m[name] !== 'function') return undefined;
    try { return m[name](...args); } catch (e) { reportError(e, (PP.modes.current || '?') + '.' + name); return undefined; }
  }
  const curMode = () => registry[PP.modes.current] || {};
  // v6 tools on the left rail (order = rail order)
  // tool icons: simple line drawings in one stroke style (colour = currentColor), drawn for this app
  const ICO = d => `<svg class="ti" viewBox="0 0 24 24" aria-hidden="true">${d}</svg>`;
  const TOOLS = [
    { id: 'units', icon: ICO('<path d="M14.5 17.5 3 6V3h3l11.5 11.5"/><path d="M13 19l6-6M16 16l4 4M19 21l2-2"/><path d="M14.5 6.5 18 3h3v3l-3.5 3.5"/><path d="M5 14l4 4M7 17l-3 3M3 19l2 2"/>'), label: 'Units' },
    { id: 'cost', icon: ICO('<path d="M12 3.5l2.5 5.2 5.7.7-4.2 3.9 1.1 5.6L12 16.1l-5.1 2.8 1.1-5.6-4.2-3.9 5.7-.7Z"/>'), label: 'Costs' },
    { id: 'draw', icon: ICO('<path d="M4 20l1-4L16.5 4.5a2.1 2.1 0 0 1 3 3L8 19Z"/><path d="M14.5 6.5l3 3"/>'), label: 'Draw' },
    { id: 'market', icon: ICO('<path d="M3.5 9.5 5 4h14l1.5 5.5"/><path d="M3.5 9.5c0 1.4 1.1 2.5 2.6 2.5s2.6-1.1 2.6-2.5c0 1.4 1.1 2.5 2.6 2.5h1.4c1.5 0 2.6-1.1 2.6-2.5 0 1.4 1.1 2.5 2.6 2.5s2.6-1.1 2.6-2.5"/><path d="M5 12v8h14v-8"/><path d="M10 20v-4.5h4V20"/>'), label: 'Market' },
    { id: 'notes', icon: ICO('<rect x="5" y="3" width="14" height="18" rx="2"/><path d="M9 8h6M9 12h6M9 16h3.5"/>'), label: 'Notes' },
  ];
  // v29: the label tool (training data for the tile detection) only with ?label in the URL
  try { if (new URLSearchParams(location.search).has('label')) TOOLS.push({ id: 'label', icon: ICO('<path d="M3 12V4h8l10 10-8 8Z"/><circle cx="7.5" cy="8.5" r="1.4"/>'), label: 'Label' }); } catch (e) { /* no URL */ }
  const TOOL_IDS = TOOLS.map(t => t.id);
  const MODE_LABELS = { units: 'Units', cost: 'Costs', draw: 'Draw', market: 'Market', notes: 'Notes', label: 'Label', calibrate: 'Grid', align: 'Update screenshot', crop: 'Crop screenshot' };
  const toolInfo = id => TOOLS.find(t => t.id === id) || { id, icon: (registry[id] || {}).icon || '🧰', label: (registry[id] || {}).label || MODE_LABELS[id] || id };
  const firstTool = () => TOOL_IDS.find(id => registry[id]) || 'idle';
  // v49: which tool opens first (app start and after a new screenshot) – '' = the one used last. A device setting,
  // not part of a game (it stays when you switch games).
  const START_KEY = 'polyplan.start';
  const startPref = () => { try { const v = localStorage.getItem(START_KEY) || ''; return v && registry[v] && TOOL_IDS.includes(v) ? v : ''; } catch (e) { return ''; } };
  function openStartPref() {
    const cur = startPref();
    const opt = (id, label) => `<button data-sp="${id}" class="${cur === id ? 'on' : ''}">${label}${cur === id ? '<span>✓</span>' : ''}</button>`;
    PP.ui.openSheet(`<div class="sheethead"><button class="back" data-sp="close" aria-label="Back">‹</button><b>Open first</b></div>
      <p class="note" style="margin-top:0">Which tool opens when you start the app or load a new screenshot.</p>
      <div class="menu">${opt('', 'The one I used last')}${TOOLS.filter(t => registry[t.id] && t.id !== 'label').map(t => opt(t.id, t.label)).join('')}</div>`,
    (ev, b) => {
      if (!b) return;
      const v = b.dataset.sp; if (v === 'close') { openMenu('settings'); return; }
      try { if (v) localStorage.setItem(START_KEY, v); else localStorage.removeItem(START_KEY); } catch (e) { /* private mode */ }
      openMenu('settings');
    });
  }
  // deep link from the landing pages: /?tool=units|cost|market|draw|notes opens that tool (once)
  let linkTool = (() => { try { return new URLSearchParams(location.search).get('tool'); } catch (e) { return null; } })();
  // v49: take ?tool= out of the address right away – a browser that restores the tab (or a bookmark of it) would
  // otherwise open that tool every time, and "Open first" seemed not to work
  if (linkTool) { try { const u = new URL(location.href); u.searchParams.delete('tool'); history.replaceState(history.state, '', u.pathname + (u.search || '') + u.hash); } catch (e) { /* old browser */ } }
  const takeLinkTool = () => { const t = linkTool && registry[linkTool] && TOOL_IDS.includes(linkTool) ? linkTool : null; linkTool = null; return t; };

  PP.modes = {
    takeLinkTool: () => takeLinkTool(),
    current: null,
    register(name, mode) { registry[name] = mode || {}; if (domReady) updateRail(); },
    get: name => registry[name] || null,
    has: name => !!registry[name],
    tools: () => TOOLS.map(t => Object.assign({ available: !!registry[t.id] }, t)),
    set(name) {
      if (!registry[name]) { toast(`“${MODE_LABELS[name] || name}” is not available yet`); return false; }
      if (name === PP.modes.current) { refresh(); return true; }
      const old = curMode();
      hook(old, 'onExit');
      PP.modes.current = name;
      if (TOOL_IDS.includes(name)) S().ui.mode = name;
      hook(registry[name], 'onEnter');
      panelScrollReset = true; panelFresh = true;
      save(); refresh();
      return true;
    },
  };
  // empty mode when no tool is loaded (nothing happens on taps)
  registry.idle = { label: '' };

  // ---------------------------------------------------------------- drawer (right side panel)
  PP.drawer = {
    open() { if (!S().ui.drawerOpen) { S().ui.drawerOpen = true; save(); } refresh(); },
    close() {
      // v54 (user): tools without a folded size (units, cost, notes) drop to the medium size instead
      if (isSheet() && !sizeOk(0)) { toMedium(); return; }
      if (S().ui.drawerOpen) { S().ui.drawerOpen = false; save(); } refresh(); },
    toggle() { return S().ui.drawerOpen ? PP.drawer.close() : PP.drawer.open(); },
    // phone: get out of the way after the user picked something to place on the map
    yieldMap() {
      if (!PP.drawer.isOverlay()) return;
      // bottom sheet: only get out of the way when it covers most of the map
      if (isSheet() && drawerEl && stage && drawerEl.getBoundingClientRect().height < stage.getBoundingClientRect().height * 0.55) return;
      PP.drawer.close();
    },
    isOpen: () => !!(drawerEl && !drawerEl.hidden && S().ui.drawerOpen),
    // true when the drawer floats over the map (phone); false when docked beside it (≥ 900 px)
    isOverlay: () => !window.matchMedia('(min-width: 900px)').matches,
    isSheet: () => isSheet(),
    // v8: bottom sheet in its compact peek state (only the tool's [data-peek] part visible)
    isPeek: () => !!(drawerEl && drawerEl.classList.contains('peek')),
    setFull: full => setSheetFull(full),
    fit: () => { fitSheet(); placeHint(); },
    get el() { return $('#panel'); },
  };
  // ---------------------------------------------------------------- UI helpers
  let toastTimer = 0;
  function toast(msg, ms) {
    const t = $('#toast'); if (!t) { console.log(msg); return; }
    t.textContent = msg; t.classList.add('show');
    // v8: phone bottom sheet open → show the toast above it (and above its tab / expand button)
    const dr = drawerEl && isSheet() && !drawerEl.hidden && !drawerEl.classList.contains('collapsed') ? drawerEl.getBoundingClientRect() : null;
    t.style.bottom = dr && dr.height ? Math.round(window.innerHeight - dr.top + 86) + 'px' : '';
    clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), ms || 2000);
  }
  let sheetClick = null, sheetInput = null, sheetClose = null;
  PP.ui = {
    toast,
    esc: s => String(s == null ? '' : s).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch])),
    confirm: msg => window.confirm(msg),
    // onClick(ev, btn): ev is the click event (ev.btn / ev.dataset = clicked button / its dataset)
    // onInput(ev): input/change events inside the sheet. Re-opening while open keeps scroll position.
    openSheet(html, onClick, onInput, onClose) {
      const sh = $('#sheet'), body = $('#sheetBody'), wasOpen = !sh.hidden, top = body.scrollTop;
      body.innerHTML = html;
      sheetClick = onClick || null; sheetInput = onInput || null; sheetClose = onClose || null;
      sh.hidden = false;
      body.scrollTop = wasOpen ? top : 0;
    },
    closeSheet() {
      const sh = $('#sheet'); if (sh.hidden) return;
      sh.hidden = true; $('#sheetBody').innerHTML = '';
      const cb = sheetClose; sheetClick = sheetInput = sheetClose = null;
      if (cb) try { cb(); } catch (e) { reportError(e, 'sheet'); }
    },
    isSheetOpen: () => !$('#sheet').hidden,
  };
  const esc = PP.ui.esc;

  // ---------------------------------------------------------------- refresh / commit
  let domReady = false, panelScrollReset = false;
  const hintSeen = { t: null, gone: false, tm: 0 };
  function updateHint() {
    const el = $('#hint'); if (!el) return;
    let h = curMode().hint;
    if (typeof h === 'function') { try { h = h(); } catch (e) { h = ''; } }
    if (el.textContent !== (h || '')) el.textContent = h || '';
    // v54 (user): every hint on the site goes away after 4 s (or the first tap on the map); a new text shows again
    const fade = 4000;
    if (!fade || !h) { hintSeen.t = null; clearTimeout(hintSeen.tm); }
    else if (hintSeen.t !== h) { hintSeen.t = h; hintSeen.gone = false; clearTimeout(hintSeen.tm); hintSeen.tm = setTimeout(() => { hintSeen.gone = true; updateHint(); }, fade); }
    el.hidden = !h || !S().board || (!!fade && hintSeen.gone);
    // v30: a mode may show an action bar on the map (always at the same spot, usable with the panel collapsed)
    const ma = $('#mapAct');
    if (ma) {
      let a = curMode().mapAct;
      if (typeof a === 'function') { try { a = a(); } catch (e) { a = ''; reportError(e, 'mapAct'); } }
      if (ma._h !== (a || '')) { ma._h = a || ''; ma.innerHTML = ma._h; }
      ma.hidden = !a || !S().board;
    }
    placeHint();
  }
  function updateRail() {
    const rail = $('#railTools'); if (!rail) return;
    if (!rail.childElementCount) {
      rail.innerHTML = TOOLS.map(t => `<button data-tool="${t.id}" aria-label="${esc(t.label)}"><span>${t.icon}</span><small>${esc(t.label)}</small></button>`).join('');
    }
    const has = !!S().board, open = !!S().ui.drawerOpen;
    rail.querySelectorAll('[data-tool]').forEach(b => {
      const id = b.dataset.tool, on = id === PP.modes.current;
      b.classList.toggle('on', on);
      b.classList.toggle('open', on && open);
      b.classList.toggle('missing', !registry[id]);
      b.disabled = !has;
    });
    // v53 (user, phone): the tool bar can be folded to a thin strip that only names the open tool
    const sh = $('#railShow');
    if (sh) { const t = toolInfo(PP.modes.current || 'units');
      sh.innerHTML = '<svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m6 15 6-6 6 6"/></svg><b>' + esc(t.label) + '</b>'; }
  }
  // v53: folded tool bar (phone only, kept on this device)
  function setRailMin(on) {
    document.body.classList.toggle('railmin', !!on);
    const sh = $('#railShow'); if (sh) sh.hidden = !on;
    try { localStorage.setItem('pp.railMin', on ? '1' : ''); } catch (e) { /* private mode */ }
    window.dispatchEvent(new Event('resize'));
  }
  function railClick(id) {
    if (!S().board) return;
    if (!registry[id]) { toast(`“${toolInfo(id).label}” is not available yet (js/${id}.js missing)`, 2500); return; }
    if (id === PP.modes.current) { PP.drawer.toggle(); return; }
    S().ui.drawerOpen = true;
    PP.modes.set(id);
  }
  // fresh panel element per mode so old el.onclick / listeners of the previous tool are gone
  let panelFresh = true;
  function panelEl(host) {
    let el = host.querySelector('.pbody');
    if (!el || panelFresh) {
      const n = document.createElement('div'); n.className = 'pbody';
      if (host.id === 'drawerBody') n.id = 'panel';
      if (el) el.replaceWith(n); else host.appendChild(n);
      el = n; panelFresh = false;
    }
    return el;
  }
  function renderPanel() {
    const dr = drawerEl, fl = $('#float'), m = curMode(), st = S();
    const floatMode = m.panelPlace === 'float'; // calibrate: small card at the bottom of the map
    // floating card
    if (floatMode && st.board && m.renderPanel) {
      fl.hidden = false; dr.hidden = true;
      const el = panelEl(fl);
      try { m.renderPanel(el); } catch (e) { el.innerHTML = '<p class="note">Error while rendering.</p>'; reportError(e, PP.modes.current + '.renderPanel'); }
      return;
    }
    fl.hidden = true; if (fl.querySelector('.pbody')) fl.querySelector('.pbody').remove();
    if (!st.board || !m.renderPanel) { dr.hidden = true; return; }
    dr.hidden = false;
    if (isSheet()) {
      // v54 (user): each tool has its own sheet sizes (mode.sheetSizes) – leave a size the tool doesn't have
      if (!st.ui.drawerOpen && !sizeOk(0)) { st.ui.drawerOpen = true; st.ui.sheetFull = false; st.ui.sheetFree = false; st.ui.drawerH = 0; }
      if (st.ui.drawerOpen && !sizeOk(2) && st.ui.sheetFull && (!st.ui.sheetFree || st.ui.drawerH >= sheetMaxH() - 8)) { st.ui.sheetFull = false; st.ui.sheetFree = false; st.ui.drawerH = 0; }
    }
    const open = !!st.ui.drawerOpen, info = toolInfo(PP.modes.current);
    dr.classList.toggle('collapsed', !open);
    $('#drawerTitle').innerHTML = `<span>${info.icon}</span> ${esc(info.label)}`;
    const sheet = isSheet();
    // v53 (user, phone): open → one size button (3 bars = small / medium / large, tap cycles); folded → a thin strip
    $('#drawerTab').innerHTML = sheet ? sizeBars(open ? sizeLevel() : 0)
      : open ? '<i>›</i>' : `<span>${info.icon}</span><i>‹</i>`;
    $('#drawerClose').textContent = sheet ? '⌄' : '›';
    $('#drawerTab').setAttribute('aria-label', sheet ? (open ? 'Panel size – tap: ' + (nextSize(sizeLevel()) < sizeLevel() ? 'smaller' : 'larger') : 'Open ' + info.label) : open ? 'Collapse panel' : 'Open ' + info.label);
    if (st.ui.drawerW) dr.style.setProperty('--dw', st.ui.drawerW + 'px'); else dr.style.removeProperty('--dw');
    if (st.ui.drawerH) dr.style.setProperty('--dh', st.ui.drawerH + 'px'); else dr.style.removeProperty('--dh');
    if (!open) { fitSheet(); syncTab(); return; }
    const body = $('#drawerBody'), el = panelEl(body), top = body.scrollTop;
    // v54 (user): an open dropdown in the panel (e.g. "Show only" while the Border Growth check runs) must not be
    // closed by a background redraw – the panel waits until it is closed or a choice is made
    if (selHold && selHold.isConnected && body.contains(selHold)) { selPending = true; fitSheet(); syncTab(); return; }
    selHold = null;
    try { m.renderPanel(el); } catch (e) { el.innerHTML = '<p class="note">Error while rendering.</p>'; reportError(e, PP.modes.current + '.renderPanel'); }
    body.scrollTop = panelScrollReset ? 0 : top;
    panelScrollReset = false;
    fitSheet();
    syncTab();
  }
  let selHold = null, selPending = false;
  function bindSelHold(body) {
    const let_go = () => { if (!selHold) return; selHold = null; if (selPending) { selPending = false; refresh(); } };
    body.addEventListener('pointerdown', e => { const t = e.target.closest && e.target.closest('select'); if (t) selHold = t; }, true);
    body.addEventListener('focusin', e => { if (e.target.tagName === 'SELECT') selHold = e.target; });
    // the choice itself: let go first (capture), so the tool's own change handler redraws normally
    body.addEventListener('change', e => { if (e.target === selHold) { selHold = null; selPending = false; } }, true);
    body.addEventListener('focusout', e => { if (e.target === selHold) setTimeout(let_go, 0); });
    body.addEventListener('keydown', e => { if (e.key === 'Escape' && e.target === selHold) setTimeout(let_go, 0); });
  }
  // v54 (user): desktop – the fold tab is exactly as tall as the panel heading (to the sub-pixel)
  function syncTab() {
    const tb = $('#drawerTab'), hd = $('#drawerHead'); if (!tb || !hd) return;
    hd.style.height = '';
    if (isSheet()) { tb.style.height = ''; return; }
    // whole pixels for both – a fractional height (49.4 px) left the two edges a pixel apart on 1× screens
    const h = Math.ceil(hd.getBoundingClientRect().height);
    if (h) { hd.style.height = h + 'px'; tb.style.height = h + 'px'; }
  }
  // v8: bottom sheet "peek" state – a tool marks the essential part of its panel with [data-peek]; while
  // ui.sheetFull is off, the sheet is exactly as tall as that element (title row hidden, the rest of the panel
  // stays reachable by scrolling inside the sheet). The expand button (top-right edge) toggles peek ↔ full.
  let peekKey = null;
  function fitSheet() {
    const dr = drawerEl; if (!dr) return;
    const body = $('#drawerBody'), st = S();
    const pk = isSheet() && !dr.hidden && st.ui.drawerOpen ? body.querySelector('[data-peek]') : null;
    const wasPeek = dr.classList.contains('peek'), peek = !!pk && !st.ui.sheetFull;
    dr.classList.toggle('haspeek', !!pk);
    dr.classList.toggle('peek', peek);
    // "More": the sheet grows to its whole content (capped by max-height, rest scrolls)
    dr.classList.toggle('full', !!pk && !peek);
    // v49: a height the user dragged the sheet to stays (until More / Less or dragging it down into the peek)
    dr.classList.toggle('free', isSheet() && !peek && !!st.ui.sheetFree && !!st.ui.drawerH);
    renderSheetSwitch(pk);
    { const sx = $('#sheetExtra'), m = curMode(); let h = '';
      if (sx && isSheet() && !dr.hidden && st.ui.drawerOpen && m && m.sheetExtra) { try { h = m.sheetExtra() || ''; } catch (e) { h = ''; } }
      if (sx) { sx.hidden = !h; if (sx.innerHTML !== h) sx.innerHTML = h; }
      dr.classList.toggle('hasextra', !!h); }
    if (peek) {
      // new peek content (other selection / sub-mode) or just switched to peek → show it from the top
      const key = pk.getAttribute('data-peek') || '';
      if (!wasPeek || key !== peekKey) body.scrollTop = 0;
      const br = body.getBoundingClientRect(), pr = pk.getBoundingClientRect();
      const bt = parseFloat(getComputedStyle(dr).borderTopWidth) || 0;
      const h = Math.ceil(pr.bottom - br.top + body.scrollTop + bt + 6);
      // v54 (user, market): the medium sheet keeps its height while you pick things in the same step
      const sh = curMode() && curMode().sheetHold, hold = wasPeek && peekKey !== null && (typeof sh === 'function' ? sh(key) : !!sh) && key.split(':')[0] === peekKey.split(':')[0] && dr.style.getPropertyValue('--ph');
      if (!hold && dr.style.getPropertyValue('--ph') !== h + 'px') dr.style.setProperty('--ph', h + 'px');
      peekKey = key;
    } else peekKey = null;
    { const tb = $('#drawerTab'); if (tb && isSheet() && st.ui.drawerOpen) { const lv = sizeLevel(), h = sizeBars(lv); if (tb.innerHTML !== h) tb.innerHTML = h;
      drawerEl.classList.toggle('onesize', nextSize(lv) === lv); // v54: a tool with one size has no size button
      const dn = nextSize(lv) < lv; tb.setAttribute('aria-label', 'Panel size – tap: ' + (dn ? 'smaller' : 'larger')); tb.title = dn ? 'Smaller' : 'Larger'; } }
    const xb = $('#sheetExpand');
    if (xb) {
      xb.innerHTML = peek ? '<i>⌃</i>More' : '<i class="dn">⌃</i>Less';
      xb.setAttribute('aria-label', peek ? 'Expand panel' : 'Shrink panel');
      xb.setAttribute('aria-expanded', String(!peek));
    }
    if (wasPeek !== peek) { placeHint(); hook(curMode(), 'onSheet', peek); }
  }
  // optional mini switch on the sheet's top-left edge: mode.sheetSwitch = { items:[{id,label}], value(), set(id) }
  function renderSheetSwitch(pk) {
    const sw = $('#sheetSwitch'); if (!sw) return;
    const m = curMode(), cfg = pk && m.sheetSwitch;
    sw.hidden = !cfg;
    if (!cfg) return;
    let cur = null;
    try { cur = cfg.value(); } catch (e) { /* ignore */ }
    const html = cfg.items.map(it => `<button type="button" data-sw="${esc(it.id)}" class="${it.id === cur ? 'on' : ''}">${it.label}</button>`).join('');
    if (sw.innerHTML !== html) sw.innerHTML = html;
  }
  // v53 (user): the phone sheet has three sizes – 0 folded, 1 medium (peek / normal height), 2 large – one button cycles
  // medium → large → small → medium
  const sheetMaxH = () => Math.round(($('main').getBoundingClientRect().height || 600) - 60 - 70);
  function sizeLevel() {
    const st = S();
    if (!st.ui.drawerOpen) return 0;
    if (drawerEl && drawerEl.classList.contains('haspeek')) return st.ui.sheetFull ? 2 : 1;
    return st.ui.sheetFree && st.ui.drawerH >= sheetMaxH() - 8 ? 2 : 1;
  }
  // v53 (user): the size button shows only an arrow – up = bigger, down (at the largest size) = fold away
  function sizeBars(lv) {
    return `<svg class="szc" viewBox="0 0 12 12" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"> <path d="${nextSize(lv) < lv ? 'm2.5 4.5 3.5 3.5 3.5-3.5' : 'm2.5 7.5 3.5-3.5 3.5 3.5'}"/></svg>`;
  }
  const sizeOk = lv => { const m = curMode(), z = m && m.sheetSizes; return !z || z.indexOf(lv) >= 0; };
  // tap order medium → large → folded → medium, skipping the sizes the tool doesn't have
  function nextSize(cur) { const order = [1, 2, 0]; for (let i = 1; i <= 3; i++) { const n = order[(order.indexOf(cur) + i) % 3]; if (sizeOk(n)) return n; } return cur; }
  function toMedium() { const st = S(); st.ui.drawerOpen = true; st.ui.sheetFull = false; st.ui.sheetFree = false; st.ui.drawerH = 0; $('#drawerBody').scrollTop = 0; save(); refresh(); placeHint(); PP.board.redraw(); }
  function cycleSize() {
    const st = S(), cur = sizeLevel(), lv = nextSize(cur);
    if (lv === cur) return;
    if (lv === 0) { PP.drawer.close(); return; }
    if (lv === 1) { toMedium(); return; }
    if (drawerEl.classList.contains('haspeek')) { setSheetFull(true); return; }
    st.ui.drawerH = sheetMaxH(); st.ui.sheetFull = true; st.ui.sheetFree = true; save(); refresh();
  }
  function setSheetFull(full) {
    full = !!full;
    if (S().ui.sheetFull !== full || S().ui.sheetFree) { S().ui.sheetFull = full; S().ui.sheetFree = false; save(); }
    if (!full) $('#drawerBody').scrollTop = 0;
    fitSheet(); placeHint(); PP.board.redraw();
  }
  function refresh() {
    if (!domReady) return;
    const has = !!S().board;
    $('#empty').hidden = has;
    document.body.classList.toggle('noboard', !has);
    updateRail(); updateHeader(); renderPanel(); placeHint(); draw();
  }
  function commit() {
    sanitize(); save();
    refresh();
  }
  // header budget chip (★ stars · +income) – tap opens the cost tool
  function updateHeader() {
    // v52 (tester): the name of the game in the header (tap = Games)
    const gb = $('#gameBtn');
    if (gb) { const n = S().board ? curGameName() || 'Game 1' : ''; if (gb.textContent !== n) gb.textContent = n; gb.hidden = !n; document.body.classList.toggle('has-gname', !!n); }
    const b = $('#budget'); if (!b) return;
    const bd = S().build || {}, show = !!S().board && Number.isFinite(+bd.stars);
    b.hidden = !show;
    if (show) b.innerHTML = `★ <b>${+bd.stars}</b>${Number.isFinite(+bd.income) ? ` <small>+${+bd.income}</small>` : ''}`;
  }
  // hint pill: bottom-centre of the visible map part
  function placeHint() {
    const ma = $('#mapAct');
    if (ma && !ma.hidden) {
      // always at the same height: the bottom of the map (phone: just above the panel's grab tab, on top of the panel)
      // collapsed panel: always the same spot at the bottom; panel open: right above it, never on top of it;
      // hardly any map left (panel expanded fully): hidden
      const sheet = isSheet(), vr = visibleRect(true), open = vr.y + vr.h < ch - 2;
      ma.style.left = (vr.x + vr.w / 2) + 'px';
      ma.style.width = Math.max(200, Math.min(440, vr.w - 16)) + 'px';
      ma.style.bottom = (open ? ch - (vr.y + vr.h) + (sheet ? 46 : 8) : sheet && drawerEl && !drawerEl.hidden ? 46 : 10) + 'px';
      ma.style.visibility = open && vr.h < 150 ? 'hidden' : '';
    }
    document.body.classList.toggle('mapact', !!(ma && !ma.hidden));
    const el = $('#hint'); if (!el || el.hidden) return;
    const vr = visibleRect();
    el.style.left = (vr.x + vr.w / 2) + 'px';
    el.style.maxWidth = Math.max(120, vr.w - 16) + 'px';
    // bottom sheet: keep clear of its grab tab (sticks out ~40 px above the sheet)
    const tabGap = isSheet() && drawerEl && !drawerEl.hidden ? 46 : 10;
    el.style.bottom = (ch - (vr.y + vr.h) + (ma && !ma.hidden ? 4 : tabGap)) + 'px';
    el.style.visibility = vr.w < 150 ? 'hidden' : '';
  }

  // ---------------------------------------------------------------- gestures
  const pts = new Map();
  let g = null, lpTimer = 0;
  function evPos(e) { const r = cv.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; }
  function tileInfo(sx, sy) {
    const p = toImage(sx, sy), t = PP.grid.toTile(p.x, p.y);
    return { c: t.c, r: t.r, sx, sy, x: p.x, y: p.y, unit: PP.find.unitAt(t.c, t.r), city: PP.find.cityAt(t.c, t.r) };
  }
  function startPinch() {
    const [a, b] = [...pts.values()];
    g = { type: 'pinch', d0: Math.hypot(a.x - b.x, a.y - b.y) || 1, m0: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, v0: Object.assign({}, view) };
  }
  // v7: a mode may take two-finger gestures itself (calibrate: pinch scales the grid instead of zooming the map)
  function wantsPinch(m) {
    if (typeof m.onPinch !== 'function') return false;
    if (typeof m.wantsPinch === 'function') { try { return !!m.wantsPinch(); } catch (e) { return false; } }
    return true;
  }
  function pinchInfo() {
    const [a, b] = [...pts.values()];
    const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2, p = toImage(mx, my);
    return { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, sx: mx, sy: my, x: p.x, y: p.y };
  }
  function wantsDrag(m, t) {
    if (typeof m.onDrag !== 'function') return false;
    if (typeof m.wantsDrag === 'function') { try { return !!m.wantsDrag(t); } catch (e) { return false; } }
    return true;
  }
  function onDown(e) {
    if (!S().board) return;
    e.preventDefault();
    // iOS sometimes never delivers pointerup/cancel (e.g. a menu pops up under the finger). Such a "ghost finger"
    // turned every later one-finger touch into a pinch (zoom) and swallowed all taps. A primary pointer starts a
    // brand-new touch sequence, so nothing else can still be down: forget stale pointers.
    if (e.isPrimary && pts.size) { pts.clear(); g = null; clearTimeout(lpTimer); }
    try { cv.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    const p = evPos(e); pts.set(e.pointerId, p);
    clearTimeout(lpTimer);
    if (pts.size === 1) {
      const forcePan = e.pointerType === 'mouse' && e.button !== 0;
      g = { type: 'pending', sx: p.x, sy: p.y, vx: view.x, vy: view.y, forcePan, t0: tileInfo(p.x, p.y), touch: e.pointerType !== 'mouse' };
      if (!forcePan) lpTimer = setTimeout(() => { if (g && g.type === 'pending') { g.type = 'done'; longPress(g.t0); } }, 500);
    } else if (pts.size === 2) {
      const m = curMode();
      if (g && g.type === 'mdrag') { hook(m, 'onDrag', wantsPinch(m) ? 'end' : 'cancel', g.last || g.t0); }
      if (wantsPinch(m)) { const q = pinchInfo(); g = { type: 'mpinch', p0: q }; hook(m, 'onPinch', 'start', { f: 1, p0: q, p: q }); }
      else startPinch();
      draw();
    }
  }
  function onMove(e) {
    if (!pts.has(e.pointerId)) return;
    const p = evPos(e); pts.set(e.pointerId, p);
    if (!g) return;
    if (g.type === 'mpinch') {
      if (pts.size < 2) return;
      const q = pinchInfo();
      hook(curMode(), 'onPinch', 'move', { f: q.d / g.p0.d, p0: g.p0, p: q });
      PP.board.redraw(); return;
    }
    if (g.type === 'pinch') {
      if (pts.size < 2) return;
      const [a, b] = [...pts.values()];
      const s = clampS(g.v0.s * Math.hypot(a.x - b.x, a.y - b.y) / g.d0);
      const wx = (g.m0.x - g.v0.x) / g.v0.s, wy = (g.m0.y - g.v0.y) / g.v0.s;
      view = { s, x: (a.x + b.x) / 2 - wx * s, y: (a.y + b.y) / 2 - wy * s };
      PP.board.redraw(); return;
    }
    if (g.type === 'done') return;
    const dx = p.x - g.sx, dy = p.y - g.sy;
    if (g.type === 'pending') {
      if (Math.hypot(dx, dy) < (g.touch ? 10 : 6)) return;
      clearTimeout(lpTimer);
      const m = curMode();
      if (!g.forcePan && wantsDrag(m, g.t0)) { g.type = 'mdrag'; g.last = g.t0; if (PP.modes.current !== 'calibrate' && PP.drawer.isOpen()) PP.drawer.yieldMap(); hook(m, 'onDrag', 'start', g.t0); }
      else g.type = 'pan';
    }
    if (g.type === 'pan') { view.x = g.vx + dx; view.y = g.vy + dy; PP.board.redraw(); }
    else if (g.type === 'mdrag') { g.last = tileInfo(p.x, p.y); hook(curMode(), 'onDrag', 'move', g.last); PP.board.redraw(); }
  }
  function onUp(e) {
    if (!pts.has(e.pointerId)) return;
    const p = evPos(e);
    pts.delete(e.pointerId); clearTimeout(lpTimer);
    if (!g) return;
    if (g.type === 'mpinch') {
      const m = curMode();
      hook(m, 'onPinch', e.type === 'pointercancel' ? 'cancel' : 'end', null);
      if (pts.size === 1 && e.type !== 'pointercancel') {
        // the remaining finger keeps dragging (the grid in calibrate mode)
        const q = [...pts.values()][0], t = tileInfo(q.x, q.y);
        if (wantsDrag(m, t)) { g = { type: 'mdrag', sx: q.x, sy: q.y, t0: t, last: t }; hook(m, 'onDrag', 'start', t); }
        else g = { type: 'pan', sx: q.x, sy: q.y, vx: view.x, vy: view.y };
      } else g = pts.size ? { type: 'done' } : null;
      PP.board.redraw();
      return;
    }
    if (g.type === 'pinch') {
      if (pts.size === 1) { const q = [...pts.values()][0]; g = { type: 'pan', sx: q.x, sy: q.y, vx: view.x, vy: view.y }; }
      else if (!pts.size) g = null;
      return;
    }
    if (pts.size) return;
    const cur = g; g = null;
    if (e.type === 'pointercancel') { if (cur.type === 'mdrag') hook(curMode(), 'onDrag', 'cancel', cur.last); PP.board.redraw(); return; }
    if (cur.type === 'pending' && !cur.forcePan) tap(cur.t0);
    else if (cur.type === 'mdrag') hook(curMode(), 'onDrag', 'end', tileInfo(p.x, p.y));
    PP.board.redraw();
  }
  function onWheel(e) {
    if (!S().board) return;
    e.preventDefault();
    const p = evPos(e);
    const s = clampS(view.s * Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015)));
    const wx = (p.x - view.x) / view.s, wy = (p.y - view.y) / view.s;
    view = { s, x: p.x - wx * s, y: p.y - wy * s }; PP.board.redraw();
  }
  function tap(t) {
    const m = curMode();
    // phone: the floating drawer leaves too little map, so a map tap collapses it;
    // tools reopen it via PP.drawer.open() when they have something to show
    if (PP.drawer.isOverlay() && !isSheet() && PP.drawer.isOpen() && PP.modes.current !== 'calibrate') PP.drawer.close();
    if (typeof m.onTap === 'function') hook(m, 'onTap', t);
  }
  function longPress(t) {
    const m = curMode();
    if (navigator.vibrate) try { navigator.vibrate(15); } catch (e) { /* ignore */ }
    if (typeof m.onLongPress === 'function') hook(m, 'onLongPress', t);
  }

  // ---------------------------------------------------------------- editor sheet (unit | city)
  let ed = null;
  const BONI = [{ v: 1, label: 'None' }, { v: 1.5, label: '×1.5 Forest/Mountain' }, { v: 4, label: '×4 Wall' }];
  function openEditor(c, r, prefer) {
    const unit = PP.find.unitAt(c, r), city = PP.find.cityAt(c, r), last = S().ui.last;
    const types = UNITS(), type = types[last.type] ? last.type : Object.keys(types)[0];
    ed = {
      c, r,
      tab: prefer || (unit ? 'unit' : city ? 'city' : (last.tab === 'city' ? 'city' : 'unit')),
      unitNew: !unit, cityNew: !city, dirty: { unit: false, city: false },
      unit: unit ? Object.assign({}, unit) : { id: PP.util.uid(), c, r, side: last.side || 'me', type, hp: 10, vet: false, bonus: 1 },
      city: city ? Object.assign({}, city) : { id: PP.util.uid(), c, r, side: last.side || 'me', name: '', level: 1, pop: 0, capital: false, walls: false },
    };
    if (!unit) ed.unit.hp = maxHp(ed.unit);
    renderEditor();
  }
  function renderEditor() {
    const e = ed, isU = e.tab === 'unit', o = isU ? e.unit : e.city, isNew = isU ? e.unitNew : e.cityNew;
    let body = '';
    if (isU) {
      const u = e.unit, mx = maxHp(u);
      u.hp = clamp(Math.round(u.hp), 1, mx);
      body = `
        <div class="ugrid">${Object.entries(UNITS()).map(([k, d]) => `
          <button data-type="${k}" class="${u.type === k ? 'on' : ''}"><span>${d.icon}</span>${esc(d.name)}
          <small>⚔${d.atk} 🛡${d.def}${d.rng > 1 ? ' 🎯' + d.rng : ''}</small></button>`).join('')}</div>
        <div class="lbl">HP <b>${u.hp} / ${mx}</b></div>
        <div class="hprow"><button data-hp="-1" aria-label="less">−</button><input id="hpR" type="range" min="1" max="${mx}" value="${u.hp}"><button data-hp="1" aria-label="more">+</button></div>
        <button class="toggle ${u.vet ? 'on' : ''}" data-vet="1">★ Veteran (+5 max HP)</button>
        <div class="lbl">Defense bonus</div>
        <div class="seg">${BONI.map(b => `<button data-bonus="${b.v}" class="${(u.bonus || 1) === b.v ? 'on' : ''}">${b.label}</button>`).join('')}</div>
`;
    } else {
      const ci = e.city;
      ci.level = clamp(ci.level || 1, 1, 8); ci.pop = clamp(ci.pop || 0, 0, ci.level);
      body = `
        <div class="lbl">Name (optional)</div>
        <input id="cityName" class="txt" type="text" maxlength="24" placeholder="e.g. Capital" value="${esc(ci.name)}">
        <div class="kv" style="margin-top:10px"><span>Level</span><div class="step"><button data-lv="-1">−</button><b>${ci.level}</b><button data-lv="1">+</button></div></div>
        <div class="kv"><span>Population <small class="muted">(${ci.level + 1} for level ${ci.level + 1})</small></span><div class="step"><button data-pop="-1">−</button><b>${ci.pop}</b><button data-pop="1">+</button></div></div>
        <div class="toggles">
          <button class="toggle ${ci.capital ? 'on' : ''}" data-cap="1">👑 Capital</button>
          <button class="toggle ${ci.walls ? 'on' : ''}" data-walls="1">🧱 City Wall</button>
        </div>`;
    }
    const mark = x => (x ? ' ✓' : '');
    const html = `
      <div class="sheethead"><b>${isNew ? 'New' : 'Edit'}</b><button class="x" data-act="cancel" aria-label="Close">✕</button></div>
      <div class="seg big">
        <button data-tab="unit" class="${isU ? 'on' : ''}">🪖 Unit${mark(!e.unitNew)}</button>
        <button data-tab="city" class="${!isU ? 'on' : ''}">🏠 City${mark(!e.cityNew)}</button>
      </div>
      <div class="seg">
        <button data-side="me" class="${o.side === 'me' ? 'on me' : ''}">🔵 Mine</button>
        <button data-side="enemy" class="${o.side === 'enemy' ? 'on enemy' : ''}">🔴 Enemy</button>
      </div>
      ${body}
      <div class="actions">
        ${isNew ? '' : '<button class="danger" data-act="del">Delete</button>'}
        <button data-act="cancel">Cancel</button>
        <button class="primary" data-act="ok">${isNew ? 'Add' : 'Save'}</button>
      </div>`;
    PP.ui.openSheet(html, editorClick, editorInput, () => { ed = null; });
  }
  function editorClick(ev, b) {
    if (!b || !ed) return;
    const e = ed, d = b.dataset, u = e.unit, ci = e.city;
    if (d.tab) { e.tab = d.tab; }
    else if (d.side) { (e.tab === 'unit' ? u : ci).side = d.side; e.dirty[e.tab] = true; }
    else if (d.type) { u.type = d.type; u.hp = maxHp(u); e.dirty.unit = true; }
    else if (d.hp) { u.hp += +d.hp; e.dirty.unit = true; }
    else if (d.vet) { const full = u.hp >= maxHp(u); u.vet = !u.vet; if (full || u.hp > maxHp(u)) u.hp = maxHp(u); e.dirty.unit = true; }
    else if (d.bonus) { u.bonus = +d.bonus; e.dirty.unit = true; }
    else if (d.lv) { ci.level = clamp((ci.level || 1) + +d.lv, 1, 8); e.dirty.city = true; }
    else if (d.pop) { ci.pop = clamp((ci.pop || 0) + +d.pop, 0, ci.level || 1); e.dirty.city = true; }
    else if (d.cap) { ci.capital = !ci.capital; e.dirty.city = true; }
    else if (d.walls) { ci.walls = !ci.walls; e.dirty.city = true; }
    else if (d.act === 'cancel') return PP.ui.closeSheet();
    else if (d.act === 'del') return deleteEdited();
    else if (d.act === 'ok') return saveEdited();
    else return;
    renderEditor();
  }
  function editorInput(ev) {
    if (!ed) return;
    if (ev.target.id === 'hpR') { ed.unit.hp = +ev.target.value; ed.dirty.unit = true; if (ev.type === 'change') renderEditor(); else { const l = document.querySelector('#sheetBody .lbl b'); if (l) l.textContent = `${ed.unit.hp} / ${maxHp(ed.unit)}`; } }
    else if (ev.target.id === 'cityName') { ed.city.name = ev.target.value; ed.dirty.city = true; }
  }
  function upsert(list, obj) { const i = list.findIndex(x => x.id === obj.id); if (i >= 0) list[i] = obj; else list.push(obj); }
  function saveEdited() {
    const st = S(), e = ed;
    const doUnit = e.tab === 'unit' || e.dirty.unit, doCity = e.tab === 'city' || e.dirty.city;
    if (doUnit) {
      const u = e.unit; u.c = e.c; u.r = e.r; u.hp = clamp(Math.round(u.hp), 1, maxHp(u));
      u.src = 'user'; if ('conf' in u) u.conf = 1; // v4: user-confirmed, never replaced by re-detection
      st.units = st.units.filter(x => x.id === u.id || !(x.c === u.c && x.r === u.r));
      upsert(st.units, u);
    }
    if (doCity) {
      const ci = e.city; ci.c = e.c; ci.r = e.r; ci.name = (ci.name || '').trim();
      st.cities = st.cities.filter(x => x.id === ci.id || !(x.c === ci.c && x.r === ci.r));
      if (ci.capital) st.cities.forEach(x => { if (x.id !== ci.id && x.side === ci.side) x.capital = false; });
      upsert(st.cities, ci);
    }
    const o = e.tab === 'unit' ? e.unit : e.city;
    st.ui.last = { side: o.side, type: e.unit.type, tab: e.tab };
    PP.ui.closeSheet(); commit();
  }
  function deleteEdited() {
    const st = S(), e = ed;
    if (e.tab === 'unit') st.units = st.units.filter(x => x.id !== e.unit.id);
    else st.cities = st.cities.filter(x => x.id !== e.city.id);
    PP.ui.closeSheet(); commit();
    toast(e.tab === 'unit' ? 'Unit deleted' : 'City deleted');
  }
  PP.ui.openEditor = openEditor;

  // ---------------------------------------------------------------- quick unit picker (one tap = unit created)
  let qu = null;
  function quickUnit(opts, onDone) {
    opts = opts || {};
    const last = S().ui.last || {};
    qu = { c: opts.c, r: opts.r, side: opts.side || last.side || 'me', hp: null, vet: false, onDone: onDone || null };
    renderQuick();
  }
  function renderQuick() {
    const q = qu, lastType = (S().ui.last || {}).type;
    const html = `
      <div class="sheethead"><b>Place unit</b><button class="x" data-q="close" aria-label="Close">✕</button></div>
      <div class="seg big">
        <button data-qside="me" class="${q.side === 'me' ? 'on me' : ''}">🔵 Mine</button>
        <button data-qside="enemy" class="${q.side === 'enemy' ? 'on enemy' : ''}">🔴 Enemy</button>
      </div>
      <div class="qopts">
        <span class="muted">HP</span>
        <div class="step"><button data-qhp="-1" aria-label="less">−</button><b>${q.hp == null ? 'full' : q.hp}</b><button data-qhp="1" aria-label="more">+</button></div>
        <button class="toggle ${q.vet ? 'on' : ''}" data-qvet="1">★ Veteran</button>
      </div>
      <div class="ugrid quick">${Object.entries(UNITS()).map(([k, d]) => `
        <button data-qtype="${k}" class="${k === lastType ? 'on' : ''}"><span>${d.icon}</span>${esc(d.name)}
        <small>⚔${d.atk} 🛡${d.def}${d.rng > 1 ? ' 🎯' + d.rng : ''}</small></button>`).join('')}</div>
`;
    PP.ui.openSheet(html, quickClick, null, () => { qu = null; });
  }
  function quickClick(ev, b) {
    if (!b || !qu) return;
    const q = qu, d = b.dataset;
    if (d.q === 'close') return PP.ui.closeSheet();
    if (d.qside) q.side = d.qside;
    else if (d.qvet) q.vet = !q.vet;
    else if (d.qhp) {
      const ref = maxHp({ type: (S().ui.last || {}).type || Object.keys(UNITS())[0], vet: q.vet });
      q.hp = clamp((q.hp == null ? ref : q.hp) + +d.qhp, 1, 45);
      if (q.hp >= ref && +d.qhp > 0) q.hp = null; // back to "full"
    } else if (d.qtype) {
      const st = S(), u = { id: PP.util.uid(), c: q.c, r: q.r, side: q.side, type: d.qtype, hp: 10, vet: q.vet, bonus: 1, src: 'user' };
      const mx = maxHp(u);
      u.hp = q.hp == null ? mx : clamp(q.hp, 1, mx);
      st.units = st.units.filter(x => !(x.c === u.c && x.r === u.r));
      st.units.push(u);
      st.ui.last = { side: u.side, type: u.type, tab: 'unit' };
      const cb = q.onDone;
      PP.ui.closeSheet();
      if (cb) try { cb(u); } catch (e) { reportError(e, 'quickUnit'); }
      commit();
      return;
    } else return;
    renderQuick();
  }
  PP.ui.quickUnit = quickUnit;

  // ---------------------------------------------------------------- core modes
  // v52 (tester, B16): 8 arrows that nudge the grid / the new screenshot – a tap moves 1 screen pixel, holding repeats faster.
  // padHtml() → the buttons (data-pad="dx,dy"); bindPad(el, move(dx, dy) in image px, done()) wires them up.
  const PAD = [[-1, -1, 'up left'], [0, -1, 'up'], [1, -1, 'up right'], [-1, 0, 'left'], null, [1, 0, 'right'], [-1, 1, 'down left'], [0, 1, 'down'], [1, 1, 'down right']];
  // v52 (user): a rounded pointer arrow (pointing up, turned per direction)
  const padArrow = (dx, dy) => `<svg viewBox="-12 -12 24 24" width="18" height="18" aria-hidden="true" style="transform:rotate(${Math.round(Math.atan2(dx, -dy) * 180 / Math.PI)}deg)"><path d="M0 -8.5 L7 7.5 L0 3.5 L-7 7.5 Z" fill="currentColor" stroke="currentColor" stroke-width="2.6" stroke-linejoin="round"/></svg>`;
  const padHtml = (mid) => '<div class="dpad" role="group" aria-label="Move by a few pixels">' +
    PAD.map(d => (d ? `<button type="button" data-pad="${d[0]},${d[1]}" aria-label="Move ${d[2]}" title="Move ${d[2]}">${padArrow(d[0], d[1])}</button>` : (mid || '<i></i>'))).join('') + '</div>';
  function bindPad(el, move, done) {
    let tm = 0, n = 0;
    const stop = () => { if (!tm) return; clearTimeout(tm); tm = 0; done(); };
    el.onpointerdown = ev => {
      const b = ev.target.closest('button[data-pad]'); if (!b) return;
      ev.preventDefault();
      const [dx, dy] = b.dataset.pad.split(',').map(Number);
      n = 0;
      const step = () => { const k = (n < 6 ? 1 : n < 20 ? 3 : 8) / view.s; move(dx * k, dy * k); PP.board.redraw(); n++; tm = setTimeout(step, n === 1 ? 350 : 45); };
      stop(); step();
      try { b.setPointerCapture(ev.pointerId); } catch (e) { /* old browsers */ }
    };
    el.onpointerup = el.onpointercancel = el.onlostpointercapture = stop;
  }
  // calibrate mode – steps: 'auto' (confirm detected grid), 'tune' (fine-tune), 1/2 (manual 2-tap measurement)
  const RATIO = 0.6; // Polytopia: tile height/width, rotation 0 (fixed camera)
  const cal = { step: 'tune', p1: null, drag: null, pinch: null, next: null, adv: false, fingers: 'grid', anchor: null, pick: false };
  // v52 (tester, B17): the point that stays put when the grid gets bigger / smaller – chosen by the user (📌), else the
  // tile in the middle of the screen. v54 (user): the pin is a tile CORNER (half-way grid coordinates, e.g. 3.5/4.5) –
  // the user pins a corner that already sits right and resizes the grid around it.
  function calAnchorTile() {
    if (cal.anchor) return { c: cal.anchor.c, r: cal.anchor.r };
    const p = toImage(cw / 2, ch / 2);
    return PP.grid.toTile(p.x, p.y);
  }
  function calReset(step) { cal.step = step || 'tune'; cal.p1 = null; cal.drag = null; cal.pinch = null; }
  // tile-width limits for the slider / pinch
  const calWLimits = () => { const ws = worldSize(); return { min: ws.w / 40, max: ws.w / 2 }; };
  function calShowW() {
    const w = PP.grid.params().w, l = $('#calW'), r = $('#calWR');
    if (l) l.textContent = fmt(w, 1) + ' px';
    if (r) r.value = w;
  }
  function enterCal(step) {
    if (PP.modes.current === 'calibrate') { calReset(step); refresh(); } else { cal.next = step; PP.modes.set('calibrate'); }
  }
  const curRatio = () => { const r = PP.grid.params().ratio; return r >= 0.45 && r <= 0.8 ? r : RATIO; };
  // grid confirmed → back to the last tool (fresh screenshot: Units) with the drawer open
  let afterCal = null;
  function calDone() {
    save();
    const st = S(), want = takeLinkTool() || afterCal || st.ui.mode;
    afterCal = null;
    st.ui.drawerOpen = true;
    PP.modes.set(want && registry[want] && TOOL_IDS.includes(want) ? want : firstTool());
    toast('Grid saved');
  }
  // apply a PP.vision.detectGrid result; the tile at the screen center keeps its (c,r) → placed objects stay put
  function applyDetected(det) {
    const a0 = calAnchorTile(), at = { c: Math.round(a0.c), r: Math.round(a0.r) }, keep = PP.grid.center(at.c, at.r);
    const w = det.w, h = RATIO * w, dx = keep.x - det.cx, dy = keep.y - det.cy;
    const a = Math.round(dx / w + dy / h), b = Math.round(dy / h - dx / w);
    const qx = det.cx + (a - b) * w / 2, qy = det.cy + (a + b) * h / 2;
    const g = S().grid;
    g.ux = w / 2; g.uy = h / 2; g.vx = -w / 2; g.vy = h / 2;
    g.ox = qx - at.c * g.ux - at.r * g.vx; g.oy = qy - at.c * g.uy - at.r * g.vy;
  }
  let lastDetect = null, lastDetectImg = null;
  function runDetect() {
    if (!img || !PP.vision || !PP.vision.detectGrid) return null;
    const det = PP.vision.detectGrid(img);
    lastDetect = det; lastDetectImg = img;
    if (det) console.log('Grid detection', det);
    if (det && det.ok) { applyDetected(det); return det; }
    return null;
  }
  // v29: the most common detection error is a grid at half or double the tile size → one tap fixes it.
  // The new width is searched again (± 3 %) so the lines also land on the right tile edges (offset).
  function calScale(f) {
    const w = PP.grid.params().w * f, lim = calWLimits();
    if (w < lim.min || w > lim.max) { toast(f > 1 ? 'Tiles can\'t get bigger' : 'Tiles can\'t get smaller'); return; }
    let det = null;
    // v52: with an anchor tile (📌) no snapping to the detected grid – the anchor tile stays exactly where it is
    if (img && !cal.anchor && PP.vision && PP.vision.detectGrid) { try { det = PP.vision.detectGrid(img, { wMin: w * 0.97, wMax: w * 1.03 }); } catch (e) { det = null; } }
    if (det && det.w > 0) applyDetected(det);
    else {
      const at = calAnchorTile(), keep = PP.grid.center(at.c, at.r), g = S().grid;
      g.ux *= f; g.uy *= f; g.vx *= f; g.vy *= f;
      g.ox = keep.x - at.c * g.ux - at.r * g.vx; g.oy = keep.y - at.c * g.uy - at.r * g.vy;
    }
    commit(); calShowW();
    toast(f > 1 ? 'Tiles 2× bigger' : 'Tiles half the size');
  }
  const fmt = (v, d) => v.toFixed(d);
  PP.modes.register('calibrate', {
    label: 'Grid',
    panelPlace: 'float',
    hint: () => (cal.step === 'auto' ? 'Do the lines sit on the tile edges?'
      : cal.step === 1 ? '① Tap exactly on the center of a tile'
        : cal.step === 2 ? '② Now the center of the tile to its right'
          : cal.pick ? '📌 Tap near a corner that already sits right – it stays put when you resize the grid'
          : cal.fingers === 'map' ? 'Drag/pinch: move & zoom the map · Tap: center a tile'
            : 'Drag: move grid · Pinch: resize grid · Tap: center a tile'),
    onEnter() { calReset(cal.next || 'tune'); cal.next = null; cal.fingers = 'grid'; cal.anchor = null; cal.pick = false; },
    wantsDrag() { return cal.step === 'tune' && cal.fingers === 'grid'; },
    wantsPinch() { return cal.step === 'tune' && cal.fingers === 'grid'; },
    // two fingers scale the grid around the pinch center (and move it with the fingers' midpoint):
    // the image point under the start midpoint p0 stays under the current midpoint p
    onPinch(phase, q) {
      const g = S().grid;
      if (phase === 'start') { cal.pinch = { ox: g.ox, oy: g.oy, ux: g.ux, uy: g.uy, vx: g.vx, vy: g.vy, w: PP.grid.params().w }; return; }
      const z = cal.pinch; if (!z) return;
      if (phase === 'move') {
        const lim = calWLimits(), f = clamp(q.f, lim.min / z.w, lim.max / z.w);
        g.ux = z.ux * f; g.uy = z.uy * f; g.vx = z.vx * f; g.vy = z.vy * f;
        g.ox = q.p.x + f * (z.ox - q.p0.x); g.oy = q.p.y + f * (z.oy - q.p0.y);
        // v52: with an anchor tile the pinch only resizes – the anchor tile's centre stays where it was
        if (cal.anchor) { const a = cal.anchor, ax = z.ox + a.c * z.ux + a.r * z.vx, ay = z.oy + a.c * z.uy + a.r * z.vy; g.ox = ax - a.c * g.ux - a.r * g.vx; g.oy = ay - a.c * g.uy - a.r * g.vy; }
        calShowW();
      } else if (phase === 'end') { cal.pinch = null; commit(); }
      else { Object.assign(g, { ox: z.ox, oy: z.oy, ux: z.ux, uy: z.uy, vx: z.vx, vy: z.vy }); cal.pinch = null; PP.board.redraw(); }
    },
    onTap(t) {
      if (cal.step === 'auto') return;
      if (cal.step === 1) { cal.p1 = { x: t.x, y: t.y }; cal.step = 2; refresh(); return; }
      if (cal.step === 2) {
        const p1 = cal.p1, w = Math.abs(t.x - p1.x); // only the horizontal distance counts (no rotation)
        if (w * view.s < 12) { toast('Too close – tap the neighboring tile to the right'); return; }
        const tile = PP.grid.toTile(p1.x, p1.y); // keep units on their (c,r)
        PP.grid.setParams(w, curRatio(), 0, 0, 0);
        const g = S().grid;
        g.ox = p1.x - tile.c * g.ux - tile.r * g.vx; g.oy = p1.y - tile.c * g.uy - tile.r * g.vy;
        cal.step = 'tune'; cal.p1 = null; commit();
        toast('Grid set – now fine-tune it');
        return;
      }
      if (cal.pick) {
        // the corner of the tapped tile that is nearest to the tap
        const cs = PP.grid.corners(t.c, t.r), off = [[-0.5, -0.5], [0.5, -0.5], [0.5, 0.5], [-0.5, 0.5]];
        let best = 0; cs.forEach((q, i) => { if (Math.hypot(q.x - t.x, q.y - t.y) < Math.hypot(cs[best].x - t.x, cs[best].y - t.y)) best = i; });
        cal.anchor = { c: t.c + off[best][0], r: t.r + off[best][1] }; cal.pick = false; refresh(); PP.board.redraw();
        toast('📌 This corner stays put when you resize the grid'); return;
      }
      // tune: snap the tapped tile's center to the tap position
      const g = S().grid, c0 = PP.grid.center(t.c, t.r);
      g.ox += t.x - c0.x; g.oy += t.y - c0.y; commit();
    },
    onDrag(phase, t) {
      const g = S().grid;
      if (phase === 'start') cal.drag = { ox: g.ox, oy: g.oy, x: t.x, y: t.y };
      else if (!cal.drag) return;
      else if (phase === 'move') { g.ox = cal.drag.ox + (t.x - cal.drag.x); g.oy = cal.drag.oy + (t.y - cal.drag.y); }
      else if (phase === 'end') { cal.drag = null; commit(); }
      else { g.ox = cal.drag.ox; g.oy = cal.drag.oy; cal.drag = null; PP.board.redraw(); }
    },
    drawOver(c) {
      if (cal.step === 'tune' && cal.anchor) {
        // v54: the pinned corner – its four grid edges in gold (half a tile long), a gold ring on the corner and a pin
        const a = cal.anchor, P = (dc, dr) => { const q = PP.grid.center(a.c + dc, a.r + dr); return toScreen(q.x, q.y); }, m = P(0, 0);
        c.save(); c.lineCap = 'round';
        const arms = [[0.5, 0], [-0.5, 0], [0, 0.5], [0, -0.5]].map(([dc, dr]) => P(dc, dr));
        for (const [w, col] of [[6, 'rgba(0,0,0,.55)'], [3.5, '#ffd166']]) { c.lineWidth = w; c.strokeStyle = col; c.beginPath(); arms.forEach(q => { c.moveTo(m.x, m.y); c.lineTo(q.x, q.y); }); c.stroke(); }
        c.beginPath(); c.arc(m.x, m.y, 6.5, 0, Math.PI * 2); c.fillStyle = "rgba(255,209,102,.35)"; c.fill(); c.lineWidth = 2.5; c.strokeStyle = '#ffd166'; c.stroke();
        c.lineWidth = 1.5; c.strokeStyle = 'rgba(0,0,0,.6)'; c.beginPath(); c.arc(m.x, m.y, 8.2, 0, Math.PI * 2); c.stroke();
        c.beginPath(); c.arc(m.x, m.y, 2.2, 0, Math.PI * 2); c.fillStyle = "#fff"; c.fill();
        c.font = '20px "Apple Color Emoji","Segoe UI Emoji",sans-serif'; c.textAlign = 'center'; c.textBaseline = 'bottom'; c.fillText('📌', m.x + 9, m.y - 6);
        c.restore();
      }
      if (cal.step !== 2 || !cal.p1) return;
      const p = toScreen(cal.p1.x, cal.p1.y);
      c.save();
      c.beginPath(); c.arc(p.x, p.y, 7, 0, Math.PI * 2); c.fillStyle = '#4cc9f0'; c.fill(); c.lineWidth = 2; c.strokeStyle = '#fff'; c.stroke();
      c.restore();
      D.badge(c, p.x, p.y - 20, '1', '#0a7fa8');
    },
    renderPanel(el) {
      const isImg = S().board === 'image' && !!img;
      // v52 (user): the card can be folded to one slim row (▾ / ▴), so it is out of the way of the map
      const foldable = cal.step === 'auto' || cal.step === 'tune';
      if (foldable && cal.min) {
        el.innerHTML = `<div class="calmin"><button type="button" class="calfold" data-cal="max" title="Show the grid tools" aria-label="Show the grid tools">▴</button><b>📐 Grid</b><span class="muted small">drag: move · pinch: size</span><button class="primary" data-cal="done">✓ Done</button></div>`;
      } else if (cal.step === 'auto') {
        const unsure = lastDetect && lastDetect.conf != null && lastDetect.conf < 0.6;
        el.innerHTML = `
          <div class="calok"${unsure ? ' style="background:rgba(255,170,0,.14)"' : ''}><b${unsure ? ' style="color:#ffb703"' : ''}>${unsure ? 'Grid detected – not quite sure, please check' : 'Grid detected automatically ✓ – does it fit?'}</b></div>
          <div class="btnrow big"><button data-cal="tune">✏️ Adjust</button>${isImg ? '<button data-cal="crop">✂️ Crop</button>' : ''}<button class="primary" data-cal="done">✓ Looks good</button></div>`;
      } else if (cal.step === 1 || cal.step === 2) {
        const st = n => (cal.step === n ? 'cur' : cal.step > n ? 'done' : '');
        const fig = `<svg class="calfig" width="150" height="46" viewBox="0 0 150 46" aria-hidden="true">
          <g fill="rgba(255,255,255,.08)" stroke="#4cc9f0" stroke-width="1.5">
            <path d="M15 23 L45 5 L75 23 L45 41 Z"/><path d="M75 23 L105 5 L135 23 L105 41 Z"/></g>
          <path d="M51 23 H93" stroke="#ffd166" stroke-width="2" marker-end="url(#ah)"/>
          <defs><marker id="ah" markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto"><path d="M0 0 L6 3 L0 6 Z" fill="#ffd166"/></marker></defs>
          <circle cx="45" cy="23" r="7" fill="#4cc9f0"/><text x="45" y="27" font-size="10" text-anchor="middle" fill="#08121f" font-weight="700">1</text>
          <circle cx="105" cy="23" r="7" fill="#4cc9f0"/><text x="105" y="27" font-size="10" text-anchor="middle" fill="#08121f" font-weight="700">2</text></svg>`;
        el.innerHTML = `
          <div class="row between"><b>📐 Measure grid</b><span class="muted small">Step ${cal.step} of 2</span></div>
          <ol class="calsteps">
            <li class="${st(1)}"><b>${cal.step > 1 ? '✓' : '1'}</b><span>Tap the <b>center of a tile</b>.</span></li>
            <li class="${st(2)}"><b>2</b><span>Tap the <b>center of the tile to its right</b> (same height).</span></li>
          </ol>
          ${fig}
          <div class="btnrow">${cal.step === 2 ? '<button data-cal="restart">↺ Restart</button>' : ''}<button data-cal="tune">Skip</button></div>`;
      } else {
        const p = PP.grid.params(), lim = calWLimits(), minW = lim.min, maxW = lim.max, gm = cal.fingers === 'grid';
        el.innerHTML = `
          <div class="row between"><b>📐 Adjust grid</b><span class="muted small">Tile <b id="calW">${fmt(p.w, 1)} px</b></span></div>
          <div class="seg" role="group" aria-label="Fingers move"><button data-cal="fg" class="${gm ? 'on' : ''}">▦ Move grid</button><button data-cal="fm" class="${gm ? '' : 'on'}">🗺 Move map</button></div>
          <div class="calmove">${padHtml(`<button type="button" data-cal="anchor" class="pin ${cal.anchor || cal.pick ? 'on' : ''}" title="Pin a corner that already sits right – it stays put when you resize the grid" aria-label="Pin a corner"><svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M9 3h6l-1 6 3 3v2H7v-2l3-3z" fill="currentColor"/><path d="M12 14v7" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg></button>`)}<div class="calanc"><span class="pintx">${cal.pick ? 'Tap near a corner' : cal.anchor ? 'Corner pinned' : 'Pin a corner'}</span>${cal.anchor ? '<button data-cal="anchor0" title="Unpin">✕</button>' : ''}</div></div>
          <div class="lbl">Tile size (fine)</div>
          <div class="hprow"><button data-cal="w-" aria-label="smaller">−</button><input id="calWR" type="range" min="${minW}" max="${maxW}" step="${(maxW - minW) / 2000}" value="${clamp(p.w, minW, maxW)}"><button data-cal="w+" aria-label="larger">+</button></div>
          <div class="btnrow">${isImg ? '<button data-cal="auto">↺ Reset to auto</button>' : '<button data-cal="restart">📏 2 Taps</button>'}<button class="primary" data-cal="done">✓ Done</button></div>`;
        const pad = el.querySelector('.dpad');
        if (pad) bindPad(pad, (dx, dy) => { const g = S().grid; g.ox += dx; g.oy += dy; }, () => commit());
      }
      if (foldable && !cal.min) el.insertAdjacentHTML('afterbegin', '<button type="button" class="calfold top" data-cal="min" title="Fold this card away" aria-label="Fold this card away">▾</button>');
      el.onclick = ev => {
        const b = ev.target.closest('button'); if (!b || !b.dataset.cal) return;
        if (b.dataset.cal === 'min' || b.dataset.cal === 'max') { cal.min = b.dataset.cal === 'min'; refresh(); placeHint(); PP.board.redraw(); return; }
        const a = b.dataset.cal, p = PP.grid.params(), at = calAnchorTile();
        if (a === 'half' || a === 'dbl') { calScale(a === 'dbl' ? 2 : 0.5); return; }
        if (a === 'restart') { calReset(1); refresh(); }
        else if (a === 'tune') { calReset('tune'); refresh(); }
        else if (a === 'crop') startCrop();
        else if (a === 'done') calDone();
        else if (a === 'auto') {
          // reuse the detection of this screenshot if there is one (same result, no wait)
          const det = lastDetectImg === img && lastDetect && lastDetect.ok ? lastDetect : runDetect();
          if (det) { applyDetected(det); calReset('auto'); commit(); toast('Grid reset to the automatic detection'); }
          else toast('No grid detected – please adjust it by hand');
        }
        else if (a === 'fg' || a === 'fm') { cal.fingers = a === 'fg' ? 'grid' : 'map'; refresh(); }
        else if (a === 'anchor') { cal.pick = !cal.pick; refresh(); }
        else if (a === 'anchor0') { cal.anchor = null; cal.pick = false; refresh(); PP.board.redraw(); }
        else if (a === 'w-' || a === 'w+') { PP.grid.setParams(p.w * (a === 'w+' ? 1.002 : 1 / 1.002), p.ratio, 0, at.c, at.r); commit(); }
        else if (a === 'r0') { PP.grid.setParams(p.w, RATIO, 0, at.c, at.r); commit(); }
      };
      el.oninput = ev => {
        const id = ev.target.id; if (id !== 'calWR' && id !== 'calRR') return;
        const p = PP.grid.params(), at = calAnchorTile(), v = +ev.target.value;
        if (id === 'calWR') { PP.grid.setParams(v, p.ratio, 0, at.c, at.r); $('#calW').textContent = fmt(v, 1) + ' px'; }
        else { PP.grid.setParams(p.w, v, 0, at.c, at.r); $('#calR').textContent = fmt(v, 3); }
        save(); PP.board.redraw();
      };
    },
    onExit() { calReset('tune'); save(); },
  });

  // ---------------------------------------------------------------- board loading
  // clears everything that belongs to a screenshot (keeps owned techs, stars/income and unknown extra fields)
  function clearBoardItems(all) {
    const st = S(), b = st.build;
    st.units = []; st.cities = []; st.marks = [];
    st.combat = { attackers: [], targets: [] };
    st.tiles = {};
    st.market = Object.assign({}, st.market || {}, { region: null });
    b.placements = []; b.rewards = {}; b.unitCounts = {}; b.planned = [];
    if (all) b.owned = [];
  }
  // header OCR (stars / income / turn) in the background; ignored if another image was loaded meanwhile
  let ocrToken = 0, lastOcr = null;
  function startOcr(im) {
    if (!PP.vision || !PP.vision.readHeader) return Promise.resolve(null);
    const tok = ++ocrToken;
    return PP.vision.readHeader(im).then(r => {
      lastOcr = r;
      if (!r || tok !== ocrToken || img !== im) return r;
      const b = S().build, ok = v => Number.isFinite(v) && v >= 0 && v < 1000, parts = [];
      if (ok(r.stars)) { b.stars = r.stars; parts.push('★ ' + r.stars); }
      if (ok(r.income)) { b.income = r.income; parts.push('+' + r.income + ' per turn'); }
      if (ok(r.turn)) S().ui.turn = r.turn;
      if (parts.length) { commit(); toast(parts.join(' · ') + ' taken from the screenshot', 3500); }
      return r;
    }).catch(() => null);
  }
  // Upscale with high-quality smoothing, then unsharp-mask, so zooming in looks crisper.
  // Capped at ~8 MP to stay light on phones; can't add detail the screenshot doesn't have.
  // The sharpening runs in a Web Worker and only when the user first zooms in: done on the main thread at
  // start-up it froze the app for ~0.6 s (4× slower phones: much more).
  const HI_WORKER_SRC = `self.onmessage = function (e) {
    var W = e.data.W, H = e.data.H, amount = e.data.amount, d = new Uint8ClampedArray(e.data.buf), n = W * H;
    var tmp = new Float32Array(n * 3), blur = new Float32Array(n * 3), xx, yy, k;
    for (yy = 0; yy < H; yy++) { var row = yy * W;
      for (xx = 0; xx < W; xx++) { var a = row + Math.max(0, xx - 1), b = row + xx, c = row + Math.min(W - 1, xx + 1);
        for (k = 0; k < 3; k++) tmp[b * 3 + k] = (d[a * 4 + k] + d[b * 4 + k] + d[c * 4 + k]) / 3; } }
    for (yy = 0; yy < H; yy++) { var up = Math.max(0, yy - 1) * W, mid = yy * W, dn = Math.min(H - 1, yy + 1) * W;
      for (xx = 0; xx < W; xx++) for (k = 0; k < 3; k++)
        blur[(mid + xx) * 3 + k] = (tmp[(up + xx) * 3 + k] + tmp[(mid + xx) * 3 + k] + tmp[(dn + xx) * 3 + k]) / 3; }
    for (var i = 0; i < n; i++) for (k = 0; k < 3; k++) { var o = d[i * 4 + k]; d[i * 4 + k] = o + amount * (o - blur[i * 3 + k]); }
    self.postMessage({ buf: d.buffer }, [d.buffer]);
  };`;
  let hiWorker = null, hiBusy = null, hiTimer = 0;
  function hiWorkerGet() {
    if (hiWorker !== null) return hiWorker;
    try { hiWorker = new Worker(URL.createObjectURL(new Blob([HI_WORKER_SRC], { type: 'text/javascript' }))); }
    catch (e) { hiWorker = false; } // no workers → simply no sharpened copy (never block the UI for it)
    return hiWorker;
  }
  // called from draw(): start the sharpened copy once the user zooms past 1:1 and the gesture has settled
  function wantHiRes() {
    if (!img || hiRes && hiRes.src === img || hiBusy === img || hiTimer) return;
    // schedule once (draw() runs every frame while animations play, so don't keep re-arming the timer)
    hiTimer = setTimeout(() => { hiTimer = 0; buildHiRes(img); }, 350);
  }
  function buildHiRes(src) {
    if (!src || src !== img || hiBusy === src || (hiRes && hiRes.src === src)) return;
    const wk = hiWorkerGet(); if (!wk) return;
    try {
      const w = src.naturalWidth, h = src.naturalHeight;
      const f = Math.min(3, Math.sqrt(6e6 / (w * h)));
      if (f < 1.4) return;
      const W = Math.round(w * f), H = Math.round(h * f);
      const c = document.createElement('canvas'); c.width = W; c.height = H;
      const x = c.getContext('2d', { willReadFrequently: true });
      x.imageSmoothingEnabled = true; x.imageSmoothingQuality = 'high';
      x.drawImage(src, 0, 0, W, H);
      const id = x.getImageData(0, 0, W, H);
      hiBusy = src;
      const onMsg = e => {
        wk.removeEventListener('message', onMsg);
        hiBusy = null;
        if (img !== src) return;
        try { x.putImageData(new ImageData(new Uint8ClampedArray(e.data.buf), W, H), 0, 0); hiRes = { canvas: c, src }; PP.board.redraw(); }
        catch (err) { hiRes = null; }
      };
      wk.addEventListener('message', onMsg);
      wk.postMessage({ buf: id.data.buffer, W, H, amount: 0.9 }, [id.data.buffer]);
    } catch (e) { hiBusy = null; hiRes = null; }
  }
  // resolves { det } after the grid detection ran (fresh) or after the image is shown (restore)
  function loadImageBlob(blob, fresh) {
    return new Promise(resolve => {
      const url = URL.createObjectURL(blob), im = new Image();
      im.onload = () => {
        if (fresh) setTimeout(clearUndo, 0);
        if (imgUrl) URL.revokeObjectURL(imgUrl);
        img = im; imgUrl = url; pix = null; hiRes = null;
        const st = S();
        st.board = 'image';
        if (!fresh) { needFit = true; fit(); commit(); resolve({ det: null }); return; }
        storeImg(blob);
        const w = im.naturalWidth / 7, h = RATIO * w;
        st.grid = { ox: im.naturalWidth / 2, oy: im.naturalHeight / 2, ux: w / 2, uy: h / 2, vx: -w / 2, vy: h / 2 };
        needFit = true; fit();
        commit();
        // let the image paint first, then detect (≈ 0.1 s)
        setTimeout(() => {
          if (img !== im) { resolve({ det: null }); return; }
          const det = runDetect();
          afterCal = firstTool() === 'idle' ? null : startPref() || (registry.units ? 'units' : firstTool());
          if (det) enterCal('auto');
          else { enterCal(1); toast('Grid not detected automatically – please tap two tiles', 3500); }
          commit();
          resolve({ det: lastDetect, ocr: startOcr(im) });
        }, 30);
      };
      im.onerror = () => {
        URL.revokeObjectURL(url);
        toast('Image could not be loaded');
        if (!fresh) { S().board = null; commit(); }
        resolve(null);
      };
      im.src = url;
    });
  }
  // ---------------------------------------------------------------- v39 update a screenshot, keep the marks
  // A newer screenshot of the same game (more map visible, zoomed or moved) is laid over the old one, half
  // transparent: drag it, make it bigger / smaller (two fingers, ± buttons) until it sits exactly on the old one, then
  // ✓ – the app takes the whole new screenshot and the grid is carried over through that placement, so every mark
  // stays on its tile (tile numbers don't change). Start placement: grid detection on the new picture + comparing the
  // tiles of both pictures (RGB on a 10 × 10 lattice, median over tiles; simulated updates: 6/6 right).
  // al = { img, blob, url, s, tx, ty, alpha, mode } – the new picture drawn at old-image coords: X_old = t + s · X_new
  function tileDescs(P, g) {
    const out = new Map(); if (!P || !g) return out;
    const w = Math.hypot(g.ux - g.vx, g.uy - g.vy), h = Math.abs(g.uy + g.vy), det = g.ux * g.vy - g.vx * g.uy || 1e-9, N = 10;
    const cs = [], rs = [];
    [[0, 0], [P.w, 0], [0, P.h], [P.w, P.h]].forEach(([x, y]) => { const dx = x - g.ox, dy = y - g.oy; cs.push((dx * g.vy - g.vx * dy) / det); rs.push((g.ux * dy - g.uy * dx) / det); });
    for (let c = Math.floor(Math.min(...cs)) - 1; c <= Math.ceil(Math.max(...cs)) + 1; c++) for (let r = Math.floor(Math.min(...rs)) - 1; r <= Math.ceil(Math.max(...rs)) + 1; r++) {
      const x = g.ox + c * g.ux + r * g.vx, y = g.oy + c * g.uy + r * g.vy;
      if (!(x > 0.5 * w && x < P.w - 0.5 * w && y > 0.5 * h && y < P.h - 0.5 * h && y > 0.07 * P.h && y < 0.88 * P.h)) continue; // not cut off, not under the game UI
      const f = new Float32Array(N * N * 3); let k = 0;
      for (let a = 0; a < N; a++) for (let b = 0; b < N; b++) {
        const p = (b + 0.5) / N - 0.5, q = (a + 0.5) / N - 0.5;
        const xx = Math.trunc(x + (p - q) * w / 2 * 0.75), yy = Math.trunc(y + (p + q) * h / 2 * 0.75), j = (yy * P.w + xx) * 4;
        f[k++] = P.data[j]; f[k++] = P.data[j + 1]; f[k++] = P.data[j + 2];
      }
      // tiles without structure (black space, flat colour) match everywhere – leave them out
      let m = 0, m2 = 0; for (let i = 0; i < f.length; i++) { m += f[i]; m2 += f[i] * f[i]; }
      m /= f.length; if (Math.sqrt(Math.max(0, m2 / f.length - m * m)) < 14 || m < 30) continue;
      out.set(c + ',' + r, f);
    }
    return out;
  }
  function alignDescs(A, B, R) {
    R = R || 30; const res = [], keys = [...A.keys()].map(k => k.split(',').map(Number));
    const minN = Math.max(10, Math.round(0.25 * Math.min(A.size, B.size))); // a real update overlaps a good part
    for (let dc = -R; dc <= R; dc++) for (let dr = -R; dr <= R; dr++) {
      const ds = [];
      for (const [c, r] of keys) {
        const b = B.get((c + dc) + ',' + (r + dr)); if (!b) continue;
        const a = A.get(c + ',' + r); let s2 = 0; for (let i = 0; i < a.length; i++) s2 += Math.abs(a[i] - b[i]);
        ds.push(s2 / a.length);
      }
      if (ds.length < minN) continue;
      ds.sort((p, q) => p - q);
      res.push({ d: ds[ds.length >> 1], dc, dr, n: ds.length }); // median: moved units / new buildings don't matter
    }
    return res.sort((p, q) => p.d - q.d);
  }
  function hasMarks() {
    const st = S(), m = st.market || {}, b = st.build || {};
    return Object.values(st.tiles || {}).some(t => t && t.src !== 'auto') || (m.cities || []).length || (st.units || []).some(u => u && u.src !== 'auto') ||
      (st.notes || []).some(n => n && Number.isFinite(n.c)) || (b.placements || []).length || (st.marks || []).length;
  }
  let al = null;
  function newPixels(im) {
    const c = document.createElement('canvas'); c.width = im.naturalWidth; c.height = im.naturalHeight;
    const x = c.getContext('2d', { willReadFrequently: true }); x.drawImage(im, 0, 0);
    return { w: c.width, h: c.height, data: x.getImageData(0, 0, c.width, c.height).data };
  }
  // best first placement of the new picture over the old one
  function autoPlace(im) {
    const g = S().grid, wOld = Math.hypot(g.ux - g.vx, g.uy - g.vy);
    let place = null;
    try {
      const det = PP.vision && PP.vision.detectGrid ? PP.vision.detectGrid(im) : null;
      if (det && det.ok && det.w > 8) {
        const w = det.w, h = RATIO * w, gN = { ux: w / 2, uy: h / 2, vx: -w / 2, vy: h / 2, ox: det.cx, oy: det.cy };
        const res = alignDescs(tileDescs(imagePixels(), g), tileDescs(newPixels(im), gN));
        if (res.length) {
          const s = wOld / w, b = res[0], nx = gN.ox + b.dc * gN.ux + b.dr * gN.vx, ny = gN.oy + b.dc * gN.uy + b.dr * gN.vy;
          place = { s, tx: g.ox - s * nx, ty: g.oy - s * ny, sure: res.length < 2 || res[1].d >= 1.08 * res[0].d, ratio: res.length > 1 ? +(res[1].d / Math.max(1e-6, res[0].d)).toFixed(2) : null };
        } else place = { s: wOld / w, sure: false };
      }
    } catch (e) { console.warn('autoPlace failed', e); }
    if (!place) place = { s: 1, sure: false };
    if (place.tx == null) { // centre it on the old picture
      const W = img.naturalWidth, H = img.naturalHeight;
      place.tx = (W - im.naturalWidth * place.s) / 2; place.ty = (H - im.naturalHeight * place.s) / 2;
    }
    return place;
  }
  function startAlign(file) {
    const url = URL.createObjectURL(file), im = new Image();
    im.onload = () => {
      const p = autoPlace(im);
      al = { img: im, blob: file, url, s: p.s, tx: p.tx, ty: p.ty, alpha: 0.55, sure: p.sure, ratio: p.ratio, back: PP.modes.current };
      PP.modes.set('align');
      // show the whole area of both pictures
      needFit = true; fit();
    };
    im.onerror = () => { URL.revokeObjectURL(url); toast('Image could not be loaded'); };
    im.src = url;
  }
  function endAlign(take) {
    const a = al; if (!a) return;
    al = null;
    if (!take) { URL.revokeObjectURL(a.url); PP.modes.set(a.back && registry[a.back] && TOOL_IDS.includes(a.back) ? a.back : firstTool()); toast('Update cancelled'); return; }
    // the grid in the new picture's pixels: X_new = (X_old − t) / s
    const g = S().grid, s = a.s;
    let G = { ox: (g.ox - a.tx) / s, oy: (g.oy - a.ty) / s, ux: g.ux / s, uy: g.uy / s, vx: g.vx / s, vy: g.vy / s };
    // snap onto the detected grid of the new picture (same tile numbers – the placement is good to a fraction of a tile)
    try {
      const w = Math.hypot(G.ux - G.vx, G.uy - G.vy), det = PP.vision.detectGrid(a.img, { wMin: w * 0.95, wMax: w * 1.05 });
      if (det && det.ok) {
        const W = det.w, h = RATIO * W, u = [W / 2, h / 2], v = [-W / 2, h / 2], dx = G.ox - det.cx, dy = G.oy - det.cy, dt = u[0] * v[1] - v[0] * u[1];
        const A = Math.round((dx * v[1] - v[0] * dy) / dt), B = Math.round((u[0] * dy - u[1] * dx) / dt);
        const sx = det.cx + A * u[0] + B * v[0], sy = det.cy + A * u[1] + B * v[1];
        // v52 (A3–A5): always snap – onto the tile whose diamond holds the placed origin (before: only within 0.3 tile, so a
        // placement 0.3 tile off by hand left the grid that far off, and from half a tile the whole plan sat one tile over)
        G = { ox: sx, oy: sy, ux: u[0], uy: u[1], vx: v[0], vy: v[1] };
      }
    } catch (e) { /* keep the placement */ }
    // v52 (A3–A5): then let the pictures decide the numbering – the tiles of the old and the new picture are compared for
    // the numbering as placed and up to 2 tiles beside it; a clearly better match wins (a placement by hand that is a
    // tile or two off is corrected, the plan stays on its tiles)
    try {
      const res = alignDescs(tileDescs(imagePixels(), g), tileDescs(newPixels(a.img), G), 2);
      const b = res[0], z = res.find(q => !q.dc && !q.dr);
      if (b && (b.dc || b.dr) && (!z || b.d < 0.8 * z.d)) {
        G = Object.assign({}, G, { ox: G.ox + b.dc * G.ux + b.dr * G.vx, oy: G.oy + b.dc * G.uy + b.dr * G.vy });
        console.log('update: numbering corrected by', b.dc, b.dr);
      }
    } catch (e) { /* keep it */ }
    // adopt the new picture
    if (imgUrl) URL.revokeObjectURL(imgUrl);
    img = a.img; imgUrl = a.url; pix = null; hiRes = null;
    const st = S(); st.board = 'image'; st.grid = G;
    storeImg(a.blob);
    setTimeout(clearUndo, 0);
    needFit = true; fit();
    PP.modes.set(a.back && registry[a.back] && TOOL_IDS.includes(a.back) ? a.back : firstTool());
    commit();
    startOcr(img);
    toast('Screenshot updated – your marks are kept', 3000);
  }
  PP.modes.register('align', {
    label: 'Update screenshot',
    panelPlace: 'float',
    hint: () => (al && al.fingers === 'map' ? 'Drag / pinch: move & zoom the map to check' : 'Drag the new screenshot onto the old one · two fingers: bigger / smaller'),
    wantsDrag() { return !!al && al.fingers !== 'map'; },
    wantsPinch() { return !!al && al.fingers !== 'map'; },
    onDrag(phase, t) {
      if (!al) return;
      if (phase === 'start') al.drag = { tx: al.tx, ty: al.ty, x: t.x, y: t.y };
      else if (!al.drag) return;
      else if (phase === 'move') { al.tx = al.drag.tx + (t.x - al.drag.x); al.ty = al.drag.ty + (t.y - al.drag.y); PP.board.redraw(); }
      else if (phase === 'end') al.drag = null;
      else { al.tx = al.drag.tx; al.ty = al.drag.ty; al.drag = null; PP.board.redraw(); }
    },
    // the point of the new picture under the start midpoint stays under the fingers
    onPinch(phase, q) {
      if (!al) return;
      if (phase === 'start') { al.pinch = { s: al.s, tx: al.tx, ty: al.ty }; return; }
      const z = al.pinch; if (!z) return;
      if (phase === 'move') {
        const s = clamp(z.s * q.f, 0.1, 10), X = (q.p0.x - z.tx) / z.s, Y = (q.p0.y - z.ty) / z.s;
        al.s = s; al.tx = q.p.x - s * X; al.ty = q.p.y - s * Y; PP.board.redraw(); refresh();
      } else if (phase === 'end') al.pinch = null;
      else { Object.assign(al, { s: z.s, tx: z.tx, ty: z.ty }); al.pinch = null; PP.board.redraw(); }
    },
    drawOver(c) {
      if (!al) return;
      const p = toScreen(al.tx, al.ty), k = view.s * al.s;
      c.save(); c.globalAlpha = al.alpha; c.imageSmoothingQuality = 'high';
      c.drawImage(al.img, p.x, p.y, al.img.naturalWidth * k, al.img.naturalHeight * k);
      c.globalAlpha = 1; c.lineWidth = 2; c.strokeStyle = '#4cc9f0'; c.setLineDash([6, 4]);
      c.strokeRect(p.x, p.y, al.img.naturalWidth * k, al.img.naturalHeight * k); c.restore();
    },
    renderPanel(el) {
      if (!al) { el.innerHTML = ''; return; }
      // collapsed (default): only ✓ Fits and a handle to open the options – the pictures get the screen
      if (!al.open) {
        el.innerHTML = `<div class="almove">${padHtml()}<div class="btnrow big" style="margin-top:0;flex:1;flex-direction:column"><button data-al="open" style="padding:9px 12px">⌃ Options</button>` +
          `<button class="primary" data-al="ok">✓ Fits – use the new screenshot</button></div></div>`;
      } else el.innerHTML = `<div class="btnrow" style="margin-top:0"><button data-al="open">⌄ Hide options</button></div><div class="calok"${al.sure ? '' : ' style="background:rgba(255,170,0,.14)"'}><b>${al.sure ? 'New screenshot laid over the old one – check it' : 'Please lay the new screenshot onto the old one'}</b></div>
        <div class="lbl">Fingers move:</div>
        <div class="btnrow"><button data-al="f" data-v="shot" class="${al.fingers !== 'map' ? 'primary' : ''}">🖼️ New screenshot</button><button data-al="f" data-v="map" class="${al.fingers === 'map' ? 'primary' : ''}">🗺️ Map (zoom to check)</button></div>
        <div class="lbl">Move the new screenshot a little:</div>
        <div class="almove">${padHtml()}</div>
        <div class="lbl">Size: ${Math.round(al.s * 100)} %</div>
        <div class="btnrow"><button data-al="s" data-v="0.95">−5 %</button><button data-al="s" data-v="0.99">−1 %</button><button data-al="s" data-v="1.01">+1 %</button><button data-al="s" data-v="1.05">+5 %</button></div>
        <div class="lbl">See more of: old ← → new</div>
        <input type="range" id="alA" min="0.1" max="0.9" step="0.05" value="${al.alpha}" style="width:100%">
        <div class="btnrow big"><button data-al="cancel">Cancel</button><button class="primary" data-al="ok">✓ Fits – use the new screenshot</button></div>`;
      el.onclick = ev => {
        const b = ev.target.closest('button[data-al]'); if (!b || !al) return;
        const a = b.dataset.al;
        if (a === 'ok') { endAlign(true); return; }
        if (a === 'cancel') { endAlign(false); return; }
        if (a === 'f') { al.fingers = b.dataset.v; refresh(); return; }
        if (a === 'open') { al.open = !al.open; refresh(); placeHint(); return; }
        if (a === 's') {
          // scale around the centre of the visible map
          const f = +b.dataset.v, c = toImage(cw / 2, ch / 2), X = (c.x - al.tx) / al.s, Y = (c.y - al.ty) / al.s;
          al.s = clamp(al.s * f, 0.1, 10); al.tx = c.x - al.s * X; al.ty = c.y - al.s * Y; PP.board.redraw(); refresh();
        }
      };
      el.oninput = ev => { if (ev.target.id === 'alA' && al) { al.alpha = +ev.target.value; PP.board.redraw(); } };
      const pad = el.querySelector('.dpad');
      if (pad) bindPad(pad, (dx, dy) => { if (al) { al.tx += dx; al.ty += dy; } }, () => {});
    },
  });
  // ---------------------------------------------------------------- v53 crop the screenshot (tester: "only the part I need")
  // Drag the corners (or the frame) to keep a part of the picture; ✓ cuts it out. The grid moves with the picture
  // (X_new = X_old − x0), so every mark stays on its tile – like "Update screenshot".
  let cr = null; // { x0, y0, x1, y1, back, drag }
  function startCrop() {
    if (!img || S().board !== 'image') return;
    cr = { x0: 0, y0: 0, x1: img.naturalWidth, y1: img.naturalHeight, back: PP.modes.current };
    PP.modes.set('crop'); needFit = true; fit();
  }
  function endCrop(take) {
    const c0 = cr; if (!c0) return;
    cr = null;
    const back = () => PP.modes.set(c0.back && registry[c0.back] ? c0.back : firstTool());
    const x0 = Math.max(0, Math.round(Math.min(c0.x0, c0.x1))), y0 = Math.max(0, Math.round(Math.min(c0.y0, c0.y1)));
    const x1 = Math.min(img.naturalWidth, Math.round(Math.max(c0.x0, c0.x1))), y1 = Math.min(img.naturalHeight, Math.round(Math.max(c0.y0, c0.y1)));
    if (!take || (x0 === 0 && y0 === 0 && x1 === img.naturalWidth && y1 === img.naturalHeight)) { back(); PP.board.redraw(); return; }
    if (x1 - x0 < 40 || y1 - y0 < 40) { back(); toast('That part is too small'); return; }
    const cv = document.createElement('canvas'); cv.width = x1 - x0; cv.height = y1 - y0;
    cv.getContext('2d').drawImage(img, x0, y0, cv.width, cv.height, 0, 0, cv.width, cv.height);
    cv.toBlob(blob => {
      if (!blob) { back(); toast('Could not crop the picture'); return; }
      const url = URL.createObjectURL(blob), im = new Image();
      im.onload = () => {
        if (imgUrl) URL.revokeObjectURL(imgUrl);
        img = im; imgUrl = url; pix = null; hiRes = null;
        const g = S().grid; if (g) { g.ox -= x0; g.oy -= y0; }
        storeImg(blob);
        setTimeout(clearUndo, 0);
        needFit = true; fit(); back(); commit();
        toast('Screenshot cropped – your marks are kept', 2500);
      };
      im.onerror = () => { URL.revokeObjectURL(url); back(); toast('Could not crop the picture'); };
      im.src = url;
    }, 'image/png');
  }
  PP.modes.register('crop', {
    label: 'Crop screenshot',
    panelPlace: 'float',
    hint: () => 'Drag the corners – only the part inside is kept',
    wantsDrag() { return !!cr; },
    onDrag(phase, t) {
      if (!cr) return;
      const W = img.naturalWidth, H = img.naturalHeight, cx = v => clamp(v, 0, W), cy = v => clamp(v, 0, H);
      if (phase === 'start') {
        const R = 34 / view.s, near = (x, y) => Math.hypot(t.x - x, t.y - y) <= R;
        const hx = near(cr.x0, cr.y0) ? ['x0', 'y0'] : near(cr.x1, cr.y0) ? ['x1', 'y0'] : near(cr.x0, cr.y1) ? ['x0', 'y1'] : near(cr.x1, cr.y1) ? ['x1', 'y1'] : null;
        const inside = t.x > Math.min(cr.x0, cr.x1) && t.x < Math.max(cr.x0, cr.x1) && t.y > Math.min(cr.y0, cr.y1) && t.y < Math.max(cr.y0, cr.y1);
        cr.drag = { hx, move: !hx && inside, x: t.x, y: t.y, r: { x0: cr.x0, y0: cr.y0, x1: cr.x1, y1: cr.y1 } };
        if (!hx && !inside) { cr.x0 = cr.x1 = cx(t.x); cr.y0 = cr.y1 = cy(t.y); cr.drag.hx = ['x1', 'y1']; } // outside: draw a new frame
        return;
      }
      const d = cr.drag; if (!d) return;
      if (phase === 'cancel') { Object.assign(cr, d.r); cr.drag = null; PP.board.redraw(); return; }
      if (d.hx) { cr[d.hx[0]] = cx(t.x); cr[d.hx[1]] = cy(t.y); }
      else if (d.move) {
        const w = d.r.x1 - d.r.x0, h = d.r.y1 - d.r.y0, nx = clamp(d.r.x0 + t.x - d.x, Math.min(0, -w), W - Math.max(w, 0)), ny = clamp(d.r.y0 + t.y - d.y, Math.min(0, -h), H - Math.max(h, 0));
        cr.x0 = nx; cr.x1 = nx + w; cr.y0 = ny; cr.y1 = ny + h;
      }
      if (phase === 'end') cr.drag = null;
      PP.board.redraw();
    },
    drawOver(c) {
      if (!cr || !img) return;
      const a = toScreen(Math.min(cr.x0, cr.x1), Math.min(cr.y0, cr.y1)), b = toScreen(Math.max(cr.x0, cr.x1), Math.max(cr.y0, cr.y1));
      const i0 = toScreen(0, 0), i1 = toScreen(img.naturalWidth, img.naturalHeight);
      c.save();
      c.beginPath(); c.rect(i0.x, i0.y, i1.x - i0.x, i1.y - i0.y); c.rect(a.x, a.y, b.x - a.x, b.y - a.y);
      c.fillStyle = 'rgba(6,10,22,.62)'; c.fill('evenodd');
      c.lineWidth = 2; c.strokeStyle = '#fff'; c.strokeRect(a.x, a.y, b.x - a.x, b.y - a.y);
      c.lineWidth = 5; c.lineCap = 'round'; c.strokeStyle = '#4cc9f0';
      const L = Math.min(22, Math.abs(b.x - a.x) / 3, Math.abs(b.y - a.y) / 3);
      [[a.x, a.y, 1, 1], [b.x, a.y, -1, 1], [a.x, b.y, 1, -1], [b.x, b.y, -1, -1]].forEach(([x, y, sx, sy]) => {
        c.beginPath(); c.moveTo(x + sx * L, y); c.lineTo(x, y); c.lineTo(x, y + sy * L); c.stroke();
      });
      c.restore();
    },
    renderPanel(el) {
      if (!cr) { el.innerHTML = ''; return; }
      el.innerHTML = `<div class="calok"><b>✂️ Crop the screenshot</b></div><p class="muted small" style="margin:6px 2px">Drag the corners or the frame. Drag outside it to draw a new one. Your marks stay on their tiles.</p>
        <div class="btnrow big"><button data-cr="all">Whole picture</button><button data-cr="cancel">Cancel</button><button class="primary" data-cr="ok">✓ Crop</button></div>`;
      el.onclick = ev => {
        const b = ev.target.closest('button[data-cr]'); if (!b || !cr) return;
        if (b.dataset.cr === 'ok') endCrop(true);
        else if (b.dataset.cr === 'cancel') endCrop(false);
        else { Object.assign(cr, { x0: 0, y0: 0, x1: img.naturalWidth, y1: img.naturalHeight }); PP.board.redraw(); }
      };
    },
  });
  function newScreenshot(file, force) {
    if (!file || (!force && !(file.type || '').startsWith('image/'))) { if (file) toast('Please choose an image file'); return Promise.resolve(null); }
    if (S().board === 'image' && img && hasMarks()) {
      // v52 (tester): a new game asks whether the saved plans of the old one stay
      const nPlans = S().market && Array.isArray(S().market.plans) ? S().market.plans.length : 0;
      return new Promise(resolve => {
        PP.ui.openSheet(`<div class="sheethead"><b>New screenshot</b><button class="x" data-m="x" aria-label="Close">✕</button></div>
          <div class="menu"><button data-m="upd">🔄 Update this game <span>keep my marks</span></button>
          ${nPlans ? `<button data-m="new">🆕 New game, delete the saved plans <span>start over (${nPlans} saved plan${nPlans > 1 ? 's' : ''})</span></button>
          <button data-m="newkeep">🆕 New game, keep the saved plans <span>to look at them again</span></button>` : '<button data-m="new">🆕 New game <span>start over</span></button>'}</div>
`,
        (ev, b) => {
          if (!b) return;
          const m = b.dataset.m; PP.ui.closeSheet();
          if (m === 'upd') { startAlign(file); resolve(null); } else if (m === 'new' || m === 'newkeep') { clearBoardItems(); if (m === 'new' && S().market) S().market.plans = []; resolve(loadImageBlob(file, true)); }
          else resolve(null);
        });
      });
    }
    clearBoardItems(); // coins, marks, tiles, plans belong to the old picture
    return loadImageBlob(file, true);
  }
  function setBlank() {
    const st = S();
    if (st.board === 'image' && !PP.ui.confirm('Remove the screenshot and use a blank board?')) return;
    if (st.board === 'image') clearBoardItems();
    img = null; imgBlobNow = null; pix = null; hiRes = null; ocrToken++; st.board = 'blank'; st.grid = Object.assign({}, DEFAULT_GRID);
    needFit = true; fit();
    st.ui.drawerOpen = true;
    const lt = takeLinkTool();
    if (lt) PP.modes.set(lt);
    else if (PP.modes.current === 'calibrate' || !TOOL_IDS.includes(PP.modes.current)) PP.modes.set(firstTool());
    commit();
  }

  // ---------------------------------------------------------------- menu
  // v49: the menu shows what you need often (Games, New screenshot); the rest sits in two sub-pages with a back button
  let tipTab = 'start';
  function openMenu(page) {
    const st = S(), dis = st.board ? '' : 'disabled';
    const head = (title, back) => `<div class="sheethead">${back ? '<button class="back" data-m="back" aria-label="Back">‹</button>' : ''}<b>${title}</b><button class="x" data-m="close" aria-label="Close">✕</button></div>`;
    let html;
    if (page === 'settings') {
      html = head('Settings', true) + `
      <h4 class="menuh">Map</h4>
      <div class="menu">
        <button data-m="calib" ${dis}>📐 Adjust grid</button>
        <button data-m="grid" ${dis}>#️⃣ Show grid <span>${st.ui.showGrid ? 'On' : 'Off'}</span></button>
        <button data-m="fit" ${dis}>⤢ Show whole image</button>
      </div>
      <h4 class="menuh">App</h4>
      <div class="menu">
        <button data-m="start">▶️ Open first <span>${esc((TOOLS.find(t => t.id === startPref()) || { label: 'Last used' }).label)}</span></button>
        ${PP.ai && PP.ai.openSettings && PP.ai.enabled() ? `<button data-m="ai">🤖 AI detection <span>${PP.ai.hasKey && PP.ai.hasKey() ? 'Key ✓' : 'off'}</span></button>` : ''}
        ${PP.contrib ? `<button data-m="contrib">🧠 Help improve detection <span>${PP.contrib.status() === 'yes' ? 'On' : 'Off'}</span></button>` : ''}
      </div>
      <h4 class="menuh">This game</h4>
      <div class="menu"><button data-m="clear" class="danger">🗑️ Clear everything</button></div>`;
    } else if (page === 'tips') {
      // v52 (tester E7, user): tips in tabs – one short line each, big enough to read at a glance
      const TIPS = {
        start: ['Start', [['📸', 'Whole empire', 'All your cities on one screenshot.'], ['📐', 'Grid off?', 'Menu → Settings → Adjust grid.'], ['🗂️', 'Several games', 'Menu → Games – each keeps its own plans.']]],
        cities: ['① Cities', [['✅', 'Select all', 'Takes every city that was found.'], ['👆', 'Add or remove', 'Tap a city.'], ['✏️', 'City has grown', 'Edit city borders.']]],
        here: ['② Tiles', [['❓', 'Check the ?', 'Check one by one – the plan needs the right tiles.'], ['🖌️', 'Wrong tile', 'Paint it with a brush – your marks win.'], ['🧍', 'Unit on a tile', 'Mark it with the Unit brush.']]],
        plan: ['③ Plan', [['🔢', 'Numbers', 'The build order.'], ['✓', 'Built', 'Tick it on the map bar while you play.'], ['🟨', 'Golden frame', 'This Market group is finished.'], ['🔧', 'No tech yet', 'Uncheck the workshop.'], ['🌱', 'Border Growth', 'Check if growing a city pays.'], ['📌', 'Compare', 'Save a plan, change options, compare.'], ['👁️', 'Filters', 'Change only the view, never the plan.'], ['⭐', 'Cost plan', 'Sends the open steps to Costs.'], ['🗺️', 'ROI map', 'Green pays back fast, red slowly.'], ['🦄', 'Elyrion', 'Turn it on under Allowed actions.']]],
      };
      if (!TIPS[tipTab]) tipTab = 'start';
      html = head('💡 Tips', true) + '<div class="tips-tabs">' + Object.keys(TIPS).map(k => `<button data-m="tip:${k}" class="${k === tipTab ? 'on' : ''}" aria-pressed="${k === tipTab}">${TIPS[k][0]}</button>`).join('') + '</div>' +
        '<div class="tp-list">' + TIPS[tipTab][1].map(([ic, t, x]) => `<div class="tp-card"><span class="tp-ic">${ic}</span><div><b>${t}</b><span>${x}</span></div></div>`).join('') + '</div>';
    } else if (page === 'help') {
      html = head('Help &amp; info', true) + `
      <div class="menu">
        <button data-m="tips">💡 Tips <span>›</span></button>
        ${PP.tutorial ? '<button data-m="tut">📖 Tutorial</button>' : ''}
        <button data-m="privacy">🔒 Privacy</button>
      </div>
      <p class="note">Saved on this device · game values from the community wiki</p>
      <p class="note">Unofficial fan tool – not affiliated with or endorsed by Midjiwan AB. “The Battle of Polytopia” is a trademark of Midjiwan AB. All icons are original drawings.</p>`;
    } else {
      html = head('Menu', false) + `
      <div class="menu">
        <button data-m="games">🗂️ Games <span>${esc(curGameName() || 'Game 1')}</span></button>
        <button data-m="shot">🖼️ New screenshot</button>
        <button data-m="crop" ${st.board === 'image' ? '' : 'disabled'}>✂️ Crop screenshot</button>
        <button data-m="settings">⚙️ Settings <span>›</span></button>
        <button data-m="help">❓ Help &amp; info <span>›</span></button>
      </div>`;
    }
    PP.ui.openSheet(html, (ev, b) => {
      if (!b) return;
      const m = b.dataset.m;
      if (m === 'close') PP.ui.closeSheet();
      else if (m === 'back') openMenu(page === 'tips' ? 'help' : undefined);
      else if (m === 'tips') openMenu('tips');
      else if (m && m.indexOf('tip:') === 0) { tipTab = m.slice(4); openMenu('tips'); }
      else if (m === 'settings' || m === 'help') openMenu(m);
      else if (m === 'shot') { PP.ui.closeSheet(); $('#file').click(); }
      else if (m === 'games') openGames();
      else if (m === 'start') openStartPref();
      else if (m === 'calib') { PP.ui.closeSheet(); enterCal('tune'); }
      else if (m === 'crop') { PP.ui.closeSheet(); startCrop(); }
      else if (m === 'grid') { st.ui.showGrid = !st.ui.showGrid; commit(); openMenu('settings'); }
      else if (m === 'fit') { PP.ui.closeSheet(); fit(); }
      else if (m === 'ai') PP.ai.openSettings();
      else if (m === 'tut') PP.tutorial.open();
      else if (m === 'privacy') location.href = 'privacy.html';
      else if (m === 'contrib') { PP.ui.closeSheet(); PP.contrib.settings(); }
      else if (m === 'clear') {
        if (!PP.ui.confirm('Delete all units, drawings, tiles, plans and techs of this game?')) return;
        clearBoardItems(true); PP.ui.closeSheet(); commit(); toast('Everything cleared');
      }
    });
  }

  // ---------------------------------------------------------------- init
  function bindDom() {
    cv = $('#cv'); ctx = cv.getContext('2d'); stage = $('#stage');
    cv.addEventListener('pointerdown', onDown);
    cv.addEventListener('pointerdown', () => { if (hintSeen.t && !hintSeen.gone) { hintSeen.gone = true; const el = $('#hint'); if (el) el.hidden = true; } });
    const ma = $('#mapAct');
    if (ma) ma.addEventListener('click', e => { const m = curMode(); if (m && m.mapActClick) try { m.mapActClick(e); } catch (er) { reportError(er, 'mapAct'); } });
    cv.addEventListener('pointermove', onMove);
    cv.addEventListener('pointerup', onUp);
    cv.addEventListener('pointercancel', onUp);
    // safety nets for lost pointer-ups (finger lifted over an overlay, capture lost, Safari taking over the gesture)
    // capture lost mid-gesture → treat as cancel (never as a tap)
    cv.addEventListener('lostpointercapture', e => { if (pts.has(e.pointerId)) onUp({ type: 'pointercancel', pointerId: e.pointerId, clientX: e.clientX, clientY: e.clientY }); });
    window.addEventListener('pointerup', e => { if (pts.has(e.pointerId)) onUp(e); }, true);
    window.addEventListener('pointercancel', e => { if (pts.has(e.pointerId)) onUp(e); }, true);
    document.addEventListener('touchend', e => {
      if (e.touches && e.touches.length === 0) setTimeout(() => { if (pts.size) { pts.clear(); g = null; clearTimeout(lpTimer); PP.board.redraw(); } }, 80);
    }, { passive: true, capture: true });
    document.addEventListener('touchcancel', e => {
      if (e.touches && e.touches.length === 0) { pts.clear(); g = null; clearTimeout(lpTimer); }
    }, { passive: true, capture: true });
    cv.addEventListener('wheel', onWheel, { passive: false });
    cv.addEventListener('contextmenu', e => e.preventDefault());
    new ResizeObserver(resize).observe(stage);

    drawerEl = $('#drawer');
    $('#railTools').addEventListener('click', ev => { const b = ev.target.closest('[data-tool]'); if (b) railClick(b.dataset.tool); });
    $('#menuBtn').onclick = openMenu;
    $('#railFold').onclick = () => setRailMin(true);
    $('#railShow').onclick = () => setRailMin(false);
    try { if (localStorage.getItem('pp.railMin')) setRailMin(true); } catch (e) { /* private mode */ }
    // v52 (user): no "show whole image" button any more (pinch / scroll zooms)
    // v53 (user): a button in the header to choose a new screenshot (same as Menu → New screenshot)
    $('#shotBtn').onclick = () => $('#file').click();
    $('#undoBtn').onclick = () => { if (undo()) toast('Undone'); else toast('Nothing to undo'); };
    clearUndo();
    $('#budget').onclick = () => { if (registry.cost) railClick('cost'); };
    $('#gameBtn').onclick = () => openGames();
    $('#drawerClose').onclick = () => PP.drawer.close();
    bindDrawerTab($('#drawerTab'));
    bindSelHold($('#drawerBody'));
    if ($('#sheetGrip')) bindDrawerTab($('#sheetGrip'), true);
    // v8: expand/shrink button at the top-right edge of the bottom sheet (peek ↔ full)
    const xb = document.createElement('button');
    xb.id = 'sheetExpand'; xb.type = 'button';
    xb.onclick = () => setSheetFull(!S().ui.sheetFull);
    drawerEl.appendChild(xb);
    const sw = document.createElement('div');
    sw.id = 'sheetSwitch'; sw.hidden = true;
    sw.addEventListener('click', ev => {
      const b = ev.target.closest('[data-sw]'), m = curMode();
      if (b && m.sheetSwitch) { try { m.sheetSwitch.set(b.dataset.sw); } catch (e) { reportError(e, 'sheetSwitch'); } }
    });
    drawerEl.appendChild(sw);
    // v49: optional small button on the sheet's top edge next to More / Less: mode.sheetExtra() → html | '', mode.sheetExtraClick(ev)
    const sx = document.createElement('div');
    sx.id = 'sheetExtra'; sx.hidden = true;
    sx.addEventListener('click', ev => { const m = curMode(); if (m && m.sheetExtraClick) try { m.sheetExtraClick(ev); } catch (e) { reportError(e, 'sheetExtra'); } });
    drawerEl.appendChild(sx);
    let rsT = 0;
    window.addEventListener('resize', () => { clearTimeout(rsT); rsT = setTimeout(() => { fitSheet(); placeHint(); }, 60); });
    // v50: back from the background (tablets, home-screen app): iPadOS may have released the canvas memory and the visible
    // height settles late – the map stayed half black until a reload. Re-measure, re-create the canvas and redraw (now and
    // twice more while the viewport settles). Same after the page cache, focus and rotation.
    let wakeT = [];
    const wake = () => {
      wakeT.forEach(clearTimeout);
      wakeT = [0, 250, 800].map(t => setTimeout(() => {
        try {
          // the whole map was shown (not moved / zoomed since) and the stage changed size: fit it again; otherwise keep the
          // view – resize() re-creates the canvas, keeps the map centred and redraws
          const r = stage.getBoundingClientRect(), fitted = hiddenFitted || isFitted();
          if (r.width && r.height) { resize(); if (fitted && boardReady() && (Math.abs(r.width - fitView.w) > 2 || Math.abs(r.height - fitView.h) > 2)) fit(); }
          fitSheet(); placeHint();
        } catch (e) { reportError(e, 'wake'); }
      }, t));
    };
    // whether the whole map was shown, taken when the app goes to the background (on resume the size may already have changed)
    const isFitted = () => !!fitView && view.s === fitView.s && view.x === fitView.x && view.y === fitView.y;
    let hiddenFitted = false;
    document.addEventListener('visibilitychange', () => { if (document.hidden) hiddenFitted = isFitted(); else { wake(); setTimeout(() => { hiddenFitted = false; }, 1000); } });
    window.addEventListener('pageshow', wake);
    window.addEventListener('focus', wake);
    window.addEventListener('orientationchange', wake);
    // re-place hint + canvas after the drawer slid in/out or docked
    drawerEl.addEventListener('transitionend', () => { placeHint(); });
    $('#blankBtn').onclick = setBlank;
    $('#tutBtn').onclick = () => { if (PP.tutorial) PP.tutorial.open(); };
    $('#file').onchange = e => { const f = e.target.files[0]; e.target.value = ''; if (f) newScreenshot(f); };

    const sheet = $('#sheet');
    sheet.addEventListener('click', ev => {
      if (ev.target === sheet) { PP.ui.closeSheet(); return; }
      if (!sheetClick) return;
      const b = ev.target.closest('button');
      if (b && b.disabled) return;
      try { Object.defineProperty(ev, 'btn', { value: b }); Object.defineProperty(ev, 'dataset', { value: b ? b.dataset : {} }); } catch (e) { /* ignore */ }
      try { sheetClick(ev, b); } catch (e) { reportError(e, 'sheet'); }
    });
    const onSheetInput = ev => { if (sheetInput) try { sheetInput(ev); } catch (e) { reportError(e, 'sheet'); } };
    sheet.addEventListener('input', onSheetInput);
    sheet.addEventListener('change', onSheetInput);
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape') PP.ui.closeSheet();
      // Ctrl/Cmd+Z = undo (not while typing in a field)
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && (e.key === 'z' || e.key === 'Z') && !/^(INPUT|TEXTAREA|SELECT)$/.test((e.target && e.target.tagName) || '')) {
        e.preventDefault(); if (undo()) toast('Undone');
      }
    });

    document.addEventListener('paste', e => {
      const item = [...((e.clipboardData && e.clipboardData.items) || [])].find(i => i.type.startsWith('image/'));
      if (item) { e.preventDefault(); newScreenshot(item.getAsFile()); }
    });
    document.addEventListener('dragover', e => { e.preventDefault(); document.body.classList.add('drag'); });
    document.addEventListener('dragleave', e => { if (!e.relatedTarget) document.body.classList.remove('drag'); });
    document.addEventListener('drop', e => {
      e.preventDefault(); document.body.classList.remove('drag');
      const f = [...((e.dataTransfer && e.dataTransfer.files) || [])].find(x => x.type.startsWith('image/'));
      if (f) newScreenshot(f);
    });
  }

  // phone/tablet layout: tools at the bottom, panel as bottom sheet (see app.css)
  const SHEET_MIN = 72; // v49: lowest height the bottom sheet can be dragged to (the grip + a line stay visible)
  function isSheet() { return window.matchMedia('(max-width: 899px)').matches; }
  // drawer tab: tap = open/collapse, drag = resize (sideways on the side panel, up/down on the bottom sheet)
  // v54 (user): also the top edge of the phone sheet (#sheetGrip) resizes it; tap there = nothing
  function bindDrawerTab(tab, grip) {
    let d = null, raf = 0, wantH = 0;
    const applyH = () => { raf = 0; if (!d) return; S().ui.drawerH = wantH; drawerEl.style.setProperty('--dh', wantH + 'px'); };
    tab.addEventListener('pointerdown', e => {
      if (grip && !isSheet()) return;
      e.preventDefault();
      try { tab.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      const rb = drawerEl.getBoundingClientRect();
      d = { x: e.clientX, y: e.clientY, w: rb.width, h: rb.height, moved: false };
    });
    tab.addEventListener('pointermove', e => {
      if (!d) return;
      if (isSheet()) {
        const dy = e.clientY - d.y;
        if (!d.moved && Math.abs(dy) < 8) return;
        if (!S().ui.drawerOpen) return;
        d.moved = true;
        const main = $('main').getBoundingClientRect(), want = d.h - dy;
        // v8: with a peek part, dragging down to the bottom → peek, dragging up out of peek → full sheet
        // v49: the sheet keeps exactly the height it is dragged to ("free") – no snapping; More / Less still snap
        // v54 (user): smoother – one height update per frame
        wantH = Math.round(clamp(want, SHEET_MIN, main.height - 60 - 70 - (sizeOk(2) ? 0 : 40)));
        if (!drawerEl.classList.contains('resizing')) drawerEl.classList.add('resizing');
        if (!S().ui.sheetFull || !S().ui.sheetFree) { S().ui.sheetFull = true; S().ui.sheetFree = true; S().ui.drawerH = wantH; drawerEl.style.setProperty('--dh', wantH + 'px'); fitSheet(); }
        else if (!raf) raf = requestAnimationFrame(applyH);
        return;
      }
      const dx = e.clientX - d.x;
      if (!d.moved && Math.abs(dx) < 8) return;
      if (!S().ui.drawerOpen) return;
      d.moved = true;
      const main = $('main').getBoundingClientRect(), maxW = Math.max(220, Math.min(560, main.width - 110));
      const w = Math.round(clamp(d.w - dx, 200, maxW));
      S().ui.drawerW = w; drawerEl.style.setProperty('--dw', w + 'px'); drawerEl.classList.add('resizing');
    });
    const up = () => {
      if (!d) return;
      if (raf) { cancelAnimationFrame(raf); raf = 0; applyH(); }
      const moved = d.moved; d = null; drawerEl.classList.remove('resizing');
      if (moved && isSheet()) {
        // v54: let go near the medium or the large size → it settles there (short animation)
        const h = S().ui.drawerH, ph = parseFloat(drawerEl.style.getPropertyValue('--ph')) || 0, mx = sheetMaxH();
        drawerEl.classList.add('settle'); setTimeout(() => drawerEl.classList.remove('settle'), 260);
        if (ph && Math.abs(h - ph) < 40) { setSheetFull(false); return; }
        if (sizeOk(2) && h > mx - 40) { S().ui.drawerH = mx; drawerEl.style.setProperty('--dh', mx + 'px'); }
      }
      if (moved) { save(); placeHint(); PP.board.redraw(); } else if (grip) return; else if (isSheet()) cycleSize(); else PP.drawer.toggle();
    };
    tab.addEventListener('pointerup', up);
    tab.addEventListener('pointercancel', up);
  }

  let inited = false;
  PP.app = {
    undo: () => undo(),
    tips: tab => { if (tab) tipTab = tab; openMenu('tips'); },
    init() {
      if (inited) return; inited = true;
      bindDom(); domReady = true;
      const st = S();
      let m = startPref() || st.ui.mode; // v49: a chosen start tool wins over the last one
      if (!registry[m] || !TOOL_IDS.includes(m)) m = firstTool();
      PP.modes.current = m;
      hook(registry[m], 'onEnter');
      resize(); refresh();
      // v49: the shared slot holds another game's state (mixed up by two tabs before) → take this game's own copy
      if (st.gameId && MY_GAME && st.gameId !== MY_GAME) {
        idb.get('game.' + MY_GAME).then(js => { let g = null; try { g = JSON.parse(js); } catch (e) { g = null; }
          if (isObj(g) && (!g.gameId || g.gameId === MY_GAME)) { switching = true; localStorage.setItem(LS_KEY, js); location.reload(); } });
        return;
      }
      if (st.board === 'image') {
        (MY_GAME ? idb.get('img.' + MY_GAME) : Promise.resolve(null)).then(b => b || idb.get('img')).then(blob => {
          if (blob) loadImageBlob(blob, false);
          else { st.board = null; commit(); toast('Screenshot not found – please load it again'); }
        });
      }
    },
    commit, refresh, save: saveNow, saveSoon: save, updateHeader, clearBoardItems,
    loadImage: newScreenshot, setBlank, openMenu,
    // load a screenshot blob like a freshly picked file (no MIME check); resolves { det, ocr: Promise }
    loadImageBlob: blob => newScreenshot(blob, true),
    get lastDetect() { return lastDetect; },
    get align() { return al; }, // the new screenshot being laid over the old one (tests)
    get crop() { return cr; }, // v53: the crop frame while cropping (tests)
    get lastOcr() { return lastOcr; },
  };

  window.addEventListener('error', e => { if (e && e.message) reportError(e.error || e.message, 'script'); });
})(window.PP);
