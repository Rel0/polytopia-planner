// Interactive tech tree on /tech-tree/ (data: window.TT from scripts/build-pages.js; the tree itself is static SVG).
// Hover (or tap) a tech → what it unlocks; click → researched (with everything before it); cities / tribe / Literacy → prices.
(function () {
  'use strict';
  var D = window.TT, svg = document.querySelector('.ttsvg');
  if (!D || !svg) return;
  var T = {}, TR = {}; D.techs.forEach(function (t) { T[t.id] = t; }); D.tribes.forEach(function (t) { TR[t.id] = t; });
  var $ = function (id) { return document.getElementById(id); };
  var tip = $('ttTip'), info = $('ttInfo'), sum = $('ttSum'), nOut = $('ttN'), sel = $('ttTribe'), lit = $('ttLit');
  var st = { n: 1, tribe: '', own: {}, lit: false, cur: null };
  try { var s0 = JSON.parse(localStorage.getItem('pp-techtree') || 'null'); if (s0) { st.n = s0.n || 1; st.tribe = TR[s0.tribe] ? s0.tribe : ''; st.own = s0.own || {}; st.lit = !!s0.lit; } } catch (e) { /* ignore */ }
  var save = function () { try { localStorage.setItem('pp-techtree', JSON.stringify({ n: st.n, tribe: st.tribe, own: st.own, lit: st.lit })); } catch (e) { /* ignore */ } };
  var esc = function (s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); };

  var start = function () { return st.tribe && TR[st.tribe].start; };
  var owned = function (id) { return !!st.own[id] || start() === id; };
  var litOn = function () { return st.lit || owned('philosophy'); };
  var cost = function (t, withLit) { var b = t.tier * st.n + 4; return (withLit == null ? litOn() : withLit) ? Math.ceil(b * 2 / 3) : b; };
  var special = function (t) { return st.tribe ? t.special.filter(function (x) { return x.tribe === st.tribe; })[0] : null; };
  var name = function (t) { var x = special(t); return x && x.name ? x.name : t.name; };
  var kids = function (id) { return D.techs.filter(function (t) { return t.parent === id; }); };

  function toggle(id) {
    var t = T[id];
    if (start() === id) return flash(id, 'Starting tech of ' + TR[st.tribe].name);
    if (st.own[id]) { // take it off – and everything that needs it
      (function off(x) { delete st.own[x]; kids(x).forEach(function (k) { off(k.id); }); })(id);
    } else { for (var x = t; x; x = T[x.parent]) if (!owned(x.id)) st.own[x.id] = 1; }
    if (id === 'philosophy') st.lit = false; // Literacy now comes from the tech itself
    save(); render();
  }
  function flash(id, msg) { st.cur = id; showInfo(id); var n = info.querySelector('.st'); if (n) n.textContent = msg; }

  function render() {
    nOut.textContent = st.n; sel.value = st.tribe; lit.checked = litOn(); lit.disabled = owned('philosophy');
    var spent = 0, left = 0, all = 0, allLit = 0, nOwn = 0;
    D.techs.forEach(function (t) {
      var g = svg.querySelector('.nd[data-id="' + t.id + '"]'), o = owned(t.id), av = !o && (!t.parent || owned(t.parent));
      g.classList.toggle('own', o); g.classList.toggle('start', start() === t.id); g.classList.toggle('avail', av); g.classList.toggle('locked', !o && !av);
      g.querySelector('.pr text').textContent = cost(t) + '★';
      g.querySelector('.nm').textContent = name(t);
      var ln = svg.querySelector('.ln[data-to="' + t.id + '"]'); if (ln) ln.classList.toggle('own', o && (!t.parent || owned(t.parent)));
      all += cost(t, false); allLit += cost(t, true);
      if (start() === t.id) return;
      if (st.own[t.id]) { spent += cost(t); nOwn++; } else left += cost(t);
    });
    var tr = st.tribe && TR[st.tribe];
    sum.innerHTML = '<div><em><b>' + nOwn + '</b> researched' + (tr && tr.start ? ' <small>+ ' + esc(name(T[tr.start])) + ' (start)</small>' : '') + '</em><span>' + spent + ' ★</span></div>' +
      '<div><em>Rest of the tree</em><span>' + left + ' ★</span></div>' +
      '<div class="muted"><em>Whole tree, ' + st.n + (st.n === 1 ? ' city' : ' cities') + '</em><span>' + all + ' ★</span></div>' +
      '<div class="muted"><em>… with Literacy</em><span>' + allLit + ' ★</span></div>' +
      (tr ? '<p class="trb">' + esc(tr.name) + ' start: ' + (tr.start ? '<b>' + esc(name(T[tr.start])) + '</b>' : '<b>no tech</b>') + ' · ' + esc(tr.unit) + ' · ' + tr.stars + ' ★</p>' : '');
    if (st.cur) showInfo(st.cur);
  }

  // the card: first like the game's tech card (picture, name, one line, the star price as a button), then the details
  var nodeArt = function (id) { var g = svg.querySelector('.nd[data-id="' + id + '"] svg'); return g ? g.outerHTML.replace(/ x="[^"]*" y="[^"]*"/, '') : ''; };
  var pic = function (k) { return (D.art && D.art[k]) || ''; };
  function card(t) {
    var o = owned(t.id), sp = special(t), av = !o && (!t.parent || owned(t.parent)), h = '';
    var state = start() === t.id ? 'Starting tech of ' + esc(TR[st.tribe].name) : o ? 'Researched' : av ? 'Research' : 'Needs ' + esc(name(T[t.parent]));
    h += '<div class="gc"><div class="gp">' + nodeArt(t.id) + '</div><h3>' + esc(name(t)) + '</h3>' +
      (sp && sp.name ? '<small class="was">' + esc(t.name) + ' for other tribes</small>' : '') +
      '<p class="ds">' + esc(sp ? (sp.name ? sp.name + ': ' : '') + 'unlocks ' + sp.text + '.' : t.desc) + '</p>' +
      '<div class="gb' + (o ? ' done' : av ? '' : ' lock') + '"><span class="pz">★ ' + cost(t) + '</span><span>' + (o ? '✓ ' : '') + state + '</span></div>' +
      '<p class="gm">Tier ' + t.tier + ' · ' + st.n + (st.n === 1 ? ' city' : ' cities') + (litOn() ? ' · Literacy' : ' · with Literacy ★ ' + cost(t, true)) + '</p></div>';
    var rows = '';
    if (!sp) t.units.forEach(function (x) {
      rows += '<div class="rw"><i>' + pic(x.art) + '</i><div><b>' + esc(x.name) + '</b><span class="cp"><em>★ ' + x.cost + '</em><em>♥ ' + x.hp + '</em><em>⚔ ' + x.atk + '</em><em>⛨ ' + x.def + '</em><em>➜ ' + x.mov + '</em>' + (x.rng > 1 ? '<em>◎ ' + x.rng + '</em>' : '') + '</span>' +
        (x.sk.length ? '<small>' + esc(x.sk.join(' · ')) + '</small>' : '') + '</div></div>';
    });
    var repl = sp && sp.name; // a special tribe's own tech: only what they get (the line above)
    if (!repl) t.items.forEach(function (x) {
      rows += '<div class="rw"><i>' + pic(x.art) + '</i><div><b>' + esc(x.name) + '</b><span class="cp"><em>' + (x.cost < 0 ? '+' + (-x.cost) + ' ★' : '★ ' + x.cost) + '</em>' + (x.pop ? '<em>+' + x.pop + ' pop</em>' : '') + '</span>' +
        (x.note ? '<small>' + esc(x.note.replace(/👥/g, 'pop')) + '</small>' : '') + '</div></div>';
    });
    if (rows) h += '<h4>Unlocks</h4>' + rows;
    if (t.abil.length && !repl) h += '<h4>Abilities</h4><ul class="ab">' + t.abil.map(function (a) { return '<li>' + esc(a) + '</li>'; }).join('') + '</ul>';
    if (t.start.length) h += '<h4>Starting tech of</h4><p class="ttb">' + t.start.map(function (k) { return '<i' + (k === st.tribe ? ' class="me"' : '') + '>' + esc(TR[k].name) + '</i>'; }).join('') + '</p>';
    var others = t.special.filter(function (x) { return x.tribe !== st.tribe; });
    if (others.length) h += '<h4>Special tribes</h4><ul class="ot">' + others.map(function (x) { return '<li><b>' + esc(TR[x.tribe].name) + '</b> ' + (x.name ? esc(x.name) + ' – ' : '') + esc(x.text) + '</li>'; }).join('') + '</ul>';
    return h;
  }
  function showInfo(id) { info.innerHTML = card(T[id]); }
  function showTip(g) {
    var id = g.getAttribute('data-id'), stage = svg.parentNode.getBoundingClientRect(), r = g.getBoundingClientRect();
    tip.innerHTML = card(T[id]); tip.hidden = false;
    var x = r.left - stage.left + r.width / 2, y = r.top - stage.top, w = tip.offsetWidth, h = tip.offsetHeight;
    var left = Math.max(6, Math.min(stage.width - w - 6, x - w / 2)), top = y - h - 10;
    if (top < 6) top = r.bottom - stage.top + 10;
    tip.style.left = left + 'px'; tip.style.top = top + 'px';
  }

  // mouse: hover = card next to the tech, click = research. Touch: first tap = card, second tap = research.
  var lastTouch = null;
  svg.addEventListener('pointerover', function (e) { var g = e.target.closest('.nd'); if (!g || e.pointerType !== 'mouse') return; st.cur = g.getAttribute('data-id'); showTip(g); showInfo(st.cur); });
  svg.addEventListener('pointerout', function (e) { var g = e.target.closest('.nd'); if (g && e.pointerType === 'mouse' && !g.contains(e.relatedTarget)) tip.hidden = true; });
  svg.addEventListener('click', function (e) {
    var g = e.target.closest('.nd'); if (!g) { tip.hidden = true; return; }
    var id = g.getAttribute('data-id');
    if (e.pointerType && e.pointerType !== 'mouse' && lastTouch !== id) { lastTouch = id; st.cur = id; showTip(g); showInfo(id); return; }
    toggle(id); showTip(g);
  });
  document.addEventListener('click', function (e) { if (!e.target.closest('.ttsvg')) { tip.hidden = true; lastTouch = null; } });
  svg.addEventListener('keydown', function (e) { var g = e.target.closest('.nd'); if (g && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); toggle(g.getAttribute('data-id')); showTip(g); } });
  svg.addEventListener('focusin', function (e) { var g = e.target.closest('.nd'); if (g) { st.cur = g.getAttribute('data-id'); showTip(g); showInfo(st.cur); } });
  svg.addEventListener('focusout', function () { tip.hidden = true; });
  document.querySelector('.ttctl .step').addEventListener('click', function (e) {
    var b = e.target.closest('button'); if (!b) return; st.n = Math.max(1, Math.min(40, st.n + (+b.getAttribute('data-d')))); save(); render();
  });
  sel.addEventListener('change', function () { st.tribe = sel.value; if (start()) delete st.own[start()]; save(); render(); });
  lit.addEventListener('change', function () { st.lit = lit.checked; save(); render(); });
  $('ttReset').addEventListener('click', function () { st.own = {}; st.lit = false; st.cur = null; info.innerHTML = '<p class="muted">Hover a tech in the tree.</p>'; save(); render(); });
  render();
})();
