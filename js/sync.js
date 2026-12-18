// Polytopia Planner – sync between a player's own devices (v53).
// Device A: Menu › Games › Sync shows a QR code / link (…#sync=<key>). Device B opens it → the game is copied there and
// from then on every change on one device reaches the other within about a second (long poll on /api/sync/).
// Everything is encrypted here (tweetnacl secretbox, key only in the link – the part after # never reaches a server);
// the room id on the server is a hash of the key. The server keeps a room 2 days after its last change; the games stay
// on the devices, and a device whose room is gone simply uploads its game again (the link keeps working).
// Per game on this device (localStorage polyplan.sync): { k: key (base64url), rev, img: screenshot hash, h: hash of the
// last state sent / received }. The libraries are loaded only when a game is synced.
window.PP = window.PP || {};
(function (PP) {
  'use strict';
  const base = (document.currentScript && document.currentScript.src || '').replace(/js\/sync\.js.*$/, '');
  const API = base + 'api/sync/';
  const REC = 'polyplan.sync';
  const io = () => PP.gameIO;
  const recs = () => { try { const r = JSON.parse(localStorage.getItem(REC)); return r && typeof r === 'object' && !Array.isArray(r) ? r : {}; } catch (e) { return {}; } };
  const saveRecs = r => { try { localStorage.setItem(REC, JSON.stringify(r)); } catch (e) { /* full */ } };
  const myRec = () => (io() && io().id ? recs()[io().id] || null : null);
  const putRec = rec => { const r = recs(); if (rec) r[io().id] = rec; else delete r[io().id]; saveRecs(r); };

  // ---------------------------------------------------------------- libraries + crypto
  let libs = null;
  function loadScript(src, name) {
    return window[name] ? Promise.resolve() : new Promise((ok, no) => { const s = document.createElement('script'); s.src = base + src; s.onload = ok; s.onerror = no; document.head.appendChild(s); });
  }
  const loadLibs = () => libs || (libs = Promise.all([loadScript('vendor/sync/nacl-fast.min.js?v=1', 'nacl'), loadScript('vendor/sync/qrcode.js?v=1', 'qrcode')]));
  const b64u = u8 => { let s = ''; u8.forEach(b => { s += String.fromCharCode(b); }); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
  const unb64u = t => { const s = atob(t.replace(/-/g, '+').replace(/_/g, '/')); const u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return u; };
  const hex = u8 => Array.from(u8, b => b.toString(16).padStart(2, '0')).join('');
  const enc = new TextEncoder(), dec = new TextDecoder();
  const hashHex = u8 => hex(window.nacl.hash(u8)).slice(0, 32);
  const roomOf = key => hashHex(key);
  function seal(key, bytes) {
    const n = window.nacl.randomBytes(24), box = window.nacl.secretbox(bytes, n, key), out = new Uint8Array(24 + box.length);
    out.set(n); out.set(box, 24); return out;
  }
  const open = (key, u8) => (u8.length > 24 ? window.nacl.secretbox.open(u8.subarray(24), u8.subarray(0, 24), key) : null);

  // ---------------------------------------------------------------- the running sync of this game
  let key = null, room = null, gen = 0, ctl = null, pushTimer = 0, pushing = false, again = false;
  let imgCache = { ver: -1, hash: null, blob: null };
  const status = { state: 'off', last: 0 };
  async function imageInfo() {
    const ver = io().imgVer;
    if (imgCache.ver === ver && imgCache.hash) return imgCache;
    const blob = await io().imageBlob(); if (!blob) return null;
    const u8 = new Uint8Array(await blob.arrayBuffer()), info = { ver, hash: hashHex(u8), blob, u8 };
    if (io().imgVer === ver) imgCache = info;                       // a newer screenshot came in meanwhile → don't keep this one
    return info;
  }
  // v55: the screenshot a state was made for – by its hash (server keeps the last few), checked after decrypting; old
  // servers / app versions: the newest one, if it is the right one. null = not (yet) there.
  async function fetchImg(k, rm, h, type) {
    for (const q of ['?h=' + h, '']) {
      let r = null; try { r = await fetch(API + rm + '/img' + q, { cache: 'no-store' }); } catch (e) { r = null; }
      const pi = r && r.ok ? open(k, new Uint8Array(await r.arrayBuffer())) : null;
      if (pi && hashHex(pi) === h) return new Blob([pi], { type: type || 'image/png' });
    }
    return null;
  }
  // v55: state AND picture – the same grid on another screenshot is a different game state
  const fullHash = (p, ih) => hashHex(enc.encode(JSON.stringify(p) + '|' + (ih || '')));
  const imgHashHere = async p => { if (p.board !== 'image') return null; try { const im = await imageInfo(); return im ? im.hash : null; } catch (e) { return null; } };
  function schedulePush(ms) { if (!key) return; clearTimeout(pushTimer); pushTimer = setTimeout(push, ms == null ? 300 : ms); }
  async function push() {
    pushTimer = 0;
    if (!key || io().busy) return;
    if (pushing) { again = true; return; }
    pushing = true;
    try {
      const rec = myRec(); if (!rec) return;
      const p = io().payload(), im = p.board === 'image' ? await imageInfo() : null, h = fullHash(p, im ? im.hash : null);
      if (h === rec.h) return;
      let ih = null, type = null;
      if (p.board === 'image') {
        if (im) {
          ih = im.hash; type = im.blob.type || 'image/png';
          if (ih !== rec.img) {
            const r = await fetch(API + room + '/img?h=' + ih, { method: 'PUT', body: seal(key, im.u8 || new Uint8Array(await im.blob.arrayBuffer())) });
            if (!r.ok) throw new Error(r.status === 507 ? 'full' : r.status === 413 ? 'big' : 'img ' + r.status);
            rec.img = ih;
          }
        }
      }
      const msg = JSON.stringify({ v: 1, name: io().name(), t: Date.now(), img: ih, type, state: p });
      const r = await fetch(API + room + '/state', { method: 'PUT', body: seal(key, enc.encode(msg)) });
      if (!r.ok) throw new Error(r.status === 507 ? 'full' : 'state ' + r.status);
      const d = await r.json();
      const cur = myRec(); if (!cur || cur.k !== rec.k) return;   // stopped meanwhile
      Object.assign(cur, { rev: Math.max(cur.rev || 0, d.rev || 0), h, img: rec.img }); putRec(cur);
      status.state = 'ok'; status.last = Date.now();
    } catch (e) {
      status.state = 'offline';
      if (e && e.message === 'full') io().toast('⚠ Sync: the server is full right now – your game is still saved on this device', 5000);
      else if (e && e.message === 'big') io().toast('⚠ Sync: this screenshot is too big to sync (max. 6 MB)', 5000);
      schedulePush(10000);
    } finally {
      pushing = false;
      if (again) { again = false; schedulePush(50); }
      renderOpen();
    }
  }
  // a newer state from the other device. false = its screenshot isn't there yet → try again (never the new grid on
  // the old picture)
  async function receive(rev, u8) {
    const plain = open(key, u8); if (!plain) return true;
    let msg = null; try { msg = JSON.parse(dec.decode(plain)); } catch (e) { msg = null; }
    if (!msg || !msg.state) return true;
    const rec = myRec(); if (!rec || rev <= (rec.rev || 0)) return true;
    const h = fullHash(msg.state, msg.img);
    if (h === rec.h) { rec.rev = rev; putRec(rec); return true; }   // our own change coming back
    // v55: compare with the picture really shown here – a new screenshot not sent yet must not keep the other device's grid
    let blob = null;
    const here = io().payload().board === 'image' ? await imageInfo().catch(() => null) : null;
    // v55: a new screenshot loaded here that hasn't gone out yet wins over a change made on the other device at the
    // same moment (else the new picture was thrown away) – ours is sent right away and overwrites it there
    if (here && here.hash !== rec.img && here.hash !== msg.img) { rec.rev = rev; putRec(rec); schedulePush(50); return true; }
    if (msg.img && (msg.img !== rec.img || !here || here.hash !== msg.img)) {
      blob = await fetchImg(key, room, msg.img, msg.type);
      if (!blob) return false;
      if (myRec() && myRec().k !== rec.k) return true;
      rec.img = msg.img;
    }
    rec.rev = rev;
    clearTimeout(pushTimer); pushTimer = 0;                        // the newer state wins
    await io().applyRemote(msg.state, blob);
    if (blob) imgCache = { ver: io().imgVer, hash: msg.img, blob, u8: new Uint8Array(await blob.arrayBuffer()) };
    const now = io().payload(); rec.h = fullHash(now, await imgHashHere(now));   // what we have now = what the server has
    putRec(rec); clearTimeout(pushTimer); pushTimer = 0;
    status.state = 'ok'; status.last = Date.now();
    io().toast('↻ Updated from your other device', 1500);
    renderOpen();
    return true;
  }
  const sleep = ms => new Promise(ok => setTimeout(ok, ms));
  async function loop(my) {
    let errors = 0, missing = 0;
    while (my === gen && key) {
      const rec = myRec(); if (!rec) return;
      const t0 = Date.now();
      try {
        ctl = new AbortController();
        const r = await fetch(API + room + '/state?since=' + (rec.rev || 0), { cache: 'no-store', signal: ctl.signal });
        if (my !== gen) return;
        if (r.status === 200) {
          if (await receive(+r.headers.get('X-Rev') || 0, new Uint8Array(await r.arrayBuffer()))) missing = 0;
          else { missing++; await sleep(Math.min(15000, 1500 * missing)); }  // the screenshot is still on its way
        }
        else if (r.status === 404) {                                // the room was deleted (2 days without a change): upload again
          const cur = myRec(); if (cur) { cur.rev = 0; cur.img = null; cur.h = null; putRec(cur); }
          await push(); await sleep(2000);
        } else if (r.status !== 204) { await sleep(5000); }
        else if (Date.now() - t0 < 1500) await sleep(5000);          // the server did not wait (busy)
        errors = 0;
        if (status.state !== 'ok') { status.state = 'ok'; renderOpen(); }
      } catch (e) {
        if (my !== gen) return;
        if (e && e.name === 'AbortError') continue;
        errors++; status.state = 'offline'; renderOpen();
        await sleep(Math.min(30000, 1000 * 2 ** Math.min(errors, 5)));
      }
    }
  }
  function restartLoop() { gen++; if (ctl) try { ctl.abort(); } catch (e) { /* */ } if (key) loop(gen); }
  async function start() {
    const rec = myRec(); if (!rec || !io() || io().busy) return;
    await loadLibs();
    key = unb64u(rec.k); room = roomOf(key);
    // changes made here while offline go out first; otherwise the loop fetches what the other device did
    const p = io().payload();
    if (fullHash(p, await imgHashHere(p)) !== rec.h) await push();
    restartLoop();
  }
  function stop() { gen++; key = null; room = null; clearTimeout(pushTimer); if (ctl) try { ctl.abort(); } catch (e) { /* */ } status.state = 'off'; }
  document.addEventListener('visibilitychange', () => { if (!document.hidden && key) restartLoop(); }); // phone unlocked: fetch now
  window.addEventListener('online', () => { if (key) { restartLoop(); schedulePush(100); } });

  // ---------------------------------------------------------------- opening a sync link (#sync=…)
  async function join(k) {
    let kb = null; try { kb = unb64u(k); } catch (e) { kb = null; }
    if (!kb || kb.length !== 32) { io().toast('⚠ This sync link is not complete – scan the QR code again', 5000); return; }
    const all = recs(), had = Object.keys(all).find(id => all[id] && all[id].k === k && io().hasGame(id));
    if (had) { if (had === io().id) { io().toast('🔗 This game is already synced with your other device', 3000); return; } io().toast('Opening the synced game…'); await io().openId(had); return; }
    io().toast('🔗 Fetching the game from your other device…', 4000);
    await loadLibs();
    const rm = roomOf(kb);
    let r = null; try { r = await fetch(API + rm + '/state?since=0&wait=0', { cache: 'no-store' }); } catch (e) { r = null; }
    if (!r || r.status === 404) { io().toast(r ? '⚠ Nothing to fetch – open the game on the other device once, then scan again' : '⚠ No connection to the server – try again', 6000); return; }
    const pl = r.ok ? open(kb, new Uint8Array(await r.arrayBuffer())) : null;
    let msg = null; try { msg = pl ? JSON.parse(dec.decode(pl)) : null; } catch (e) { msg = null; }
    if (!msg || !msg.state) { io().toast('⚠ The game could not be read – scan the QR code again', 6000); return; }
    let blob = null;
    if (msg.img) {
      blob = await fetchImg(kb, rm, msg.img, msg.type);
      if (!blob) { io().toast('⚠ The screenshot is still on its way – try again in a few seconds', 6000); return; }
    }
    const rev = +r.headers.get('X-Rev') || 0;
    const ok = await io().addGame(msg.name, msg.state, blob, nid => {
      const a = recs(); a[nid] = { k, rev, img: blob ? msg.img : null, h: null }; saveRecs(a);
    });
    if (!ok) io().toast('⚠ Could not store the game on this device (storage full?)', 6000);
  }

  // ---------------------------------------------------------------- the sheet (Menu › Games › Sync)
  const linkOf = rec => location.origin + location.pathname + '#sync=' + rec.k;
  const localHost = () => /^(localhost|127\.|\[::1\])/.test(location.hostname);
  function esc(t) { return String(t).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]); }
  function sheetHtml() {
    const rec = myRec(), head = `<div class="sheethead"><button class="back" data-s="back" aria-label="Back">‹</button><b>Sync with another device</b><button class="x" data-s="close" aria-label="Close">✕</button></div>`;
    if (!rec) return head +
      `<p class="note" style="margin-top:0">Play on your phone and your computer with the same game: everything you change on one device appears on the other within a second.</p>` +
      `<button class="btn block pri" data-s="start">🔗 Sync this game</button>` +
      `<p class="note">The game stays saved on your devices. On the way it is encrypted on your device – the server only keeps an unreadable copy, for 2 days after the last change.</p>`;
    let qr = '';
    try { const q = window.qrcode(0, 'M'); q.addData(linkOf(rec)); q.make(); qr = q.createSvgTag({ cellSize: 5, margin: 3, scalable: true }); } catch (e) { qr = ''; }
    const st = status.state === 'ok' ? '🟢 On' + (status.last ? ' · last change ' + new Date(status.last).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '') : status.state === 'offline' ? '🟠 No connection – changes are sent when you are online again' : '⏳ Connecting…';
    return head +
      `<p class="note" style="margin-top:0"><b>${st}</b></p>` +
      `<p class="note">Scan this code with your phone's camera (or open the link on the other device). The game is then on both devices and stays in sync.</p>` +
      (localHost() ? `<p class="note" style="color:#b45309">⚠ This page runs on <b>${esc(location.host)}</b> – your phone cannot open that address. Open the planner on this computer via its network address (e.g. http://192.168.…:port) and show the code again.</p>` : '') +
      `<div class="sync-qr">${qr}</div>` +
      `<div class="gx"><button class="btn" data-s="copy">📋 Copy link</button>${navigator.share ? '<button class="btn" data-s="share">⤴ Send link</button>' : ''}</div>` +
      `<p class="note">Keep the link to yourself – whoever has it can see and change this game.</p>` +
      `<button class="btn block" data-s="stop">Stop syncing on this device</button>`;
  }
  function renderOpen() { if (document.querySelector('#sheetBody .sync-sheet') && !document.getElementById('sheet').hidden) show(); }
  function show() {
    PP.ui.openSheet('<div class="sync-sheet">' + sheetHtml() + '</div>', async (ev, b) => {
      if (!b) return;
      const a = b.dataset.s;
      if (a === 'close') { PP.ui.closeSheet(); return; }
      if (a === 'back') { io().games(); return; }
      if (a === 'start') {
        await loadLibs();
        const k = window.nacl.randomBytes(32);
        putRec({ k: b64u(k), rev: 0, img: null, h: null });
        status.state = 'connecting'; show();
        await start(); show(); return;
      }
      const rec = myRec(); if (!rec) return;
      if (a === 'copy') { try { await navigator.clipboard.writeText(linkOf(rec)); io().toast('Link copied', 1500); } catch (e) { window.prompt('Sync link', linkOf(rec)); } return; }
      if (a === 'share') { try { await navigator.share({ title: 'Polytopia Planner – sync', url: linkOf(rec) }); } catch (e) { /* cancelled */ } return; }
      if (a === 'stop') {
        if (!window.confirm('Stop syncing this game on this device? It stays here as it is; the other device keeps its copy.')) return;
        stop(); putRec(null); show(); return;
      }
    });
  }

  PP.sync = {
    linked: () => !!myRec(),
    status,
    async open() { if (myRec()) await loadLibs(); show(); },
  };

  // ---------------------------------------------------------------- start
  function boot() {
    if (!io()) return;
    io().onSaved = () => { if (key) schedulePush(); };
    const link = () => { const m = /[#&]sync=([A-Za-z0-9_-]{20,})/.exec(location.hash); if (!m) return false; history.replaceState(null, '', location.pathname + location.search); join(m[1]); return true; };
    // v55: a sync link opened in a tab that already shows the planner only changes the # – no reload, so listen for it
    window.addEventListener('hashchange', link);
    if (link()) return;
    start();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => setTimeout(boot, 0)); else setTimeout(boot, 0);
})(window.PP);
