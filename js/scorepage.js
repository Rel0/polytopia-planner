// /score-guide/: starting score of every tribe as a bar, a decoder for score changes, a "try it yourself" adder,
// and a YouTube video that only loads on click (no third-party request before). Data: window.SC (build-pages.js).
(function () {
  'use strict';
  var D = window.SC; if (!D) return;
  var $ = function (id) { return document.getElementById(id); };
  var esc = function (s) { return String(s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); };
  var sgn = function (v) { return (v > 0 ? '+' : v < 0 ? '−' : '±') + Math.abs(v); };

  // ---- starting score bar
  var COL = ['#3a6fb0', '#5aa0d8', '#9cc9ea', '#f2a33a', '#c95f9e'];
  function bar(id) {
    var s = D.starts.filter(function (x) { return x.id === id; })[0]; if (!s) return;
    [].forEach.call(document.querySelectorAll('#scStart button'), function (b) { b.classList.toggle('on', b.getAttribute('data-t') === id); });
    $('scBar').innerHTML = '<div class="bt"><b>' + esc(s.name) + '</b> starts with <b>' + s.total + '</b> points</div><div class="bb">' +
      s.parts.filter(function (p) { return p[1] > 0; }).map(function (p, i) {
        return '<span style="flex:' + p[1] + ';background:' + COL[i] + '"><b>' + p[1] + '</b><small>' + esc(p[0]) + (i === 0 && s.capLv > 1 ? ' (level ' + s.capLv + ')' : '') + '</small></span>';
      }).join('') + '</div>';
  }
  // picking a tribe also puts its starting score into the decoder ("last turn") – the next turn starts from there
  $('scStart').addEventListener('click', function (e) {
    var b = e.target.closest('button'); if (!b) return; var id = b.getAttribute('data-t'); bar(id);
    var s = D.starts.filter(function (x) { return x.id === id; })[0], a = $('scA');
    if (s) { picked = s; a.value = s.total; $('scT').value = 1; [a, $('scT')].forEach(function (x) { x.classList.remove('fl'); void x.offsetWidth; x.classList.add('fl'); }); decode(); }
  });
  var picked = null; // the tribe picked above (its start: stars, tech, unit) – used for the first turns
  bar('xinxi');

  // ---- events (also the chips of "try it yourself")
  var UNIT_NAMES = { 2: 'Warrior', 3: 'Archer / Rider / Defender', 5: 'Swordsman / Mind Bender', 8: 'Knight / Catapult / Cloak', 10: 'Doomux', 15: 'Ice Fortress', 20: 'Living Island' };
  // st = stars it costs (rough, techs: see techStars), e = extra unlikeliness by game stage [early, mid, late]
  var BIG = [
    { k: 't1', v: 100, t: 'a tier 1 tech', tech: 1, e: [0.3, 0, 0] }, { k: 't2', v: 200, t: 'a tier 2 tech', tech: 2, e: [1.2, 0, 0] },
    { k: 't3', v: 300, t: 'a tier 3 tech', tech: 3, e: [6, 0.8, 0] },
    { k: 'lv', v: 50, t: 'a city level-up', many: 1, st: 5, e: [0, 0, 0] },
    { k: 'city', v: 280, t: 'a new city (village + its 9 tiles of land)', many: 1, st: 0, e: [0, 0, 0.4] },
    { k: 'park', v: 250, t: 'a park', st: 0, e: [9, 1, 0] }, { k: 'mon', v: 400, t: 'a monument', st: 0, e: [9, 1.5, 0] },
    { k: 'temple', v: 100, t: 'a temple (or a temple level)', st: 15, e: [9, 1.5, 0.6] },
    { k: 'grow', v: 320, t: 'Border Growth (16 tiles)', st: 0, e: [9, 1, 0.3] }, { k: 'super', v: 50, t: 'a super unit (Giant …)', st: 0, e: [9, 1.5, 0.4] }
  ];
  var art = function (w) { return (/^[AEIOU]/.test(w) ? 'an ' : 'a ') + w; };
  // units: Warrior any time; 3 ★ units need a tier 1–2 tech; 5 / 8 ★ units a tier 3 tech; 10+ ★ only special tribes
  var UE = function (c) { return c <= 2 ? [0, 0, 0] : c <= 3 ? [0.4, 0, 0] : c <= 5 ? [2.5, 0.3, 0] : c <= 8 ? [4, 0.5, 0] : [9, 2.5, 2]; };
  D.unitCosts.forEach(function (c) { BIG.push({ k: 'u' + c, v: 5 * c, t: art(UNIT_NAMES[c] || c + ' ★ unit'), many: 1, st: c, e: UE(c) }); });
  var LOSS = [{ k: 'cl1', v: -280, t: 'a level 1 city (with 9 tiles)', st: 0, e: [5, 1.5, 1.2] }, { k: 'cl2', v: -330, t: 'a level 2 city (with 9 tiles)', st: 0, e: [6, 1.8, 1.2] },
    { k: 'cl3', v: -380, t: 'a level 3 city (with 9 tiles)', st: 0, e: [7, 2, 1.2] }];
  D.unitCosts.forEach(function (c) { var u = UE(c); LOSS.push({ k: 'ul' + c, v: -5 * c, t: art(UNIT_NAMES[c] || c + ' ★ unit'), many: 1, st: 0, e: [u[0] + 1, u[1] + 0.3, u[2] + 0.2] }); });

  // game stage from last turn's score: right after the start (≈ 1 city, ~5–12 ★ a turn), the middle, late game
  function stage(a) { return a < 1000 ? 0 : a < 3000 ? 1 : 2; }
  var BUDGET = [12, 30, 90], CITIES = [1.5, 4, 9];
  // tech price = tier × cities + 4; early on the number of cities follows the turn (a village is taken from turn 3 on)
  var techStars = function (tier, sg, t) { var c = t && t <= 3 ? 1 : t && t <= 6 ? 2 : Math.round(CITIES[sg]); return tier * c + 4; };

  // ---- decoder: up to 3 big events (gains or losses) + a rest of 0–150 in +5 steps (explored tiles / population).
  // Likely = few events that fit the stars a player of that score has; the rest = other possibilities.
  // ---- timing rules. Turn t = the score shown at the start of turn t: it shows what was done in turns 0 … t−1.
  // tr = the tribes it can be (picked above, or by the turn 0 score); empty = unknown → a normal tribe.
  // A village is captured the turn after a unit stands on it; villages are ≥ 2 tiles from the capital: a Warrior
  // (1 move) stands on it after turn 1 and captures in turn 2 → first seen in turn 3. A Rider (2 moves, Oumaji) in turn 2.
  var GENERIC = { id: '', stars: 5, tier: 1, unitCost: 2 };
  var U3_EARLY = ['oumaji', 'hoodrick', 'quetzali'], U5_EARLY = ['vengir', 'aimo', 'polaris'];
  function impossible(e, t, n, tr) {
    if (!t) return false;
    var any = function (f) { return (tr.length ? tr : [GENERIC]).some(f); };
    switch (e.k) {
      case 'city': return t < 2 || (t === 2 && !any(function (x) { return x.id === 'oumaji'; })) || (t < 4 && n > 1) || (t < 6 && n > 2);
      case 't1': return n > 1 && t < 3;
      case 't2': return (t === 1 && !any(function (x) { return x.tier >= 1 && x.stars >= 6; })) || (n > 1 && t < 4);   // costs 6 ★, needs its tier 1 tech
      case 't3': return (t <= 2 && !any(function (x) { return x.tier === 2 && (t === 2 || x.stars >= 7); })) || (n > 1 && t < 5); // needs tier 1 + 2 of its branch
      case 'lv': return n > 1 && t < 3;
      case 'park': case 'super': case 'mon': case 'grow': return t < 6;
      case 'temple': return t < 5;
    }
    if (/^cl/.test(e.k)) return t < 5;                                  // someone has to take a city from them first
    if (/^ul/.test(e.k) && t < 3) return true;                          // units meet the enemy after a few turns
    if (/^ul\d/.test(e.k)) e = { k: e.k.replace('ul', 'u') };            // a lost unit had to exist first: same rules as training it
    if (e.k === 'u3') return t === 1 && !any(function (x) { return U3_EARLY.indexOf(x.id) >= 0; });   // Rider / Archer / Defender need their tech
    if (e.k === 'u5') return t < 3 && !any(function (x) { return U5_EARLY.indexOf(x.id) >= 0; });     // Swordsman / Mind Bender: tier 3 tech
    if (e.k === 'u8') return t < 4;
    if (/^u(1\d|20)$/.test(e.k)) return t < 5;
    return false;
  }
  // explored tiles + population in one turn: a unit sees ≤ 5 new tiles per step early on, population costs stars
  var restCap = function (t) { return t && t <= 4 ? 20 + 25 * t : 150; };
  function tribesFor(a, t) {
    if (picked && t && t <= 4) return [picked];
    if (t !== 1) return [];
    var exact = D.starts.filter(function (s) { return s.total === a; });   // a tribe in a corner (−5) only if no tribe fits exactly
    return exact.length ? exact : D.starts.filter(function (s) { return s.total - 5 === a; });
  }
  function explain(d, a, t) {
    var sg = t && t <= 6 ? 0 : stage(a), out = [], ev = BIG.concat(LOSS), n = ev.length, tr = tribesFor(a, t), cap = restCap(t);
    var budget = t && t <= 8 ? 4 + 3 * t + (tr.length ? Math.max.apply(null, tr.map(function (x) { return x.stars; })) - 5 : 0) : BUDGET[sg]; // start stars + ~3 ★ a turn                 // ~5–7 ★ at the start + a few ★ per turn
    function add(list) {
      var sum = list.reduce(function (x, e) { return x + e.v; }, 0), r = d - sum;
      if (r < 0 || r > cap || r % 5) return;
      var cnt = {}; list.forEach(function (e) { cnt[e.k] = (cnt[e.k] || 0) + 1; });
      if (list.some(function (e) { return impossible(e, t, cnt[e.k], tr); })) return;
      var stars = 0, cost = list.length + (r ? 0.2 + r / (sg === 0 ? 180 : 350) + Math.max(0, r - 50) / 50 : 0), techs = 0; // many new tiles in one turn are rare early on
      list.forEach(function (e) { cost += e.e[sg] + Math.abs(e.v) / 1200; stars += e.tech ? techStars(e.tech, sg, t) : e.st; if (e.tech) techs++; });
      if (techs > 1) cost += sg === 0 ? 4 : sg === 1 ? 1 : 0.3;          // two techs in one turn: rare early on
      if (list.some(function (e) { return e.k === 'city'; }) && list.some(function (e) { return /^cl/.test(e.k); })) cost += 1.5;
      var over = stars - budget; if (over > 0) cost += 2 + 4 * over / budget;          // more stars than they can have
      out.push({ list: list, r: r, cost: cost, stars: stars, over: over > 0 });
    }
    add([]);
    for (var i = 0; i < n; i++) {
      add([ev[i]]);
      for (var j = i; j < n; j++) {
        if (j === i && !ev[i].many) continue;
        add([ev[i], ev[j]]);
        for (var k = j; k < n; k++) { if ((k === j && !ev[j].many)) continue; add([ev[i], ev[j], ev[k]]); }
      }
    }
    out.sort(function (x, y) { return x.cost - y.cost; });
    var seen = {}, res = [];
    for (var q = 0; q < out.length && res.length < 9; q++) {
      var key = out[q].list.map(function (e) { return e.k; }).sort().join() + '|' + out[q].r; if (seen[key]) continue; seen[key] = 1; res.push(out[q]);
    }
    // likely: close to the best explanation and not beyond the stars of that stage
    var best = res.length ? res[0].cost : 0;
    res.forEach(function (x, i) { x.likely = i < 4 && !x.over && x.cost <= best + 1.6; });
    return { list: res, stage: sg, tribes: tr };
  }
  function line(x) {
    var parts = [], cnt = {}, first = {};
    x.list.forEach(function (e) { cnt[e.k] = (cnt[e.k] || 0) + 1; first[e.k] = first[e.k] || e; });
    // gains first, then losses; the same event several times in one line ("3 × Knight …")
    Object.keys(cnt).sort(function (a, b) { return (first[a].v < 0) - (first[b].v < 0); }).forEach(function (k) {
      var e = first[k], n = cnt[k], what = esc(n > 1 ? e.t.replace(/^an? /, '') : e.t);
      parts.push('<i class="' + (e.v < 0 ? 'l' : 'g') + '">' + sgn(e.v * n) + '</i> ' + (e.v < 0 ? 'lost ' : '') + (n > 1 ? n + ' × ' : '') + what);
    });
    if (x.r) parts.push('<i class="g">+' + x.r + '</i> ' + x.r / 5 + ' explored ' + (x.r === 5 ? 'tile' : 'tiles') + ' or population');
    return parts.length ? parts.join('<br>') : 'nothing happened';
  }
  var STAGE = ['just after the start (few stars, 1–2 cities)', 'the middle of the game', 'late game'];
  function decode() {
    var a = +$('scA').value, b = +$('scB').value, d = b - a;
    if (!isFinite(d)) { $('scD').innerHTML = ''; return; }
    var ex0 = D.starts.filter(function (s) { return s.total === a; }), cor = D.starts.filter(function (s) { return s.total - 5 === a; });
    var nm = function (l) { return l.map(function (s) { return esc(s.name); }).join(', '); };
    $('scD').innerHTML = 'Change <b>' + sgn(d) + '</b>';
    if (d % 5) { $('scEx').innerHTML = '<li>Scores always change in steps of 5 – check the numbers.</li>'; return; }
    var t = Math.max(0, Math.round(+$('scT').value || 0)), R = explain(d, a, t), r = R.list, lk = r.filter(function (x) { return x.likely; }), ot = r.filter(function (x) { return !x.likely; }).slice(0, 5);
    var head = '<li class="ctx">' + (t ? 'Turn ' + t + ' · ' : '') + (picked && t && t <= 4 ? 'Tribe ' + esc(picked.name) + ' <button type="button" class="fg" id="scForget" title="Forget the tribe">✕</button> · ' : '') + a + ' points = ' + STAGE[R.stage] +
      (ex0.length ? ' – the turn 0 score of ' + nm(ex0) + (cor.length ? ' (or ' + nm(cor) + ' in a corner)' : '') : cor.length ? ' – the turn 0 score of ' + nm(cor) + ' in a corner' : '') + '</li>';
    if (r.length && (!lk.length || r[0].cost > 3.2)) head += '<li class="ctx warn">' + sgn(d) + (t ? ' in turn ' + t : ' at ' + a + ' points') + ' is unusually big – maybe one of the numbers is off, or several things happened at once.</li>';
    $('scEx').innerHTML = head + (r.length
      ? (lk.length ? '<li class="sep">Likely</li>' + lk.map(function (x, i) { return '<li' + (i === 0 ? ' class="best"' : '') + '>' + line(x) + '</li>'; }).join('') : '') +
        (ot.length ? '<li class="sep">Other possibilities</li>' + ot.map(function (x) { return '<li class="oth">' + line(x) + (x.over ? '<small>needs more stars than a player usually has ' + (t ? 'in turn ' + t : 'with ' + a + ' points') + '</small>' : '') + '</li>'; }).join('') : '')
      : (t && t < 3 && d < 0 ? '<li>Nothing can be lost in turn ' + t + ' yet – please check the numbers.</li>'
        : '<li>No simple explanation – probably a fight (several units or a city changed hands) or many actions at once. Try it yourself below.</li>'));
    sumUp();
  }
  $('scEx').addEventListener('click', function (e) { if (e.target.id === 'scForget') { picked = null; decode(); } });
  $('scA').addEventListener('input', decode); $('scB').addEventListener('input', decode); $('scT').addEventListener('input', decode);

  // ---- try it yourself
  var CHIPS = [
    ['Explored tile', 5], ['Population', 5], ['Territory tile', 20], ['City level-up', 50], ['New city (+9 tiles)', 280],
    ['Tech tier 1', 100], ['Tech tier 2', 200], ['Tech tier 3', 300]
  ].concat(D.unitCosts.map(function (c) { return [(UNIT_NAMES[c] || c + ' ★ unit').split(' / ')[0] + (UNIT_NAMES[c] && UNIT_NAMES[c].indexOf('/') > 0 ? ' …' : ''), 5 * c]; }))
    .concat([['Super unit', 50], ['Park', 250], ['Monument', 400], ['Temple level', 100], ['Unit lost (Warrior)', -10], ['Unit lost (Knight)', -40], ['City lost (Lv 1)', -280]]);
  var picked = [];
  $('scEv').innerHTML = CHIPS.map(function (c, i) { return '<button type="button" data-i="' + i + '" class="' + (c[1] < 0 ? 'neg' : '') + '">' + esc(c[0]) + ' <b>' + sgn(c[1]) + '</b></button>'; }).join('');
  $('scEv').addEventListener('click', function (e) { var b = e.target.closest('button'); if (!b) return; picked.push(+b.getAttribute('data-i')); sumUp(); });
  $('scSum').addEventListener('click', function (e) {
    var b = e.target.closest('button'); if (!b) return;
    if (b.hasAttribute('data-x')) picked.splice(+b.getAttribute('data-x'), 1); else if (b.hasAttribute('data-clear')) picked = [];
    sumUp();
  });
  function sumUp() {
    var d = +$('scB').value - +$('scA').value, tot = picked.reduce(function (a, i) { return a + CHIPS[i][1]; }, 0);
    var ok = picked.length && tot === d, left = d - tot;
    $('scSum').innerHTML = (picked.length ? '<div class="pk">' + picked.map(function (i, n) { return '<button type="button" data-x="' + n + '" title="remove">' + esc(CHIPS[i][0]) + ' ' + sgn(CHIPS[i][1]) + ' ✕</button>'; }).join('') + '</div>' : '') +
      '<div class="tt ' + (ok ? 'ok' : '') + '"><span>Your actions <b>' + sgn(tot) + '</b></span><span>Change <b>' + sgn(d) + '</b></span><span>' +
      (ok ? '✓ matches' : picked.length ? (left > 0 ? sgn(left) + ' still to explain' : sgn(left) + ' too much') : 'click actions above') + '</span>' +
      (picked.length ? '<button type="button" data-clear>Clear</button>' : '') + '</div>';
  }
  decode();

  // ---- the video loads only on click (privacy: no request to YouTube before)
  document.addEventListener('click', function (e) {
    var b = e.target.closest('button.yt'); if (!b) return;
    var f = document.createElement('iframe');
    f.src = 'https://www.youtube-nocookie.com/embed/' + b.getAttribute('data-v') + '?autoplay=1&rel=0';
    f.title = b.querySelector('b').textContent; f.allow = 'autoplay; encrypted-media; picture-in-picture'; f.allowFullscreen = true;
    b.replaceWith(f);
  });
})();
