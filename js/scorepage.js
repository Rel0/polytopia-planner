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
    if (s) { a.value = s.total; a.classList.remove('fl'); void a.offsetWidth; a.classList.add('fl'); decode(); }
  });
  bar('xinxi');

  // ---- events (also the chips of "try it yourself")
  var UNIT_NAMES = { 2: 'Warrior', 3: 'Archer / Rider / Defender', 5: 'Swordsman / Mind Bender', 8: 'Knight / Catapult / Cloak', 10: 'Doomux', 15: 'Ice Fortress', 20: 'Living Island' };
  var BIG = [
    { k: 't1', v: 100, t: 'a tier 1 tech' }, { k: 't2', v: 200, t: 'a tier 2 tech' }, { k: 't3', v: 300, t: 'a tier 3 tech' },
    { k: 'lv', v: 50, t: 'a city level-up', many: 1 }, { k: 'city', v: 260, t: 'a new city (village + 8 tiles of land)' },
    { k: 'park', v: 250, t: 'a park' }, { k: 'mon', v: 400, t: 'a monument' }, { k: 'temple', v: 100, t: 'a temple (or a temple level)', rare: 1 },
    { k: 'grow', v: 320, t: 'Border Growth (16 tiles)', rare: 1 }, { k: 'super', v: 50, t: 'a super unit (Giant …)', rare: 1 }
  ];
  var art = function (w) { return (/^[AEIOU]/.test(w) ? 'an ' : 'a ') + w; };
  D.unitCosts.forEach(function (c) { BIG.push({ k: 'u' + c, v: 5 * c, t: art(UNIT_NAMES[c] || c + ' ★ unit'), many: 1, unit: 1, rare: c >= 10 }); });
  var LOSS = [{ k: 'cl1', v: -280, t: 'a level 1 city (with 9 tiles)' }, { k: 'cl2', v: -330, t: 'a level 2 city (with 9 tiles)' }, { k: 'cl3', v: -380, t: 'a level 3 city (with 9 tiles)' }];
  D.unitCosts.forEach(function (c) { LOSS.push({ k: 'ul' + c, v: -5 * c, t: art(UNIT_NAMES[c] || c + ' ★ unit'), many: 1, rare: c >= 10 }); });

  // ---- decoder: up to 3 big events (gains or losses) + a rest of 0–150 in +5 steps (explored tiles / population)
  function explain(d) {
    var out = [], ev = BIG.concat(LOSS), n = ev.length;
    function add(list) {
      var sum = list.reduce(function (a, e) { return a + e.v; }, 0), r = d - sum;
      if (r < 0 || r > 150 || r % 5) return;
      var cost = list.length + (r ? 0.35 + r / 400 : 0);
      // likely first: few events, small ones, no exotic units; a city lost AND won in one turn is unlikely
      list.forEach(function (e) { if (e.rare) cost += 2; if (/^ul/.test(e.k)) cost += 0.1; if (/^cl/.test(e.k)) cost += 1.2; cost += Math.abs(e.v) / 700; });
      if (list.some(function (e) { return e.k === 'city'; }) && list.some(function (e) { return /^cl/.test(e.k); })) cost += 1.5;
      out.push({ list: list, r: r, cost: cost });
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
    out.sort(function (a, b) { return a.cost - b.cost; });
    var seen = {}, res = [];
    for (var q = 0; q < out.length && res.length < 6; q++) {
      var key = out[q].list.map(function (e) { return e.k; }).sort().join() + '|' + out[q].r; if (seen[key]) continue; seen[key] = 1; res.push(out[q]);
    }
    return res;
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
  function decode() {
    var a = +$('scA').value, b = +$('scB').value, d = b - a;
    $('scD').innerHTML = isFinite(d) ? 'Change <b>' + sgn(d) + '</b>' : '';
    if (!isFinite(d)) return;
    if (d % 5) { $('scEx').innerHTML = '<li>Scores always change in steps of 5 – check the numbers.</li>'; return; }
    var r = explain(d);
    $('scEx').innerHTML = r.length ? r.map(function (x, i) { return '<li' + (i === 0 ? ' class="best"' : '') + '>' + line(x) + '</li>'; }).join('')
      : '<li>No simple explanation – probably a fight (several units or a city changed hands) or many actions at once. Try it yourself below.</li>';
    sumUp();
  }
  $('scA').addEventListener('input', decode); $('scB').addEventListener('input', decode);

  // ---- try it yourself
  var CHIPS = [
    ['Explored tile', 5], ['Population', 5], ['Territory tile', 20], ['City level-up', 50], ['New city', 100],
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
