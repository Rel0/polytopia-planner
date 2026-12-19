// Polytopia Planner v17 – MARKET planner (mode 'market').
// Rule (community wiki, please verify in game): a Market on an Empty tile earns ★ per turn = sum of the levels of the
// adjacent (8-neighbourhood) Windmill, Forge and Sawmill, capped at 8. Windmill level = adjacent Farms, Forge level =
// adjacent Mines, Sawmill level = adjacent Lumber Huts (of any owner). Market / Windmill / Forge / Sawmill need an
// Empty tile without resource (Fruit can be harvested first); a Farm needs Empty with Crop (for Farm), a Mine a
// Mountain with Metal, a Lumber Hut a Forest. One Market, Windmill, Forge and Sawmill per city, built in its own
// territory (tiles within 2, nearest city wins); a Market counts the workshops of any city next to it.
//
// v16: the user paints the board as it is (terrain Empty / Forest / Mountain / Water / City, resources Crop / Metal /
// Fruit, existing buildings). An exact branch & bound search finds the plan with the most ★/turn, then the lowest
// cost, then the fewest steps – using Clear / Burn / Grow Forest, Destroy (relocations), new Farms / Mines / Lumber
// Huts as allowed by the option toggles. Assumptions: Destroy is free (0 ★, one step) and leaves the terrain and its
// resource; Burn Forest gives Crop; Grow Forest removes a field resource.
//
// Steps: ① Cities (tap own cities; territory 3×3 or 5×5 each, borders editable per tile) → ② What's here (paint) →
// ③ Plan (exact optimizer, runs in chunks with a spinner). Only the tiles of the selected territories are planned.
// Pure logic (node-testable): PP.market.optimize(cells, opts), PP.market.createJob(cells, opts).step(deadline)
// cells [{ c, r, terrain, res:[crop|ore|fruit], bld, name?, own? }], opts { clear, burn, grow, destroy, produce, windmill, forge, sawmill, costs }.
// windmill / forge / sawmill = false: no NEW workshop of that type (tech not researched); existing ones still count.
// own = 'c,r' of the city tile the cell belongs to (explicit territory); without it: nearest city within 2.
(function (root) { root.PP = root.PP || {}; })(typeof window !== 'undefined' ? window : globalThis);
(function (PP) {
  'use strict';

  // ======================================================================== rules + data
  const CAP = 8;
  const WS = ['windmill', 'forge', 'sawmill'];
  const PROD = { windmill: 'farm', forge: 'mine', sawmill: 'lumber' }; // workshop → producer it counts
  const PROC_OF = { farm: 'windmill', mine: 'forge', lumber: 'sawmill' };
  const PRODS = ['farm', 'mine', 'lumber'];
  const UNIQUE = ['market', 'windmill', 'forge', 'sawmill'];
  const BLDS = PRODS.concat(UNIQUE);
  const TERR = ['field', 'forest', 'mountain', 'water', 'city'];
  const OPT_KEYS = ['clear', 'burn', 'grow', 'destroy', 'produce'];
  const WS_KEYS = WS; // workshop types the user allows to be built (opts.windmill / forge / sawmill)
  // ★ per action. destroy: free in the game (assumed 0 ★, still one action)
  const DEF_COST = { market: 5, windmill: 5, forge: 5, sawmill: 5, farm: 5, mine: 5, lumber: 3, clear: -1, burn: 3, plant: 5, fruit: 2, destroy: 0 };
  const RANGE = 2; // city territory radius (Chebyshev)
  const BASE = { farm: 'field', mine: 'mountain', lumber: 'forest', windmill: 'field', forge: 'field', sawmill: 'field', market: 'field' };
  const PHASE = { destroy: 0, fruit: 1, plant: 2, clear: 3, burn: 4, farm: 5, mine: 5, lumber: 5, windmill: 6, forge: 6, sawmill: 6, market: 7 };
  const BIG = 10000;
  // Clear Forest gives +1 ★, but a plan should not cut a forest just for that ★ (players keep the forest – it is a future
  // Lumber Hut spot – and it is one more step): for the choice between plans the clear counts CLEAR_KEEP ★ more, so a
  // forest is only cut down when that saves real stars elsewhere or brings more ★/turn (shown costs stay the real ★)
  const CLEAR_KEEP = 1;
  // v52 (tester D1): when workshops compete, population counts – Forge > Windmill > Sawmill. For CHOOSING between plans a
  // producer counts this many ★ less (its own population + what it adds to its workshop: Mine 2+2, Farm 2+1, Lumber Hut
  // 1+1, weighted so the order is Forge > Windmill > Sawmill). Market income always comes first, every producer still
  // costs more than 0 (nothing is built only for population) and the ★ shown are the real ones.
  const PROD_POP = { mine: 4.6, farm: 4.0, lumber: 1.8 };
  const prodPop = (C, s) => (PROD_POP[s] ? Math.min(PROD_POP[s], C[s] - 0.4) : 0);
  const FRUIT_POP = 3.5; // v49: ★ value of the +1 population from harvesting fruit (only for choosing between plans)     // w = primary·BIG + secondary (cost & actions)
  const HUGE = 1e9;      // V = income·HUGE − w
  const NB = [[-1, -1], [0, -1], [1, -1], [-1, 0], [1, 0], [-1, 1], [0, 1], [1, 1]];
  const key = (c, r) => c + ',' + r;
  const ITEM = id => (PP.ITEM && PP.ITEM[id]) || null;

  function normRegion(reg) {
    if (!reg || ![reg.c1, reg.r1, reg.c2, reg.r2].every(v => isFinite(v))) return null;
    return { c1: Math.min(reg.c1, reg.c2), c2: Math.max(reg.c1, reg.c2), r1: Math.min(reg.r1, reg.r2), r2: Math.max(reg.r1, reg.r2) };
  }
  const inRegion = (reg, c, r) => !!reg && c >= reg.c1 && c <= reg.c2 && r >= reg.r1 && r <= reg.r2;

  // cell: { c, r, terrain: field|forest|mountain|water|city, res: [crop|ore|fruit], bld, name }
  // (legacy { kind } cells of v13 are accepted too). A building implies its terrain (Farm ⇒ Empty with Crop …).
  function normCell(x) {
    let t = x.terrain, bld = x.bld || null;
    if (x.kind) {
      if (x.kind === 'city') t = 'city';
      else if (x.kind === 'free') t = 'field';
      else if (x.kind === 'blocked') t = 'water';
      else if (BLDS.indexOf(x.kind) >= 0) bld = x.kind;
    }
    if (x.city) t = 'city';
    if (TERR.indexOf(t) < 0) t = t ? 'water' : 'field';
    if (t === 'city') bld = null;
    if (bld && BLDS.indexOf(bld) < 0) bld = 'other';
    if (bld && BASE[bld]) t = BASE[bld];
    const res = (Array.isArray(x.res) ? x.res : []).map(q => (q === 'metal' ? 'ore' : q));
    const o = {
      c: +x.c, r: +x.r, t, bld,
      crop: t === 'field' && (res.indexOf('crop') >= 0 || bld === 'farm'),
      ore: t === 'mountain' && (res.indexOf('ore') >= 0 || bld === 'mine'),
      fruit: t === 'field' && res.indexOf('fruit') >= 0 && res.indexOf('crop') < 0 && bld !== 'farm',
    };
    if (t === 'city' && x.name) o.name = String(x.name);
    if (t !== 'city' && x.own != null) o.own = String(x.own);
    // v47: tile of the ring a city only gets with Border Growth – no new Windmill / Forge / Sawmill there (the city needs
    // them inside its 3×3 to reach Level 4 and grow at all); Markets and producers are fine
    if (Array.isArray(x.noWs) && t !== 'city') { const l = x.noWs.filter(T => WS.indexOf(T) >= 0); if (l.length) o.noWs = l; }
    // v52 (E6, user): Elyrion – the tile kept for a Sanctuary gets nothing else; its forests stay empty for the animals
    if (x.sanct && t !== 'city') o.sanct = true;
    if (x.animal && t === 'forest') o.animal = true;
    if (x.keep && bld && t !== 'city') o.keep = true; // v52 (A8): built in the game (✓ Built) – never destroyed or replaced
    // v53 (player idea): a locked tile – it already holds what the plan wanted there (lockSteps, still to build); the
    // solver leaves it alone and plans the rest around it, the steps come back into the plan in materialize()
    if (x.lock && t !== 'city') { o.lock = true; if (Array.isArray(x.lockSteps) && x.lockSteps.length) o.lockSteps = x.lockSteps.slice(); if (x.lockWas) o.lockWas = String(x.lockWas); }
    return o;
  }
  // v36 tech limits (only set by the tech advisor): market = new Markets (Trade), farm / mine / lumber = new producers
  const TECH_KEYS = ['market', 'farm', 'mine', 'lumber'];
  function normOpts(opts) {
    const o = {};
    for (const k of OPT_KEYS.concat(WS_KEYS, TECH_KEYS)) o[k] = !(opts && opts[k] === false);
    if (opts && opts.elyrion) { o.clear = false; o.burn = false; } // v52 (E6): Elyrion can't clear or burn forests
    return o;
  }
  function costs(opts) {
    const out = {};
    for (const T of Object.keys(DEF_COST)) {
      const oc = opts && opts.costs && opts.costs[T], it = ITEM(T);
      out[T] = isFinite(oc) ? +oc : T !== 'destroy' && it && isFinite(it.cost) ? it.cost : DEF_COST[T];
    }
    return out;
  }
  // terrain path of a tile (building ignored) → list of actions, or null if impossible
  // Market / Windmill / Forge / Sawmill go on a field – also on one with Crop (built right on it); Fruit is harvested first
  function fieldPath(x, o) {
    if (x.t === 'field') return x.fruit ? ['fruit'] : [];
    // v49: without Clear Forest the forest can be burnt – the building then stands on the Crop (Clear is cheaper: +1 ★)
    if (x.t === 'forest') return o.clear ? ['clear'] : o.burn ? ['burn'] : null;
    return null;
  }
  function prodPath(x, X, o) {
    if (o && o[X] === false) return null; // tech not there (Farming / Mining / Forestry)
    if (X === 'farm') {
      if (x.t === 'field') return x.crop ? ['farm'] : o.grow && o.burn ? ['plant', 'burn', 'farm'] : null;
      if (x.t === 'forest') return o.burn ? ['burn', 'farm'] : null;
      return null;
    }
    if (X === 'lumber') {
      if (x.animal) return null; // Elyrion: a forest next to a Sanctuary is worth more with an animal on it
      if (x.t === 'forest') return ['lumber'];
      if (x.t === 'field') return o.grow ? ['plant', 'lumber'] : null;
      return null;
    }
    if (X === 'mine') return x.t === 'mountain' && x.ore ? ['mine'] : null;
    return null;
  }
  // nearest city of a tile: Chebyshev distance (≤ max), then Euclid, then first city
  function nearestCity(x, cities, max) {
    let best = -1, bd = 0, be = 0;
    cities.forEach((ci, k) => {
      const dc = Math.abs(x.c - ci.c), dr = Math.abs(x.r - ci.r), d = Math.max(dc, dr), e = dc * dc + dr * dr;
      if (d > max) return;
      if (best < 0 || d < bd || (d === bd && e < be)) { best = k; bd = d; be = e; }
    });
    return best;
  }

  function prepare(cellsIn, opts) {
    const o = normOpts(opts), C = costs(opts);
    const cells = cellsIn.map(normCell), n = cells.length;
    const idx = new Map(cells.map((x, i) => [key(x.c, x.r), i]));
    const nb = cells.map(x => NB.map(([dc, dr]) => idx.get(key(x.c + dc, x.r + dr))).filter(i => i !== undefined));
    const cIdx = [];
    cells.forEach((x, i) => { if (x.t === 'city') cIdx.push(i); });
    const implicit = !cIdx.length;
    const cities = implicit ? [{ i: -1, c: null, r: null, name: null, implicit: true }]
      : cIdx.map(i => ({ i, c: cells[i].c, r: cells[i].r, name: cells[i].name || null, implicit: false }));
    const cKeys = cIdx.map(i => key(cells[i].c, cells[i].r));
    // explicit territory (cell.own = city key) or nearest city within RANGE
    const owner = cells.map((x, i) => (implicit ? 0 : x.t === 'city' ? cIdx.indexOf(i) : x.own != null ? cKeys.indexOf(x.own) : nearestCity(x, cities, RANGE)));
    const home = owner.map((w, i) => (w >= 0 ? w : implicit ? 0 : nearestCity(cells[i], cities, 1e9)));
    const canAct = cells.map((x, i) => owner[i] >= 0 && x.t !== 'city' && !x.sanct && !x.lock);
    const dOK = canAct.map((a, i) => a && o.destroy && !cells[i].keep);
    // v49: harvesting fruit also gives +1 population – for the choice of tiles it counts FRUIT_POP ★ less (the shown cost
    // stays the real ★), so a building goes on a fruit tile you harvest anyway rather than on a forest you clear
    const seq = steps => { let cost = 0; for (const s of steps) cost += C[s] - (s === 'fruit' ? FRUIT_POP : 0) + (s === 'clear' ? CLEAR_KEEP : 0) - prodPop(C, s); return { steps, cost, act: steps.length }; };
    const pField = cells.map((x, i) => { if (!canAct[i]) return null; const p = fieldPath(x, o); return p ? seq(p) : null; });
    const pProd = cells.map((x, i) => {
      const m = {};
      for (const X of PRODS) { const p = canAct[i] && o.produce ? prodPath(x, X, o) : null; m[X] = p ? seq(p) : null; }
      return m;
    });
    const isUniq = i => UNIQUE.indexOf(cells[i].bld) >= 0;
    // can tile i end up as producer X (existing or built; a unique building there is freed by its own slot)
    const canProd = cells.map((x, i) => {
      const m = {};
      for (const X of PRODS) m[X] = x.bld === X || (!!pProd[i][X] && (!x.bld || dOK[i]));
      return m;
    });
    const terrTiles = cities.map(() => []);
    cells.forEach((x, i) => { if (canAct[i]) terrTiles[owner[i]].push(i); });
    const E = cities.map(() => ({ market: [], windmill: [], forge: [], sawmill: [] }));
    const fixedU = []; // unique buildings outside every territory: stay as they are
    cells.forEach((x, i) => {
      if (!isUniq(i)) return;
      if (owner[i] >= 0) E[owner[i]][x.bld].push(i); else fixedU.push({ i, T: x.bld });
    });
    const potLevel = (x, T) => { let k = 0; for (const t of nb[x]) if (canProd[t][PROD[T]]) k++; return k; };
    return { o, C, cells, n, idx, nb, cities, implicit, owner, home, canAct, dOK, pField, pProd, canProd, terrTiles, E, fixedU, isUniq, potLevel };
  }

  // ======================================================================== exact search
  // Decision model: per city one "slot" per unique type (Market, Windmill, Forge, Sawmill): keep what exists, destroy
  // it, or build a new one on a tile of its territory (destroying the old one). Then every tile next to a workshop
  // may become a Farm / Mine / Lumber Hut (with Burn / Grow / Destroy as needed).
  //  outer: all Market combinations (one option per city), sorted by an upper bound;
  //  inner: depth-first over the Windmill / Forge / Sawmill slots with branch & bound;
  //  leaf : exact DP over the producer tiles with the capped Market sums as state.
  // Bound: per Market, every slot may pick its best tile and level independently; a level costs the cheapest producer
  // tiles around the workshop (cost shared by the workshops of that type that could touch it), a workshop's cost is
  // shared by the Markets next to it. This never overestimates the income or underestimates the cost.
  // Objective: V = min(income, incCap)·HUGE − w, w = cost·BIG + actions (mode 'steps': actions·BIG + cost).
  function makeSearch(P, sopts) {
    const mode = sopts.mode || 'cost', incCap = sopts.incCap == null ? Infinity : sopts.incCap;
    // v29: weight of one ★/turn (default: income first). With incW = λ (w units per ★/turn) the search maximises
    // λ·income − w – a positive value means a better payback than λ (Dinkelbach, used for the fastest payback)
    const IW = sopts.incW || HUGE;
    const { C, cells, n, nb, cities, owner, dOK, pField, pProd, canProd, terrTiles, E, fixedU } = P;
    const K = cities.length;
    const wOf = (cost, act) => (mode === 'steps' ? act * BIG + cost : cost * BIG + act);
    const wPath = p => wOf(p.cost, p.act);
    const wD = wOf(C.destroy, 1);
    const fixedTiles = fixedU.map(f => f.i);
    const fixedMk = fixedU.filter(f => f.T === 'market').map(f => f.i);
    const fixedProc = fixedU.filter(f => f.T !== 'market');
    let best = sopts.init ? sopts.init : null, bestV = best ? best.V : -Infinity;
    const stats = { combos: 0, nodes: 0, leaves: 0 };

    // market options per city
    const adjCanProcAny = x => nb[x].some(y => {
      // y could hold a workshop with some level: existing (any city / fixed) or new
      const b = cells[y].bld;
      for (const T of WS) {
        if (P.potLevel(y, T) === 0) continue;
        if (b === T) return true;
        if (P.o[T] && P.canAct[y] && pField[y] && (!b || dOK[y])) return true;
      }
      return false;
    });
    const mOpts = cities.map((ci, k) => {
      const Ek = E[k].market, list = [{ kind: 'keep', tiles: Ek, frees: [], w: 0, cost: 0, act: 0, k, T: 'market' }];
      const allD = Ek.every(i => dOK[i]);
      if (Ek.length && allD) list.push({ kind: 'destroy', tiles: [], frees: Ek, w: Ek.length * wD, cost: Ek.length * C.destroy, act: Ek.length, k, T: 'market' });
      if (!allD || !P.o.market) return list; // no Trade → only the Markets that exist
      for (const x of terrTiles[k]) {
        if (Ek.indexOf(x) >= 0 || !pField[x]) continue;
        const b = cells[x].bld;
        if (b && !dOK[x]) continue;
        if (!adjCanProcAny(x)) continue;
        const extra = b && !P.isUniq(x) ? 1 : 0;
        const cost = (Ek.length + extra) * C.destroy + pField[x].cost + C.market, act = Ek.length + extra + pField[x].act + 1;
        list.push({ kind: 'new', x, tiles: [x], frees: Ek, w: wOf(cost, act), cost, act, k, T: 'market' });
      }
      return list;
    });

    // ---------------------------------------------------------------- per market combination
    const sCnt = { windmill: new Int16Array(n), forge: new Int16Array(n), sawmill: new Int16Array(n) };
    const stamp = new Int32Array(n); let stampN = 0;
    function buildCombo(mSel) {
      const mt = [], occ0 = new Set(fixedTiles);
      let mW = 0;
      for (const o of mSel) { mW += o.w; for (const x of o.tiles) { mt.push(x); occ0.add(x); } }
      for (const x of fixedMk) mt.push(x);
      const J = mt.length;
      const mAdj = new Map();
      mt.forEach((m, j) => { for (const y of nb[m]) { const a = mAdj.get(y); if (a) a.push(j); else mAdj.set(y, [j]); } });
      const stages = [];
      for (let k = 0; k < K; k++) for (const T of WS) {
        const Ek = E[k][T], list = [], allD = Ek.every(i => dOK[i]);
        if (!Ek.some(i => occ0.has(i))) list.push({ kind: 'keep', tiles: Ek, frees: [], w: 0, cost: 0, act: 0 });
        if (Ek.length && allD) list.push({ kind: 'destroy', tiles: [], frees: Ek, w: Ek.length * wD, cost: Ek.length * C.destroy, act: Ek.length });
        if (allD && P.o[T]) {
          for (const x of terrTiles[k]) {
            if (!mAdj.has(x) || occ0.has(x) || Ek.indexOf(x) >= 0 || !pField[x] || (cells[x].noWs && cells[x].noWs.indexOf(T) >= 0)) continue;
            const b = cells[x].bld;
            if (b && !dOK[x]) continue;
            if (P.potLevel(x, T) === 0) continue;
            const extra = b && !P.isUniq(x) ? 1 : 0;
            const cost = (Ek.length + extra) * C.destroy + pField[x].cost + C[T], act = Ek.length + extra + pField[x].act + 1;
            list.push({ kind: 'new', x, tiles: [x], frees: Ek, w: wOf(cost, act), cost, act });
          }
        }
        if (!list.length) return null;
        stages.push({ k, T, opts: list });
      }
      for (const f of fixedProc) stages.push({ k: -1, T: f.T, opts: [{ kind: 'fixed', tiles: [f.i], frees: [], w: 0, cost: 0, act: 0 }] });
      // sharing count s(t,T): workshop slots of type T that could touch t
      for (const T of WS) sCnt[T].fill(0);
      for (const st of stages) {
        stampN++;
        for (const o of st.opts) for (const y of o.tiles) for (const t of nb[y]) if (stamp[t] !== stampN) { stamp[t] = stampN; sCnt[st.T][t]++; }
      }
      // per option: markets touched and level curves per market
      for (const st of stages) {
        const X = PROD[st.T], sc = sCnt[st.T];
        for (const o of st.opts) {
          const tm = new Set();
          o.curves = new Map(); // j → Float64Array(9)
          o.maxL = 0;
          const tileCurves = [];
          for (const y of o.tiles) {
            const units = [];
            for (const t of nb[y]) {
              if (occ0.has(t) || !canProd[t][X]) continue;
              let u = 0;
              if (cells[t].bld !== X) u = wPath(pProd[t][X]) + (cells[t].bld && !P.isUniq(t) ? wD : 0);
              units.push(u / Math.max(1, sc[t]));
            }
            units.sort((a, b) => a - b);
            const L = Math.min(CAP, units.length), S = new Float64Array(L + 1);
            for (let q = 1; q <= L; q++) S[q] = S[q - 1] + units[q - 1];
            const A = mAdj.get(y) || [];
            A.forEach(j => tm.add(j));
            tileCurves.push({ y, S, A });
            o.maxL += L;
          }
          o.A = [...tm];
          for (const j of o.A) {
            let cur = new Float64Array(CAP + 1).fill(Infinity); cur[0] = 0;
            for (const tc of tileCurves) {
              if (tc.A.indexOf(j) < 0) continue;
              const nx = new Float64Array(CAP + 1).fill(Infinity);
              for (let a = 0; a <= CAP; a++) {
                if (cur[a] === Infinity) continue;
                for (let L = 0; L < tc.S.length; L++) {
                  const b = Math.min(CAP, a + L), v = cur[a] + tc.S[L] / tc.A.length;
                  if (v < nx[b]) nx[b] = v;
                }
              }
              cur = nx;
            }
            o.curves.set(j, cur);
          }
        }
        // undecided stage per market: g[j][L] = min over options (w/|A| + curve)
        st.g = [];
        for (let j = 0; j < J; j++) {
          const g = new Float64Array(CAP + 1).fill(Infinity); g[0] = 0;
          for (const o of st.opts) {
            const cv = o.curves.get(j); if (!cv) continue;
            const share = o.w / o.A.length;
            for (let L = 1; L <= CAP; L++) if (cv[L] + share < g[L]) g[L] = cv[L] + share;
          }
          st.g.push(g);
        }
        st.relevant = st.g.some(g => g.some((v, L) => L > 0 && v < Infinity));
        st.opts.sort((a, b) => (b.maxL * b.A.length - a.maxL * a.A.length) || (a.w - b.w));
      }
      stages.sort((a, b) => a.opts.length - b.opts.length);
      const cb = { mSel, mt, J, mW, occ0, stages };
      suffixTables(cb);
      return cb;
    }

    // capped min-plus convolution: out[min(8, a+b)] = min(x[a] + y[b])
    function conv(x, y, out) {
      out.fill(Infinity);
      for (let a = 0; a <= CAP; a++) {
        const xa = x[a]; if (xa === Infinity) continue;
        for (let L = 0; L <= CAP; L++) {
          const yl = y[L]; if (yl === Infinity) continue;
          const b = a + L > CAP ? CAP : a + L, v = xa + yl;
          if (v < out[b]) out[b] = v;
        }
      }
      return out;
    }
    const ZERO = new Float64Array(CAP + 1).fill(Infinity); ZERO[0] = 0;
    // suffix tables: U[j][d] = best levels at market j from the undecided stages d..end
    function suffixTables(cb) {
      const { J, stages } = cb, S = stages.length;
      cb.U = [];
      for (let j = 0; j < J; j++) {
        const U = new Array(S + 1);
        U[S] = ZERO;
        for (let d = S - 1; d >= 0; d--) U[d] = stages[d].relevant ? conv(U[d + 1], stages[d].g[j], new Float64Array(CAP + 1)) : U[d + 1];
        cb.U.push(U);
      }
    }
    // upper bound of V: dec[j] = levels at market j from the decided stages 0..d-1 (their own cost in fixedW)
    const tmp9 = new Float64Array(CAP + 1);
    function bound(cb, dec, d, fixedW) {
      const J = cb.J;
      let tot = [0];
      for (let j = 0; j < J; j++) {
        const f = conv(dec[j], cb.U[j][d], tmp9);
        const nt = new Array(tot.length + CAP).fill(Infinity);
        for (let a = 0; a < tot.length; a++) {
          if (tot[a] === Infinity) continue;
          for (let b = 0; b <= CAP; b++) { const v = tot[a] + f[b]; if (v < nt[a + b]) nt[a + b] = v; }
        }
        tot = nt;
      }
      let ub = -Infinity;
      for (let I = 0; I < tot.length; I++) {
        if (tot[I] === Infinity) continue;
        const v = Math.min(I, incCap) * IW - fixedW - tot[I];
        if (v > ub) ub = v;
      }
      return ub;
    }

    // exact producer DP for a full layout; returns { V, prods } or null when it can't beat bestV
    function leaf(cb, chosen, fixedW, track) {
      stats.leaves++;
      const { mt, J, stages } = cb;
      const occ = new Set(cb.occ0), freed = new Set();
      for (const o of cb.mSel) o.frees.forEach(x => freed.add(x));
      const procs = [];
      for (let s = 0; s < stages.length; s++) {
        const o = chosen[s];
        o.frees.forEach(x => freed.add(x));
        for (const x of o.tiles) { occ.add(x); procs.push({ x, T: stages[s].T }); }
      }
      const mIdx = new Map(mt.map((m, j) => [m, j]));
      // per tile: contribution vectors per producer type
      const contrib = new Map();
      for (const p of procs) {
        const js = [];
        for (const y of nb[p.x]) { const j = mIdx.get(y); if (j !== undefined) js.push(j); }
        if (!js.length) continue;
        const X = PROD[p.T];
        for (const t of nb[p.x]) {
          if (occ.has(t)) continue;
          let e = contrib.get(t);
          if (!e) { e = {}; contrib.set(t, e); }
          const v = e[X] || (e[X] = new Array(J).fill(0));
          for (const j of js) v[j]++;
        }
      }
      const tilesL = [];
      for (const [t, e] of contrib) {
        const bEff = freed.has(t) ? null : cells[t].bld;
        const options = [];
        const keepV = bEff && e[bEff] ? e[bEff] : null;
        options.push({ X: null, v: keepV, w: 0 });
        for (const X of PRODS) {
          if (!e[X] || X === bEff || !pProd[t][X]) continue;
          if (bEff && !dOK[t]) continue;
          options.push({ X, v: e[X], w: wPath(pProd[t][X]) + (bEff ? wD : 0) });
        }
        if (options.length === 1 && !keepV) continue;
        tilesL.push({ t, options });
      }
      // remaining max per market (for pruning)
      const m = tilesL.length, rem = [];
      let acc = new Array(J).fill(0);
      rem[m] = acc.slice();
      for (let q = m - 1; q >= 0; q--) {
        for (let j = 0; j < J; j++) { let mx = 0; for (const op of tilesL[q].options) if (op.v && op.v[j] > mx) mx = op.v[j]; acc[j] += mx; }
        rem[q] = acc.slice();
      }
      const enc = s => { let h = 0; for (let j = 0; j < J; j++) h = h * 9 + s[j]; return h; };
      const ubOf = (s, q, w) => { let inc = 0; for (let j = 0; j < J; j++) inc += Math.min(CAP, s[j] + rem[q][j]); return Math.min(inc, incCap) * IW - fixedW - w; };
      let states = new Map([[0, { s: new Array(J).fill(0), w: 0, from: null, op: null }]]);
      const hist = track ? [] : null;
      for (let q = 0; q < m; q++) {
        const next = new Map();
        for (const st of states.values()) {
          for (const op of tilesL[q].options) {
            const s = st.s.slice();
            if (op.v) for (let j = 0; j < J; j++) if (op.v[j]) s[j] = Math.min(CAP, s[j] + op.v[j]);
            const w = st.w + op.w;
            if (ubOf(s, q + 1, w) <= bestV + 0.5) continue;
            const h = enc(s), cur = next.get(h);
            if (!cur || w < cur.w) next.set(h, { s, w, from: st, op });
          }
        }
        states = next;
        if (!states.size) return null;
      }
      let bst = null, bv = -Infinity;
      for (const st of states.values()) {
        let inc = 0; for (let j = 0; j < J; j++) inc += st.s[j];
        const V = Math.min(inc, incCap) * IW - fixedW - st.w;
        if (V > bv) { bv = V; bst = st; }
      }
      if (!bst || bv <= bestV + 0.5) return null;
      const prods = [];
      for (let st = bst, q = m - 1; st && st.op; st = st.from, q--) if (st.op.X) prods.push({ t: tilesL[q].t, X: st.op.X });
      return { V: bv, prods };
    }

    function searchCombo(cb) {
      const { stages, J } = cb, S = stages.length, chosen = new Array(S);
      const occ = new Set(cb.occ0);
      const dec = [];
      for (let d = 0; d <= S; d++) { const l = []; for (let j = 0; j < J; j++) l.push(d ? new Float64Array(CAP + 1) : ZERO); dec.push(l); }
      (function rec(d, fixedW) {
        stats.nodes++;
        if (bound(cb, dec[d], d, fixedW) <= bestV + 0.5) return;
        if (d === S) {
          const r = leaf(cb, chosen, fixedW);
          if (r) { bestV = r.V; best = { V: r.V, mSel: cb.mSel.slice(), stages: stages.map((s, i) => ({ k: s.k, T: s.T, o: chosen[i] })), prods: r.prods }; }
          return;
        }
        for (const o of stages[d].opts) {
          if (o.kind !== 'fixed' && o.tiles.some(x => occ.has(x))) continue;
          o.tiles.forEach(x => occ.add(x));
          chosen[d] = o;
          for (let j = 0; j < J; j++) { const cv = o.curves.get(j); if (cv) conv(dec[d][j], cv, dec[d + 1][j]); else dec[d + 1][j].set(dec[d][j]); }
          rec(d + 1, fixedW + o.w);
          o.tiles.forEach(x => occ.delete(x));
        }
        chosen[d] = undefined;
      })(0, cb.mW);
    }

    // ---------------------------------------------------------------- driver (resumable)
    const sizes = mOpts.map(l => l.length);
    let total = 1; for (const s of sizes) total *= s;
    const list = [];
    let phase = 0, ci = 0, li = 0;
    function comboAt(z) { const sel = []; for (let k = 0; k < K; k++) { sel.push(mOpts[k][z % sizes[k]]); z = Math.floor(z / sizes[k]); } return sel; }
    return {
      stats, total,
      get best() { return best; },
      step(deadline) {
        while (true) {
          if (phase === 0) {
            if (ci >= total) { list.sort((a, b) => b.ub - a.ub); phase = 1; continue; }
            const cb = buildCombo(comboAt(ci++));
            stats.combos++;
            if (cb) { const ub = bound(cb, cb.U.map(() => ZERO), 0, cb.mW); if (ub > -Infinity) list.push({ ub, cb }); }
          } else {
            if (li >= list.length || list[li].ub <= bestV + 0.5) { list.length = 0; return true; }
            searchCombo(list[li++].cb);
          }
          if ((stats.combos & 15) === 0 && Date.now() > deadline) return false;
          if (phase === 1 && Date.now() > deadline) return false;
        }
      },
    };
  }

  // ======================================================================== plan object
  function materialize(P, d, tag) {
    const { cells, nb, C, home, owner } = P;
    const fin = cells.map(x => x.bld), why = cells.map(() => null);
    const stepsAt = cells.map(() => []);
    const isNew = cells.map(() => false);
    const destroyed = new Set();
    const place = (x, T) => {
      const b = cells[x].bld;
      if (b && b !== T) destroyed.add(x);
      fin[x] = T; isNew[x] = true;
      stepsAt[x].push(...P.pField[x].steps, T);
    };
    const all = d.mSel.map(o => ({ T: 'market', o })).concat(d.stages.filter(s => s.k >= 0).map(s => ({ T: s.T, o: s.o })));
    for (const { o } of all) for (const x of o.frees) { destroyed.add(x); if (fin[x] === cells[x].bld) fin[x] = null; }
    for (const { T, o } of all) if (o.kind === 'new') place(o.x, T);
    for (const p of d.prods) {
      const b = fin[p.t];
      if (b && b !== p.X) destroyed.add(p.t);
      fin[p.t] = p.X; isNew[p.t] = true;
      stepsAt[p.t].push(...P.pProd[p.t][p.X].steps);
    }
    destroyed.forEach(x => stepsAt[x].unshift('destroy'));
    // v53 locked tiles: their steps (already applied to the tile) are part of the plan again
    cells.forEach((x, i) => { if (!x.lockSteps) return; stepsAt[i].unshift(...x.lockSteps); if (x.bld && x.lockSteps.indexOf(x.bld) >= 0) isNew[i] = true; });
    // incomes from the final layout (independent recomputation)
    const at = i => ({ c: cells[i].c, r: cells[i].r });
    const level = i => { const X = PROD[fin[i]]; let k = 0; for (const t of nb[i]) if (fin[t] === X) k++; return k; };
    const ws = [], markets = [];
    cells.forEach((x, i) => {
      if (PROD[fin[i]]) ws.push(Object.assign(at(i), { i, item: fin[i], isNew: isNew[i], level: level(i), city: home[i], feeds: [],
        producers: nb[i].filter(t => fin[t] === PROD[fin[i]]).map(t => Object.assign(at(t), { item: fin[t], isNew: isNew[t] })) }));
    });
    cells.forEach((x, i) => {
      if (fin[i] !== 'market') return;
      const feeders = ws.filter(w => nb[i].indexOf(w.i) >= 0);
      let raw = 0; feeders.forEach(w => { raw += w.level; });
      markets.push(Object.assign(at(i), { i, item: 'market', isNew: isNew[i], city: home[i], raw, income: Math.min(CAP, raw), capped: raw > CAP,
        feeders: feeders.map(w => ({ c: w.c, r: w.r, item: w.item, level: w.level, city: w.city })) }));
    });
    markets.forEach((m, mi) => m.feeders.forEach(f => { const w = ws.find(q => q.c === f.c && q.r === f.r); if (w) w.feeds.push(mi); }));
    let income = 0; markets.forEach(m => { income += m.income; });
    // ordered steps
    const steps = [];
    cells.forEach((x, i) => stepsAt[i].forEach((item, q) => steps.push({ i, c: x.c, r: x.r, item, q, cost: C[item], city: home[i],
      what: item === 'destroy' ? cells[i].lockWas || cells[i].bld : null })));
    // v49 order: income first. Market by market (with its workshops and their producers) – the one that earns the most per
    // star still to spend first, so cheap ones on existing resources come early and burning comes later, when you have
    // more stars. Shared workshops count for the first market only. Inside a market the phases (burn before farm …).
    const rank = new Map(), tileCost = i => stepsAt[i].reduce((v, it) => v + C[it], 0);
    const bundle = markets.map((m, mi) => {
      const set = new Set([m.i]);
      ws.forEach(w => { if (w.feeds.indexOf(mi) < 0) return; set.add(w.i); nb[w.i].forEach(t => { if (fin[t] === PROD[fin[w.i]]) set.add(t); }); });
      return { m, tiles: [...set].filter(i => stepsAt[i].length) };
    }).filter(bd => bd.m.income > 0);
    let next = 1; const bundleOrder = [];
    while (bundle.length) {
      let best = -1, bv = -Infinity;
      bundle.forEach((bd, j) => {
        const left = bd.tiles.filter(i => !rank.has(i)), cost = left.reduce((v, i) => v + tileCost(i), 0);
        const v = bd.m.income / Math.max(0.5, cost) - left.length * 1e-6;
        if (v > bv) { bv = v; best = j; }
      });
      bundle[best].tiles.forEach(i => { if (!rank.has(i)) rank.set(i, next); });
      bundleOrder.push([next, bundle[best].m]);
      next++; bundle.splice(best, 1);
    }
    const rk = i => (rank.has(i) ? rank.get(i) : 0); // steps of no Market (e.g. only destroying) come first
    steps.sort((a, b) => rk(a.i) - rk(b.i) || PHASE[a.item] - PHASE[b.item] || a.city - b.city || a.r - b.r || a.c - b.c || a.q - b.q);
    steps.forEach((s, k) => { s.no = k + 1; });
    // the step that finishes a Market: the ★/turn from then on (incAfter); firstInc = ★ spent until the first income
    { const inc = new Map(); bundleOrder.forEach(([r, m]) => inc.set(r, (inc.get(r) || 0) + m.income));
      let run = 0, spent = 0, firstInc = null; const lastOf = new Map(); steps.forEach((s, k) => { if (rank.has(s.i)) lastOf.set(rank.get(s.i), k); });
      steps.forEach((s, k) => { spent += s.cost; const r = rank.has(s.i) ? rank.get(s.i) : null; if (r != null && lastOf.get(r) === k && inc.get(r)) { run += inc.get(r); s.incAfter = run; if (firstInc == null) firstInc = spent; } });
      materialize.firstInc = firstInc; }
    let cost = 0; steps.forEach(s => { cost += s.cost; });
    const wcost = cost - FRUIT_POP * steps.filter(s => s.item === 'fruit').length + CLEAR_KEEP * steps.filter(s => s.item === 'clear').length - steps.reduce((v, s) => v + prodPop(C, s.item), 0); // what the search compares
    const tiles = [];
    // v55 (tester): a locked tile holds its planned building already (withLock) – what was there before is lockWas
    cells.forEach((x, i) => { if (stepsAt[i].length) tiles.push(Object.assign(at(i), { item: fin[i], from: x.lock ? x.lockWas || null : x.bld, city: home[i], steps: steps.filter(s => s.i === i) })); });
    const used = ws.filter(w => w.feeds.length || w.isNew);
    const groups = P.cities.map((ci, k) => {
      const g = { k, city: { c: ci.c, r: ci.r, name: ci.name, implicit: ci.implicit }, markets: markets.filter(m => m.city === k), workshops: used.filter(w => w.city === k), steps: steps.filter(s => s.city === k) };
      g.income = 0; g.markets.forEach(m => { g.income += m.income; });
      g.cost = 0; g.steps.forEach(s => { g.cost += s.cost; });
      return g;
    });
    ws.forEach(w => { delete w.i; }); markets.forEach(m => { delete m.i; });
    return {
      tag, income, cost, wcost, actions: steps.length, steps, tiles, markets, workshops: used, groups,
      marketCount: markets.filter(m => m.income > 0).length, capped: markets.some(m => m.capped),
      buildings: used.concat(markets), n: steps.length,
      payback: income > 0 && cost > 0 ? Math.ceil(cost / income) : null, firstInc: materialize.firstInc,
      final: fin.map((b, i) => (b ? { c: cells[i].c, r: cells[i].r, bld: b } : null)).filter(Boolean),
      ownerOk: steps.every(s => owner[s.i] >= 0),
    };
  }

  // full optimization as a resumable job: best plan first (job.partial), then alternatives (fewer steps, cheaper)
  function createJob(cellsIn, opts) {
    const t0 = Date.now(), P = prepare(cellsIn || [], opts);
    const st = { combos: 0, nodes: 0, leaves: 0 };
    const add = s => { st.combos += s.combos; st.nodes += s.nodes; st.leaves += s.leaves; };
    const altBudget = opts && opts.altMs != null ? opts.altMs : 5000;
    const alts = !(opts && opts.alts === false);
    let phase = 0, cur = makeSearch(P, { mode: 'cost', incW: opts && opts.incW }), bestD = null, bestP = null, I0 = 0, frontier = [], fewD = null, tAlt = 0, Ilev = 0, msBest = 0;
    const job = { P, done: false, result: null, partial: null, combos: cur.total };
    // ms until the alternatives are done (they get at most altBudget after the best plan) – null before that
    job.eta = () => (job.done ? 0 : tAlt ? Math.max(0, tAlt + altBudget - Date.now()) : null);
    const half = () => Math.ceil(I0 / 2);
    const cheaperFound = () => frontier.some(d => !d.inherited);
    const mkResult = altList => ({
      best: bestP, alts: altList, ms: Date.now() - t0, msBest, stats: Object.assign({}, st), opts: P.o,
      cells: P.cells, owner: P.owner, cities: P.cities.map(ci => ({ c: ci.c, r: ci.r, name: ci.name, implicit: ci.implicit })),
    });
    job.step = function (deadline) {
      while (!job.done) {
        const fin = cur ? cur.step(deadline) : true;
        if (!fin) return false;
        if (cur) add(cur.stats);
        if (phase === 0) {
          bestD = cur.best;
          // income of the best (V = I·HUGE − w with 0 ≤ w < HUGE)
          if (opts && opts.incW) { bestP = bestD ? materialize(P, bestD, 'best') : null; I0 = bestP ? bestP.income : 0; if (!I0) bestP = null; }
          else { I0 = bestD ? Math.ceil(bestD.V / HUGE) : 0; bestP = bestD && I0 > 0 ? materialize(P, bestD, 'best') : null; }
          job.bestDecision = bestD;
          msBest = Date.now() - t0;
          job.partial = mkResult([]);
          tAlt = Date.now();
          if (!alts || !bestP || !bestP.actions) { phase = 9; cur = null; continue; }
          phase = 1; cur = makeSearch(P, { mode: 'steps', incCap: I0 });
        } else if (phase === 1) {
          fewD = cur.best;
          phase = 2; Ilev = I0 - 1; cur = null;
        } else if (phase === 2) {
          if (cur && cur.best) frontier.push(cur.best);
          // levels down to half the best income; further down only while nothing cheaper turned up
          // v29: all levels down to 1 ★ (the fastest payback can be a small plan), within the time budget
          if (Ilev < 1 || Date.now() - tAlt > altBudget) { phase = 9; cur = null; continue; }
          const prev = frontier.length ? frontier[frontier.length - 1] : bestD;
          // incumbent: the plan one level up still reaches Ilev
          const pv = prev.V - Math.ceil(prev.V / HUGE) * HUGE + Ilev * HUGE;
          cur = makeSearch(P, { mode: 'cost', incCap: Ilev, init: { V: pv, mSel: prev.mSel, stages: prev.stages, prods: prev.prods, inherited: true } });
          Ilev--;
        } else {
          job.done = true;
          const alt = [];
          if (bestP && fewD) {
            const f = materialize(P, fewD, 'fewer');
            if (f.actions < bestP.actions && f.income === bestP.income) alt.push(f);
          }
          if (bestP) {
            // cheaper: Pareto plans of lower income – the best payback (at least half the income if possible)
            const ch = [];
            let minCost = bestP.cost;
            for (const d of frontier) {
              if (d.inherited) continue;
              const p = materialize(P, d, 'cheaper');
              if (p.income > 0 && p.cost < minCost) { ch.push(p); minCost = p.cost; }
            }
            const pool = ch.some(p => p.income >= half()) ? ch.filter(p => p.income >= half()) : ch;
            pool.sort((a, b) => a.cost / a.income - b.cost / b.income || b.income - a.income);
            if (pool[0]) alt.push(pool[0]);
            // v29: fastest payback over every income level (cost ÷ ★ per turn; ties: more ★)
            // whole turns as shown; ties → more ★ per turn
            const fast = ch.concat([bestP]).filter(q => q.payback != null).sort((a, b) => a.payback - b.payback || b.income - a.income)[0];
            if (fast && fast !== bestP && fast.payback != null && bestP.payback != null && fast.payback < bestP.payback) {
              const dup = alt.find(q => q.income === fast.income && q.cost === fast.cost);
              if (dup) dup.tag = 'fast'; else alt.push(Object.assign(fast, { tag: 'fast' }));
            }
          }
          job.result = mkResult(alt);
          return true;
        }
      }
      return true;
    };
    return job;
  }
  // one exact search (tests): mode 'cost' | 'steps', incCap = income that is enough
  function solveOnce(cellsIn, opts, sopts) {
    const P = prepare(cellsIn || [], opts), s = makeSearch(P, sopts || {});
    s.step(Infinity);
    return s.best ? materialize(P, s.best, 'best') : null;
  }
  function optimize(cellsIn, opts) { const j = createJob(cellsIn, opts); j.step(Infinity); return j.result; }

  // income of a finished layout: cells with { terrain, bld } – independent check for the tests
  function incomeOf(cellsIn) {
    const P = prepare(cellsIn, {});
    let total = 0;
    P.cells.forEach((x, i) => {
      if (x.bld !== 'market') return;
      let raw = 0;
      for (const j of P.nb[i]) { const T = P.cells[j].bld; if (PROD[T]) for (const t of P.nb[j]) if (P.cells[t].bld === PROD[T]) raw++; }
      total += Math.min(CAP, raw);
    });
    return total;
  }
  function territory(cellsIn) {
    const P = prepare(cellsIn, {});
    return { owner: P.owner, cities: P.cities, cells: P.cells, implicit: P.implicit };
  }

  // ======================================================================== large search (any number of cities)
  // The exact search multiplies the Market options of all cities – with many cities that is far too much. Here the
  // cities are re-planned in small groups, each group EXACTLY: the group's territories plus everything within 4 tiles
  // are cut out, the other cities in there are frozen in their currently planned state (as existing buildings), and
  // that small board is solved by the exact search. The result goes back into the global plan if the whole plan gets
  // better (more ★, or as many ★ for less). Groups: every single city, every pair and every triple of neighbouring
  // cities (territories ≤ 2 tiles apart) – again and again until nothing improves. The best plan so far is always
  // available (job.partial; job.version counts improvements). Proven optimal when every possible Market has 8 ★.
  function createLargeJob(cellsIn, opts) {
    const t0 = Date.now(), P = prepare(cellsIn || [], opts), K = P.cities.length, raw = (cellsIn || []).map(normCell);
    // v49: the main plan searches until a whole sweep brings nothing more (was: 3 s – on big boards that ended in the first
    // sweep: 14-city test board 87 ★ after 3 s, 91 ★ when run to the end in 64 s). Cap 150 s; the best plan so far is shown
    // and replaced while it improves. The Border Growth / tech checks pass their own short largeMs.
    const budget = opts && opts.largeMs != null ? opts.largeMs : 150000, perWin = opts && opts.winMs != null ? opts.winMs : 3000;
    const st = { combos: 0, nodes: 0, leaves: 0, windows: 0, improved: 0, skipped: 0 };
    const { cells, idx, E } = P;
    const cheb = (a, b) => Math.max(Math.abs(a.c - b.c), Math.abs(a.r - b.r));
    const tilesOf = P.cities.map((ci, k) => P.terrTiles[k].concat(ci.i >= 0 ? [ci.i] : []));
    const adj = P.cities.map((_, a) => P.cities.map((__, b) => a !== b && tilesOf[a].some(x => tilesOf[b].some(y => cheb(cells[x], cells[y]) <= 2))));
    const groups = [[], [], []];
    for (let a = 0; a < K; a++) groups[0].push([a]);
    for (let a = 0; a < K; a++) for (let b = a + 1; b < K; b++) if (adj[a][b]) groups[1].push([a, b]);
    for (let a = 0; a < K; a++) for (let b = a + 1; b < K; b++) for (let c = b + 1; c < K; c++)
      if ((adj[a][b] ? 1 : 0) + (adj[a][c] ? 1 : 0) + (adj[b][c] ? 1 : 0) >= 2) groups[2].push([a, b, c]);
    const fixedMk = P.fixedU.filter(f => f.T === 'market').length, ub = CAP * (K + fixedMk);
    // decisions in the format of the exact search (materialize needs kind / x / tiles / frees)
    const keepOpt = (k, T) => ({ kind: 'keep', tiles: E[k][T].slice(), frees: [] });
    const optOf = (k, T, kind, x) => (kind === 'new' ? { kind, x, tiles: [x], frees: E[k][T].slice() } : kind === 'destroy' ? { kind, tiles: [], frees: E[k][T].slice() } : keepOpt(k, T));
    let cur = { mSel: P.cities.map((_, k) => keepOpt(k, 'market')), stages: [], prods: [] };
    for (let k = 0; k < K; k++) for (const T of WS) cur.stages.push({ k, T, o: keepOpt(k, T) });
    const value = p => (p ? p.income * HUGE - ((p.wcost != null ? p.wcost : p.cost) * BIG + p.actions) : 0);
    let curP = materialize(P, cur, 'best'), curV = value(curP);
    let level = 0, gi = 0, sub = null, winStart = 0, swept = false, done = false, msBest = 0, complete = true, quickAlts = [];
    const job = { P, done: false, result: null, partial: null, combos: 0, large: true, version: 0 };
    // estimated ms until all four options are there (group search budget + every city alone + the payback search)
    job.eta = () => (job.done ? 0 : (done ? 0 : Math.max(0, t0 + budget - Date.now())) + (quickDone ? 0 : (K - qi) * cityMs + quickMs));
    const mk = () => ({ best: curP && curP.income > 0 ? curP : null, alts: quickAlts.slice(), ms: Date.now() - t0, msBest, stats: Object.assign({}, st), opts: P.o,
      cells: P.cells, owner: P.owner, cities: P.cities.map(ci => ({ c: ci.c, r: ci.r, name: ci.name, implicit: ci.implicit })),
      decision: cur, large: { cities: K, groups: groups.map(g => g.length), optimal: !!curP && curP.income >= ub, complete, ub } });
    job.partial = mk();
    // the small board around a group of cities: group territories as they are, the rest frozen in the current plan
    function subBoard(win, orig, inPlan) {
      const fin = new Map(); (orig ? [] : (inPlan || curP).final || []).forEach(f => fin.set(key(f.c, f.r), f.bld));
      const inWin = i => win.some(k => tilesOf[k].indexOf(i) >= 0);
      const core = []; win.forEach(k => tilesOf[k].forEach(i => core.push(cells[i])));
      const out = [];
      cells.forEach((x, i) => {
        if (!core.some(y => cheb(x, y) <= 4)) return;
        const o = raw[i], ci = win.find(k => P.cities[k].i === i);
        if (ci != null) { out.push({ c: x.c, r: x.r, terrain: 'city', name: o.name }); return; }
        if (inWin(i)) {
          const k = P.owner[i], cc = P.cities[k];
          out.push({ c: x.c, r: x.r, terrain: o.t, res: (o.crop ? ['crop'] : []).concat(o.ore ? ['ore'] : [], o.fruit ? ['fruit'] : []), bld: o.bld, own: key(cc.c, cc.r), noWs: o.noWs, sanct: o.sanct, animal: o.animal, keep: o.keep, lock: o.lock });
          return;
        }
        if (o.t === 'city') { out.push({ c: x.c, r: x.r, terrain: 'water', own: '-' }); return; } // another city: blocked
        const b = orig ? o.bld : fin.has(key(x.c, x.r)) ? fin.get(key(x.c, x.r)) : null;
        out.push({ c: x.c, r: x.r, terrain: b && BASE[b] ? BASE[b] : o.t, res: (o.crop ? ['crop'] : []).concat(o.ore ? ['ore'] : [], o.fruit ? ['fruit'] : []), bld: b, own: '-' });
      });
      return out;
    }
    // the exact sub-result → a global decision (cur with the group's choices replaced)
    function merge(win, sj, base) { return mergeD(win, sj.P, sj.bestDecision, base || cur); }
    function mergeD(win, SP, D, base) {
      if (!D) return null;
      const cur = base;
      const g = i => idx.get(key(SP.cells[i].c, SP.cells[i].r));
      const kOf = sk => P.cities.findIndex(ci => ci.c === SP.cities[sk].c && ci.r === SP.cities[sk].r);
      const n = { mSel: cur.mSel.slice(), stages: cur.stages.slice(), prods: [] };
      D.mSel.forEach((o, sk) => { const k = kOf(sk); if (win.indexOf(k) >= 0) n.mSel[k] = optOf(k, 'market', o.kind, o.kind === 'new' ? g(o.x) : null); });
      D.stages.forEach(s => {
        if (s.k < 0) return;
        const k = kOf(s.k); if (win.indexOf(k) < 0) return;
        const at = n.stages.findIndex(q => q.k === k && q.T === s.T);
        n.stages[at] = { k, T: s.T, o: optOf(k, s.T, s.o.kind, s.o.kind === 'new' ? g(s.o.x) : null) };
      });
      const winTile = new Set(); win.forEach(k => P.terrTiles[k].forEach(i => winTile.add(i)));
      n.prods = cur.prods.filter(q => !winTile.has(q.t)).concat(D.prods.map(q => ({ t: g(q.t), X: q.X })).filter(q => q.t != null));
      return n;
    }
    // ---- v29 quick option: every city alone (exact, all income levels) + Dinkelbach group search → fastest payback
    const SCQ = 1000, ratio = p => (p.cost * SCQ + p.actions) / p.income;
    const base0 = { mSel: cur.mSel.slice(), stages: cur.stages.slice(), prods: [] }; // keep everything
    const perCity = []; let qi = 0, quickDone = !!(opts && opts.quick === false), cityMs = 150;
    const quickMs = opts && opts.quickMs != null ? opts.quickMs : 4000;
    // generators: every heavy search runs in slices of ~25 ms, so the page stays responsive
    function* runSearch(SP, so) { const sr = makeSearch(SP, so); while (!sr.step(Date.now() + 25)) yield; return sr.best; }
    function* quickCity(k) {
      const sb = subBoard([k], true), SP = prepare(sb, opts);
      const Db = yield* runSearch(SP, { mode: 'cost' }); if (!Db) return null;
      const pb = materialize(SP, Db, 'x'); if (!(pb.income > 0)) return null;
      let Dr = Db, pr = pb;
      for (let L = pb.income - 1; L >= 1; L--) {
        const D = yield* runSearch(SP, { mode: 'cost', incCap: L }); if (!D) continue;
        const p = materialize(SP, D, 'x'); if (p.income > 0 && ratio(p) < ratio(pr)) { Dr = D; pr = p; }
      }
      return { k, ratio: ratio(pr), SP, raw: { Dr, Db } };
    }
    function combine(list, field) {
      // the chosen per-city decisions on top of "keep everything"
      let d = base0;
      for (const c of list) { const SP = c.SP, D = c.raw[field]; if (D) d = mergeD([c.k], SP, D, d); }
      return d;
    }
    // group search maximising λ·★ − w from a start decision (Dinkelbach step); returns the best plan found
    const wOfP = p => (p.wcost != null ? p.wcost : p.cost) * BIG + p.actions, rq = p => wOfP(p) / p.income;
    function* groupImprove(D0, p0, lam, until) {
      let D = D0, p = p0, v = lam * p0.income - wOfP(p0), improved = true;
      while (improved && Date.now() < until) {
        improved = false;
        for (const lev of [0, 1, 2]) for (const win of groups[lev]) {
          if (Date.now() > until) return { D, p };
          const j = createJob(subBoard(win, false, p), Object.assign({}, opts, { alts: false, incW: lam }));
          if (j.combos > MAX_COMBOS_EXACT) continue;
          const end = Math.min(until, Date.now() + perWin);
          let fin = false;
          while (!(fin = j.step(Math.min(end, Date.now() + 25))) && Date.now() < end) yield;
          if (!fin) continue;
          const n = mergeD(win, j.P, j.bestDecision, D); if (!n) continue;
          const pn = materialize(P, n, 'fast'), vn = lam * pn.income - wOfP(pn);
          if (pn.income > 0 && vn > v + 0.5) { D = n; p = pn; v = vn; improved = true; }
        }
      }
      return { D, p };
    }
    function* quickGen() {
      for (qi = 0; qi < K; qi++) {
        const tq = Date.now();
        let c = null; try { c = yield* quickCity(qi); } catch (e) { c = null; }
        perCity.push(c); cityMs = (cityMs + (Date.now() - tq)) / 2;
      }
      const best = curP; quickAlts = [];
      if (!best || !(best.income > 0)) return;
      const cands = [best];
      // Dinkelbach over the group search: λ = best ratio so far; a plan with λ·★ − cost > 0 pays back faster
      let D = cur, pl = best, lam = rq(best);
      const until = Date.now() + quickMs;
      for (let it = 0; it < 6 && Date.now() < until; it++) {
        const r = yield* groupImprove(D, pl, lam, until);
        if (r.p === pl || !(rq(r.p) < lam - 1e-9)) break;
        D = r.D; pl = r.p; lam = rq(pl); cands.push(pl);
      }
      const order = perCity.filter(Boolean).sort((a, b) => a.ratio - b.ratio);
      // plus: the cities alone, added in the order of their own payback (catches plans without neighbour synergy)
      for (let n = 1; n <= order.length; n++) {
        const p = materialize(P, combine(order.slice(0, n), 'Dr'), 'fast');
        if (p.income > 0) cands.push(p);
        yield;
      }
      let fast = null;
      for (const p of cands) if (!fast || rq(p) < rq(fast)) fast = p;
      if (fast && rq(best) <= rq(fast)) fast = null;
      if (fast) quickAlts.push(Object.assign(fast, { tag: 'fast', quick: true }));

    }
    let gen = null;
    job.step = function (deadline) {
      while (done && !quickDone) {
        if (!gen) gen = quickGen();
        let r; try { r = gen.next(); } catch (e) { r = { done: true }; quickAlts = []; }
        if (r.done) { quickDone = true; break; }
        if (Date.now() > deadline) return false;
      }
      if (done && quickDone) { job.done = true; job.result = mk(); job.partial = job.result; return true; }
      while (!done) {
        if (!sub) {
          if (Date.now() - t0 > budget) { done = true; complete = false; break; }
          if (gi >= groups[level].length) {
            if (swept) { level = 0; gi = 0; swept = false; continue; } // improvements → once more from single cities
            if (level >= 2) { done = true; break; }
            level++; gi = 0; continue;
          }
          const win = groups[level][gi++], j = createJob(subBoard(win), Object.assign({}, opts, { alts: false }));
          st.windows++;
          if (j.combos > MAX_COMBOS_EXACT) { st.skipped++; complete = false; continue; }
          sub = { win, j }; winStart = Date.now();
        }
        const fin = sub.j.step(Math.min(deadline, winStart + perWin));
        if (!fin) {
          if (Date.now() >= winStart + perWin) { st.skipped++; complete = false; sub = null; continue; } // too slow → skip this group
          return false;
        }
        const r = sub.j.result; if (r && r.stats) { st.combos += r.stats.combos; st.nodes += r.stats.nodes; st.leaves += r.stats.leaves; }
        const n = merge(sub.win, sub.j); sub = null;
        if (!n) continue;
        const p = materialize(P, n, 'best'), v = value(p);
        if (v > curV + 0.5) { cur = n; curP = p; curV = v; swept = true; st.improved++; msBest = Date.now() - t0; job.partial = mk(); job.version++; }
      }
      if (!quickDone) { job.partial = mk(); job.version++; return job.step(deadline); }
      job.done = true; job.result = mk(); job.partial = job.result;
      return true;
    };
    return job;
  }
  const MAX_COMBOS_EXACT = 20000;

  PP.market = { CAP, PROD, WS, WS_KEYS, UNIQUE, PRODS, BLDS, OPT_KEYS, DEF_COST, RANGE, HUGE, BIG, optimize, createJob, createLargeJob, materialize, solveOnce, prepare, incomeOf, territory, normRegion, inRegion, normCell, costs, fieldPath, prodPath };


  // ======================================================================== UI (browser only)
  if (typeof document === 'undefined') return;

  // Destroy is no item of data.js – registered here (map only, so the Costs ring does not list it)
  if (PP.ITEM && !PP.ITEM.destroy) PP.ITEM.destroy = { id: 'destroy', name: 'Destroy', icon: '💥', cost: 0, pop: 0, tech: 'construction', terrain: ['field', 'forest', 'mountain', 'water'], note: 'removes the building' };

  const EMOJI_FONT = '"Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji",system-ui,sans-serif';
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const esc = s => (PP.ui && PP.ui.esc ? PP.ui.esc(s) : String(s).replace(/[&<>"']/g, ch => '&#' + ch.charCodeAt(0) + ';'));
  const toast = m => PP.ui && PP.ui.toast && PP.ui.toast(m);
  const NAME = { field: 'Empty', forest: 'Forest', mountain: 'Mountain', water: 'Water', city: 'City', crop: 'Crop (for Farm)', ore: 'Metal', fruit: 'Fruit',
    lumber: 'Lumber Hut', plant: 'Grow Forest', fruitH: 'Harvest Fruit', other: 'Other building' };
  const nm = id => NAME[id] || (ITEM(id) || {}).name || ({ cloud: 'Cloud', space: 'Space', monument: 'Monument', enemy: 'Enemy territory', unit: 'Unit on it', ruin: 'Ruin' })[id] || id;
  const stepName = s => (s.item === 'destroy' ? 'Destroy ' + nm(s.what || 'building') : s.item === 'fruit' ? 'Harvest Fruit' : UNIQUE.indexOf(s.item) >= 0 || PRODS.indexOf(s.item) >= 0 ? 'Build ' + nm(s.item) : nm(s.item));
  const ICON = {
    field: '🟩', forest: '🌲', mountain: '⛰️', water: '🌊', city: '🏠', crop: '🌾', ore: '💎', fruit: '🍒',
    farm: '🌾', mine: '⛏️', lumber: '🪵', windmill: '🌬️', forge: '🔨', sawmill: '🪚', market: '🏪',
    destroy: '💥', clear: '🪓', burn: '🔥', plant: '🌱', other: '🏛️', space: '🌌', cloud: '☁️', monument: '🗽', enemy: '🚩', unit: '🧍', ruin: '🏛️',
  };
  const ICON_NAME = { ore: 'metal', plant: 'forest', destroy: null, clear: null, burn: null, other: null, enemy: null, unit: null, ruin: null };
  const iconName = id => (id in ICON_NAME ? ICON_NAME[id] : id);
  const hasIcon = id => { const n = iconName(id); return !!(n && PP.icons && PP.icons.has && PP.icons.has(n)); };
  function iconHtml(id, size) {
    if (hasIcon(id) && PP.icons.svg) { try { const s = PP.icons.svg(iconName(id), size || 18); if (s) return s; } catch (e) { /* emoji */ } }
    return ICON[id] || '▪️';
  }
  const WS_COL = { windmill: '#facc15', forge: '#fb923c', sawmill: '#a3e635' };
  const CITY_COL = ['#4cc9f0', '#ff70a6', '#b69cff', '#7bd389', '#ff9f43', '#f9f871', '#2ec4b6', '#e76f51', '#a0c4ff', '#d4a373', '#ff4d6d', '#c0ca33'];
  // "built" marks: deep emerald + diagonal hatching – no city, workshop, Market or level colour is anywhere near it
  const BUILT_COL = '#16a34a', BUILT_FILL = 'rgba(22,163,74,.5)', BUILT_DARK = 'rgba(8,60,28,.95)';
  // v49: already there before the plan (painted in ②): same green, but paler and hatched the other way (\\\)
  const PRE_COL = 'rgba(22,163,74,.75)', PRE_FILL = 'rgba(22,163,74,.22)', PRE_DARK = 'rgba(8,40,22,.85)';
  // v52 (tester): neighbouring cities never get look-alike colours – each city keeps its usual colour unless a city
  // within 5 tiles (territories can touch) already has a similar one; then it takes the colour farthest from its neighbours
  const colRGB = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16));
  const colDist = (a, b) => { const x = colRGB(a), y = colRGB(b), rm = (x[0] + y[0]) / 2, dr = x[0] - y[0], dg = x[1] - y[1], db = x[2] - y[2]; return Math.sqrt((2 + rm / 256) * dr * dr + 4 * dg * dg + (2 + (255 - rm) / 256) * db * db); };
  let colMap = null, colSig = '';
  function cityColMap() {
    const l = selCities(), sig = l.map(s => s.c + ',' + s.r).join(';');
    if (colMap && sig === colSig) return colMap;
    colSig = sig; colMap = [];
    l.forEach((s, k) => {
      const nb = []; l.forEach((o, j) => { if (j < k && Math.max(Math.abs(o.c - s.c), Math.abs(o.r - s.r)) <= 5) nb.push(colMap[j]); });
      const minD = col => nb.reduce((v, n) => Math.min(v, colDist(col, n)), 1e9);
      let col = CITY_COL[k % CITY_COL.length];
      if (minD(col) < 150) col = CITY_COL.slice().sort((a, b) => minD(b) - minD(a))[0];
      colMap.push(col);
    });
    return colMap;
  }
  const cityCol = k => { const kk = k >= 0 ? k : 0, m = cityColMap(); return m[kk] || CITY_COL[kk % CITY_COL.length]; };
  const TER_B = ['field', 'forest', 'mountain', 'water', 'space', 'cloud', 'city'];
  const RES_B = ['crop', 'ore', 'fruit'];
  const BLD_B = ['farm', 'mine', 'lumber', 'windmill', 'forge', 'sawmill', 'market'];
  const BRUSH = TER_B.concat(RES_B, BLD_B, ['monument', 'enemy', 'unit', 'ruin']);
  // v50 three rows: what the tile is · what is built on it · the rest (as suggested by a player)
  // v52 (tester feedback): Cloud, Space and Monument are used all the time → three own tiles in Terrain
  const PAL_ROWS = [['field', 'forest', 'crop', 'fruit', 'mountain', 'ore', 'water', 'cloud', 'space', 'monument'], ['lumber', 'sawmill', 'farm', 'windmill', 'mine', 'forge', 'market'],
    ['city', 'enemy', 'unit', 'ruin']];
  // v50 the brushes behind three tabs – only one group open at a time
  // v52 (user, B8): no tabs any more – all brushes at once, smaller, in chains (terrain → resource → producer → workshop)
  const PAL_ORDER = ['field', 'forest', 'lumber', 'sawmill', 'fruit', 'crop', 'farm', 'windmill',
    'mountain', 'ore', 'mine', 'forge', 'market', 'water', 'cloud', 'space',
    'monument', 'city', 'enemy', 'unit', 'ruin'];
  const PAL_TABS = [['ter', '', 'Terrain'], ['bld', '', 'Buildings'], ['oth', '', 'Other']];
  const palTabOf = id => (PAL_ROWS[1].indexOf(id) >= 0 ? 'bld' : PAL_ROWS[2].indexOf(id) >= 0 ? 'oth' : 'ter');
  const BRUSH_LABEL = { field: 'Empty', forest: 'Forest', mountain: 'Mountain', water: 'Water', space: 'Space', cloud: 'Cloud', monument: 'Monument', city: 'City', crop: 'Crop', ore: 'Metal', fruit: 'Fruit', enemy: 'Enemy', unit: 'Unit', ruin: 'Ruin',
    farm: 'Farm', mine: 'Mine', lumber: 'Lumber', windmill: 'Windmill', forge: 'Forge', sawmill: 'Sawmill', market: 'Market' };
  const RES_TER = { crop: 'field', fruit: 'field', ore: 'mountain' };
  const OPT_LABEL = { clear: ['🪓', 'Clear Forest', '+1 ★'], burn: ['🔥', 'Burn Forest', '→ Crop'], grow: ['🌱', 'Grow Forest', 'Empty → Forest'],
    destroy: ['💥', 'Destroy buildings', 'move / replace'], produce: ['🏗️', 'Forbid new Farms, Mines, Lumber Huts', ''] };
  const TECH_OF_WS = { windmill: 'Construction', forge: 'Smithery', sawmill: 'Mathematics' }; // fallback when PP.TECH is missing

  const ui = { step: 1, brush: 'forest', paint: null, alt: 0, sel: null, entered: false, borders: false, edit: null, only: null, view: null, sim: null, chk: null, chkSkip: null, hl: null, growMenu: false, techMenu: false };
  const S = () => PP.state;
  // state.market: { cities: [{ c, r, rad: 1|2, made? }], edits: { 'c,r': 1 (added) | 0 (removed, old) | 'c,r' / 'e:c,r' (given to) | '-c,r|…' (taken away from) }, touched, opts }
  // (v16 had a rectangle `region`; now always false – core resets it to null when a new screenshot is loaded)
  function M() {
    const st = S();
    if (!st.market || typeof st.market !== 'object') st.market = {};
    const m = st.market;
    if (!m.opts || typeof m.opts !== 'object') m.opts = {};
    // steps the player has marked as built (checklist only – the plan is not computed again): { 'c,r:item': 1 }
    if (!m.done || typeof m.done !== 'object' || Array.isArray(m.done)) m.done = {};
    if (!m.lock || typeof m.lock !== 'object' || Array.isArray(m.lock)) m.lock = {}; // v53 locked tiles (see withLock)
    // v52 (tester D5): Clear / Burn / Grow / Destroy are off until switched on (new games); new producers stay allowed
    // (shown as "Forbid new Farms, Mines, Lumber Huts", off); the workshops you can build stay on
    const OFF_DEF = ['clear', 'burn', 'grow', 'destroy'];
    for (const k of OPT_KEYS.concat(WS_KEYS)) if (typeof m.opts[k] !== 'boolean') m.opts[k] = OFF_DEF.indexOf(k) < 0;
    // once for every saved game (they were saved when all were on by default): to the new defaults – after that what you set stays
    if (m.opts.elyForce != null) delete m.opts.elyForce; // v52 (user): the switch was removed again
    if (typeof m.opts.elyrion !== 'boolean') m.opts.elyrion = false; // v53 (user): "I play Elyrion" is off until you switch it on
    if (m.optsV !== 2) { OFF_DEF.forEach(k => { m.opts[k] = false; }); m.opts.produce = true; m.optsV = 2; }
    if (!st.tiles || typeof st.tiles !== 'object' || Array.isArray(st.tiles)) st.tiles = {};
    if (!Array.isArray(st.cities)) st.cities = [];
    // region === false: v17 state. null: fresh state or a new screenshot (core resets it) → start over.
    // A v16 rectangle → the cities inside it with the old territory (radius 2). (Not deleted: core would re-add null.)
    if (m.region !== false) {
      const reg = normRegion(m.region);
      m.cities = []; m.edits = {}; m.done = {}; m.lock = {}; m.touched = false;
      m.enemies = []; m.enemyT = []; m.unitT = []; m.ruinT = []; m.noRuin = []; delete m.growUndo; // v51: these belong to the old screenshot too (an old enemy city showed up at a random place)
      if (reg) {
        st.cities.forEach(ci => { if (ci && inRegion(reg, ci.c, ci.r) && noCity().indexOf(key(ci.c, ci.r)) < 0) m.cities.push({ c: ci.c, r: ci.r, rad: 2 }); });
        m.touched = true;
      }
      m.region = false;
    }
    if (!Array.isArray(m.cities)) m.cities = [];
    m.cities = m.cities.filter(x => x && Number.isInteger(x.c) && Number.isInteger(x.r));
    m.cities.forEach(x => { if (x.rad !== 2) x.rad = 1; });
    if (!m.edits || typeof m.edits !== 'object' || Array.isArray(m.edits)) m.edits = {};
    // v49 enemy cities (tapped in ①): their territory is left out of ours and of Border Growth
    if (!Array.isArray(m.enemies)) m.enemies = [];
    m.enemies = m.enemies.filter(x => x && Number.isInteger(x.c) && Number.isInteger(x.r));
    // v55 (user): an old "taken away" tile (0 = nobody's, not even a 5×5 placed later) → taken away only from the city it
    // belonged to: the nearest city / enemy city whose territory square covers it
    for (const k of Object.keys(m.edits)) {
      if (m.edits[k] !== 0) continue;
      const [c, r] = k.split(',').map(Number); if (!isFinite(c) || !isFinite(r)) continue;
      const cov = m.cities.map(x => ({ x, who: x.c + ',' + x.r, rad: x.grow > 0 ? 2 : x.rad })).concat(m.enemies.map(x => ({ x, who: 'e:' + x.c + ',' + x.r, rad: x.rad === 2 ? 2 : 1 })))
        .map(o => ({ who: o.who, d: Math.max(Math.abs(o.x.c - c), Math.abs(o.x.r - r)), e: Math.hypot(o.x.c - c, o.x.r - r), rad: o.rad })).filter(o => o.d <= o.rad);
      if (!cov.length) continue;
      const best = Math.min(...cov.map(o => o.d * 100 + o.e));
      m.edits[k] = '-' + cov.filter(o => o.d * 100 + o.e <= best + 1e-9).map(o => o.who).join('|');
    }
    // v50 single tiles marked as enemy territory in ② (their city is off the screenshot, or the border isn't a square)
    if (!Array.isArray(m.enemyT)) m.enemyT = [];
    m.enemyT = m.enemyT.filter(k => typeof k === 'string' && /^-?\d+,-?\d+$/.test(k));
    // v50 "a unit stands here" (② Unit brush) – only the mark; used for the resources under it and sent for training
    if (!Array.isArray(m.unitT)) m.unitT = [];
    m.unitT = m.unitT.filter(k => typeof k === 'string' && /^-?\d+,-?\d+$/.test(k));
    // v52 ② "Ruin" brush: ruinT = a ruin marked by hand, noRuin = a detected ruin that isn't one
    // v52 (A7): planned Border Growth was stored as 5×5 + grow – today the city is 3×3 (the plan keeps the growth)
    m.cities.forEach(sc => { if (sc && sc.grow > 0 && sc.rad === 2) sc.rad = 1; });
    ['ruinT', 'noRuin'].forEach(f => { if (!Array.isArray(m[f])) m[f] = []; m[f] = m[f].filter(k => typeof k === 'string' && /^-?\d+,-?\d+$/.test(k)); });
    return m;
  }
  const enemyAt = (c, r) => M().enemies.find(e => e.c === c && e.r === r) || null;
  // v51: only enemy cities that are still a city on this screenshot count (and are drawn)
  const liveEnemies = () => M().enemies.filter(e => isCityAt(e.c, e.r));
  // tiles of the enemy cities' territories – v53: worked out in area() (their 5×5 never takes tiles that are already ours)
  const enemyTiles = () => new Set(area().enemy.keys());
  const build = () => S().build || (S().build = {});
  const placements = () => { const b = build(); if (!Array.isArray(b.placements)) b.placements = []; return b.placements; };
  const noCity = () => { const b = build(); if (!Array.isArray(b.noCity)) b.noCity = []; return b.noCity; };
  const cityEntry = (c, r) => (Array.isArray(S().cities) ? S().cities.find(x => x && x.c === c && x.r === r) : null) || null;

  // terrain suggestion from the screenshot (only on request)
  const TERRAINS = ['field', 'forest', 'mountain', 'water', 'ocean', 'cloud', 'space'];
  // effective tile: { c, r, terrain, res, bld, stored, name?, cityId? } – unmarked tiles count as Empty
  // v53: terrain of an unmarked tile from the screenshot (tile network js/tilecnn.js, in the browser) → { terrain, conf, sure }
  // Cloud / space / foreign cities and villages count as unusable (water). Cached per screenshot + grid. The old random
  // forests (js/tilemodel-data.js) are gone: until the network is done nothing is filled in ("Recognising tiles…").
  let autoMemo = { sig: '', m: new Map() };
  // v53: result of the tile network → the same shape as below. Thresholds from the 5-fold check by screenshot
  // (cnn/thr.py): terrain sure ≥ 0.9 → 91 % of the tiles, 1.5 % of them wrong; a resource / building only when the
  // network is sure (precision ≈ 85–97 % on hand-labelled tiles). Windmill / forge are not recognised reliably yet.
  const CNN = { SURE: 0.9, RES: { fruit: 0.8, crop: 0.6, metal: 0.8 }, BLD: { farm: ['field', 0.7], lumber: ['forest', 0.8], mine: ['mountain', 0.8], sawmill: ['field', 0.8], market: ['field', 0.7] } };
  // v53: the network's resource / building probabilities in the shape the old models had (for the "what else could it be" list)
  function cnnSub(q, t) {
    if (t === 'field') { const f = q.res.fruit, c = q.res.crop, n = Math.max(0, 1 - f - c); const s = f + c + n || 1; return { res: { fruit: f / s, crop: c / s, none: n / s }, bld: { farm: q.bld.farm } }; }
    if (t === 'mountain') return { res: { metal: q.res.metal, none: 1 - q.res.metal } };
    return { bld: { lumber: q.bld.lumber } };
  }
  function cnnTile(q) {
    const CN = PP.tilecnn, pr = {}; let best = 0;
    CN.TER.forEach((t, i) => { if (q.ter[i] > q.ter[best]) best = i; });
    const P = i => +q.ter[i].toFixed(3);
    Object.assign(pr, { field: P(0), forest: P(1), mountain: P(2), water: +(q.ter[3] + q.ter[4] + q.ter[5]).toFixed(3), cloud: P(6), outside: P(7) });
    const m = CN.TER[best], conf = q.ter[best];
    const t = /^(field|forest|mountain|water)$/.test(m) ? m : m === 'edge' ? 'space' : 'water';   // black space around the map: never usable, so no need to ask
    let res = null, resConf = 0;
    CN.RES.forEach((r, i) => { const th = CNN.RES[r], rt = r === 'metal' ? 'mountain' : 'field'; if (th && rt === t && q.res[i] >= th && q.res[i] > resConf) { res = r === 'metal' ? 'ore' : r; resConf = q.res[i]; } });
    let bld = null, bi = 0; q.bld.forEach((v, i) => { if (v > q.bld[bi]) bi = i; });
    const bn = CN.BLD[bi], br = CNN.BLD[bn]; if (br && br[0] === t && q.bld[bi] >= br[1]) bld = bn;
    if (bld === 'farm') { res = 'crop'; resConf = Math.max(resConf, q.res[1]); }
    else if (bld === 'mine') { res = 'ore'; resConf = Math.max(resConf, q.res[2]); }
    else if (bld && bld !== 'lumber') res = null;   // a building stands on the tile, no free resource
    const sub = { res: { fruit: q.res[0], crop: q.res[1], metal: q.res[2] }, bld: { farm: q.bld[2], lumber: q.bld[1] } };
    return { terrain: t, model: m, conf: +conf.toFixed(3), probs: pr, bld, resConf, sure: conf >= CNN.SURE || m === 'edge', res: res ? [res] : [], cloud: m === 'cloud', cnn: sub, monument: bn === 'monument' && q.bld[bi] >= 0.7 };
  }
  if (PP.tilecnn) PP.tilecnn.onDone(() => { autoMemo = { sig: '', m: new Map() }; PP.board.redraw(); PP.app.refresh(); });
  const gridSig = (P, g) => [P.w, P.h, g.ox, g.oy, g.ux, g.uy, g.vx, g.vy].map(v => (+v).toFixed(2)).join(',');
  // the network's results for this screenshot + grid: Map | null (still recognising – started if needed) | false (none)
  const cnnMap = () => (PP.tilecnn ? PP.tilecnn.current() : false);
  const detecting = () => cnnMap() === null;
  function autoTerrain(c, r) {
    const g = S().grid;
    if (!g || !PP.board || !PP.board.pixels || S().board !== 'image') return null;
    const P = PP.board.pixels(); if (!P) return null;
    const sig = gridSig(P, g);
    if (autoMemo.sig !== sig || autoMemo.src !== P.src) autoMemo = { sig, src: P.src, m: new Map() };
    const k = key(c, r);
    if (autoMemo.m.has(k)) return autoMemo.m.get(k);
    const ctr = PP.grid.center(c, r), w = Math.abs(g.ux - g.vx);
    let out = null;
    // v33: a tile whose centre is not on the screenshot is outside the map → Space (never part of a territory)
    if (!(ctr.x >= 0 && ctr.y >= 0 && ctr.x < P.w && ctr.y < P.h)) { out = { terrain: 'space', model: 'outside', conf: 1, sure: true, res: [] }; autoMemo.m.set(k, out); return out; }
    try {
      // v53: the tile network (js/tilecnn.js) – all tiles at once in the background; nothing until it is done
      const cm = cnnMap(), cq = cm && cm.get(k);
      if (!cq) return null;                        // not cached: comes once the network is done
      out = cnnTile(cq);
      // v52: a ruin on the tile (template match, js/ruinmodel.js) – the terrain under it is often guessed wrong and the
      // rubble looks like fruit, so the tile is "please check" and gets no resource / building from the detection
      const RM = PP.ruinmodel;
      if (out && RM && /^(field|forest|mountain)$/.test(out.terrain)) { const rs = RM.score(P, ctr.x, ctr.y, w); out.ruinScore = rs; if (rs >= RM.SURE) out.ruin = true; }
    } catch (e) { out = null; }
    autoMemo.m.set(k, out);
    return out;
  }
  // v52: a ruin on the tile – marked by hand (② Ruin brush) or detected and not removed by hand
  const ruinAt = (c, r, a) => { const m = S().market, k = key(c, r); if (!m) return !!(a && a.ruin); if (Array.isArray(m.ruinT) && m.ruinT.indexOf(k) >= 0) return true; return !!(a && a.ruin) && !(Array.isArray(m.noRuin) && m.noRuin.indexOf(k) >= 0); };
  const unitMarked = (c, r) => { const m = S().market; return !!(m && Array.isArray(m.unitT) && m.unitT.indexOf(key(c, r)) >= 0); };
  function cellAt(c, r) {
    const k = key(c, r), t = S().tiles[k], ce = cityEntry(c, r);
    if ((ce || (t && t.city)) && noCity().indexOf(k) < 0) {
      return { c, r, terrain: 'city', res: [], bld: null, stored: true, name: (ce && ce.name) || '', cityId: ce ? ce.id : null };
    }
    if (t && t.src !== 'auto') {
      if (t.bld === 'monument') return { c, r, terrain: 'water', res: [], bld: null, stored: true, monument: true }; // v41: nothing can be built, can't be destroyed
      let ter = TERRAINS.indexOf(t.terrain) >= 0 ? t.terrain : 'field';
      const cloud = ter === 'cloud';           // v37: marked as Cloud (not explored) – nothing is built there, like water
      if (ter === 'ocean' || ter === 'cloud') ter = 'water';
      if (t.mk === 'blocked' && ter === 'field') ter = 'water'; // v13 "Blocked"
      const res = (Array.isArray(t.res) ? t.res : []).filter(q => RES_TER[q] === ter);
      const bld = t.bld ? (BLDS.indexOf(t.bld) >= 0 ? t.bld : 'other') : null;
      return { c, r, terrain: ter, res, bld, other: bld === 'other' ? t.bld : null, stored: true, cloud, ruin: ruinAt(c, r, null) };
    }
    const a = autoTerrain(c, r);
    // v49: a unit on the tile is often taken for fruit (10 % of the fields with a unit vs 1 % without, 52 labelled
    // screenshots) – where a unit stands (Units tool), a fruit / crop needs ≥ 0.8 (then 0 of 30 wrong)
    const unitHere = a && a.res && a.res.length && a.resConf < 0.8 && ((Array.isArray(S().units) && S().units.some(u => u && u.c === c && u.r === r)) || unitMarked(c, r));
    // v52: under a ruin the terrain is often guessed wrong and the rubble looks like fruit → "please check", no resource / building
    if (a && ruinAt(c, r, a)) return { c, r, terrain: a.terrain, res: [], bld: null, stored: false, auto: true, unsure: true, conf: a.conf, cloud: false, ruin: true };
    if (a && a.monument && a.sure) return { c, r, terrain: 'water', res: [], bld: null, stored: false, auto: true, monument: true, conf: a.conf }; // v53: detected monument
    if (a) return { c, r, terrain: a.terrain, res: a.bld === 'farm' ? ['crop'] : unitHere ? a.res.filter(q => q === 'ore') : a.res || [], bld: a.bld || null, stored: false, auto: true, unsure: !a.sure, conf: a.conf, cloud: !!(a.cloud && a.sure) };
    return { c, r, terrain: 'field', res: [], bld: null, stored: false };
  }
  // ------------------------------------------------------------------ planning area = territories of the selected cities
  const isCityAt = (c, r) => cellAt(c, r).terrain === 'city';
  const selCities = () => M().cities.filter(s => isCityAt(s.c, s.r));
  const selAt = (c, r) => M().cities.find(s => s.c === c && s.r === r) || null;
  // nearest city: Chebyshev, then Euclid, then first selected
  function nearestOf(c, r, list) {
    let best = null, bd = 0, be = 0;
    for (const ci of list) {
      const dc = Math.abs(c - ci.c), dr = Math.abs(r - ci.r), d = Math.max(dc, dr), e = dc * dc + dr * dr;
      if (!best || d < bd || (d === bd && e < be)) { best = ci; bd = d; be = e; }
    }
    return best;
  }
  // { cities: [{ c, r, rad, name, k }], owner: Map 'c,r' → k, base: Set (inside some radius), ownerOf(c, r), has(c, r) }
  // Base territory: every tile within the city's radius (3×3 / 5×5), nearest selected city wins; foreign city tiles
  // are left out. Edits: 0 removes a base tile, 1 adds a tile (to the nearest selected city).
  // grow: 'c,r' of a city whose territory is taken as 5×5 (v29: "what if this city gets Border Growth?"), a Set of
  // them (they grow at the same time), or an Array (v47: they grow in this order).
  // v47 like in the game: a city that grows only gets the tiles nobody owns yet – the 3×3 of the other cities stay
  // theirs, and of two growing cities the one that grows first gets the tiles between them (same time: the nearer one).
  // Cities of the plan with sc.grow = n (Border Growth planned, n = order) grow the same way after the others.
  // A.ring: tiles a city only gets by growing (no new workshops of the types in ringNoWs() there)
  // v55: border edits – 'c,r' / 'e:c,r' = given to that city, '-k1|k2' = taken away from those cities, 0 = nobody's (old)
  const remOf = v => (typeof v === 'string' && v[0] === '-' ? v.slice(1).split('|') : []);
  const remAdd = (v, who) => { const l = remOf(v); if (l.indexOf(who) < 0) l.push(who); return '-' + l.join('|'); };
  const remDrop = (m, who) => { for (const k in m.edits) { const l = remOf(m.edits[k]); if (l.indexOf(who) < 0) continue; const n = l.filter(x => x !== who); if (n.length) m.edits[k] = '-' + n.join('|'); else delete m.edits[k]; } };
  function area(grow) {
    const m = M(), sel = selCities();
    const seqOf = (s, k) => {
      if (Array.isArray(grow)) { const i = grow.indexOf(k); if (i >= 0) return i + 1; }
      else if (grow instanceof Set ? grow.has(k) : grow === k) return 1;
      // v52 (A7): planned Border Growth (sc.grow, the city stays 3×3 today) is part of the plan – step ① shows the
      // cities as they are today; grow === 'plan' asks for the planned territories wherever it is called
      if (s.grow > 0 && grow !== 'plan' && ui.step === 1) return 0;
      return s.grow > 0 ? 100 + s.grow : 0;
    };
    const cities = sel.map((s, k) => {
      const ce = cityEntry(s.c, s.r), ck = key(s.c, s.r), seq = seqOf(s, ck);
      return { c: s.c, r: s.r, rad: seq ? 2 : s.rad, rad0: seq ? 1 : s.rad, seq, name: (ce && ce.name) || '', k, implicit: false };
    });
    const owner = new Map(), base = new Set(), ring = new Set(), cand = new Map();
    const cityK = new Map(cities.map(ci => [key(ci.c, ci.r), ci.k]));
    // v53 enemy territories (user): their 3×3, tiles marked as enemy in ②, tiles given to them in "Edit borders"
    // ('e:c,r'); a tile taken away (0) or given to one of our cities is not theirs. Their 5×5 ring comes after our
    // territories of today – growing never takes tiles a city already has (in the game the same).
    const enT = new Map(), enRing = new Set(), liveE = liveEnemies(), liveEK = new Set(liveE.map(e => key(e.c, e.r)));
    const ourEdit = k => typeof m.edits[k] === 'string' && cityK.has(m.edits[k]);
    const enFree = k => m.edits[k] !== 0 && !ourEdit(k) && !cityK.has(k);
    // v55 (user): a tile taken away from a city is only not THAT city's ('-c,r' / '-e:c,r', several joined by '|') –
    // another city's 3×3 / 5×5 can still have it (old saves: 0 = nobody's)
    const notFor = (k, who) => remOf(m.edits[k]).indexOf(who) >= 0;
    for (const e of liveE) for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
      const k = key(e.c + dc, e.r + dr);
      if (!enT.has(k) && ((enFree(k) && !notFor(k, 'e:' + key(e.c, e.r))) || (!dc && !dr))) enT.set(k, key(e.c, e.r));
    }
    for (const k of m.enemyT) if (!enT.has(k) && enFree(k)) enT.set(k, '');
    for (const k of Object.keys(m.edits)) { const v = m.edits[k]; if (typeof v === 'string' && v.startsWith('e:') && liveEK.has(v.slice(2)) && !cityK.has(k)) enT.set(k, v.slice(2)); }
    const blocked = (k, t) => enT.has(k) || isCityAt(t.c, t.r) || m.edits[k] === 0 || cellAt(t.c, t.r).terrain === 'space';
    for (const ci of cities) {
      for (let dr = -ci.rad; dr <= ci.rad; dr++) for (let dc = -ci.rad; dc <= ci.rad; dc++) {
        const k = key(ci.c + dc, ci.r + dr);
        if (!cand.has(k)) cand.set(k, { c: ci.c + dc, r: ci.r + dr, by: [], grow: [] });
        (Math.max(Math.abs(dc), Math.abs(dr)) <= ci.rad0 ? cand.get(k).by : cand.get(k).grow).push(ci);
      }
    }
    // today's territories (before any planned growth)
    for (const [k, t] of cand) {
      if (cityK.has(k)) { owner.set(k, cityK.get(k)); continue; }
      if (isCityAt(t.c, t.r)) continue; // someone else's city
      base.add(k);
      const by = t.by.filter(ci => !notFor(k, key(ci.c, ci.r)));
      if (!by.length || blocked(k, t)) continue;
      // v44: a tile given to a city in "Edit borders" belongs to that city, else to the nearest one
      const as = typeof m.edits[k] === 'string' && cityK.has(m.edits[k]) ? cityK.get(m.edits[k]) : null;
      owner.set(k, as != null ? as : nearestOf(t.c, t.r, by).k);
    }
    if (cities.length) {
      for (const k of Object.keys(m.edits)) {
        const v = m.edits[k];
        if (!(v === 1 || typeof v === 'string') || owner.has(k) || (cand.has(k) && cand.get(k).by.length)) continue;
        // v49: a tile added to a city that is not selected any more is left out – it used to go to the nearest other city
        // (a cut-off strip far from that city's territory)
        if (typeof v === 'string' && !cityK.has(v)) continue;
        if (enT.has(k)) continue; // v49: inside an enemy city's territory
        const [c, r] = k.split(',').map(Number);
        if (!isFinite(c) || !isFinite(r) || isCityAt(c, r) || cellAt(c, r).terrain === 'space') continue;
        owner.set(k, typeof v === 'string' && cityK.has(v) ? cityK.get(v) : nearestOf(c, r, cities).k);
      }
    }
    // v53: enemy cities on 5×5 – the ring takes only tiles nobody has today
    for (const e of liveE) {
      if (e.rad !== 2) continue;
      for (let dr = -2; dr <= 2; dr++) for (let dc = -2; dc <= 2; dc++) {
        const k = key(e.c + dc, e.r + dr);
        if (enT.has(k) || owner.has(k) || !enFree(k) || notFor(k, 'e:' + key(e.c, e.r)) || isCityAt(e.c + dc, e.r + dr) || cellAt(e.c + dc, e.r + dr).terrain === 'space') continue;
        enT.set(k, key(e.c, e.r)); enRing.add(k);
      }
    }
    // Border Growth, step by step: each step takes the free tiles of its 5×5
    const seqs = [...new Set(cities.filter(ci => ci.seq).map(ci => ci.seq))].sort((a, b) => a - b);
    for (const q of seqs) {
      const claim = [];
      for (const [k, t] of cand) {
        if (owner.has(k) || blocked(k, t)) continue;
        const gs = t.grow.filter(ci => ci.seq === q && !notFor(k, key(ci.c, ci.r))); if (!gs.length) continue;
        claim.push([k, nearestOf(t.c, t.r, gs).k]);
      }
      claim.forEach(([k, own]) => { owner.set(k, own); ring.add(k); });
    }
    const ownerOf = (c, r) => { const v = owner.get(key(c, r)); return v === undefined ? -1 : v; };
    return { cities, owner, base, ring, ownerOf, has: (c, r) => owner.has(key(c, r)), implicit: false, n: owner.size, enemy: enT, enemies: liveE };
  }
  const terr = area;
  const inArea = (c, r) => area().has(c, r);
  // v31 the extra ring every 3×3 city would get with Border Growth: tiles of the "all grown" area that are not in
  // today's area. They can be marked in ② (only the Border Growth check uses them). → { A, keys: Map 'c,r' → city k }
  function ringInfo() {
    const A = area(), small = A.cities.filter(ci => ci.rad === 1), keys = new Map();
    if (!small.length) return { A, keys, G: null };
    const G = area(new Set(small.map(ci => key(ci.c, ci.r))));
    for (const [k, own] of G.owner) {
      if (A.owner.has(k)) continue;
      const [c, r] = k.split(',').map(Number);
      if (!isCityAt(c, r)) keys.set(k, own);
    }
    return { A, keys, G };
  }
  const inRing = (c, r) => ringInfo().keys.has(key(c, r));
  // paintable: everything inside a radius (also Space tiles, so they can be changed back), today's and grown
  const inPaint = (c, r) => { const k = key(c, r), R = ringInfo(); return R.A.base.has(k) || R.A.owner.has(k) || (R.G && R.G.base.has(k)); };
  // tiles inside a radius that are Space (outside the map) – shown in ② so they can be corrected
  function spaceKeys() {
    const R = ringInfo(), out = new Set();
    [R.A.base].concat(R.G ? [R.G.base] : []).forEach(B => B.forEach(k => { const [c, r] = k.split(',').map(Number); if (cellAt(c, r).terrain === 'space') out.add(k); }));
    return out;
  }
  const ringCells = () => [...ringInfo().keys.keys()].map(k => { const [c, r] = k.split(',').map(Number); return Object.assign(cellAt(c, r), { ring: true }); });
  const RING_COL = 'rgba(190,255,120,.85)'; // dashed outline of the Border Growth ring in ②
  // per city: ring tiles you have not marked yourself, and how many of them the detection is unsure about
  function ringStats() {
    const out = {};
    for (const [k, own] of ringInfo().keys) {
      const [c, r] = k.split(',').map(Number), x = cellAt(c, r), o = out[own] || (out[own] = { n: 0, open: 0, unsure: 0 });
      // only tiles the detection is unsure about (the ones with ?) – a sure detection or your own mark is fine
      o.n++; if (!x.stored && x.unsure) { o.open++; o.unsure++; }
    }
    return out;
  }
  function areaCells(A) {
    A = A || area();
    const out = [];
    for (const [k, own] of A.owner) {
      const [c, r] = k.split(',').map(Number), x = cellAt(c, r), ci = A.cities[own];
      if (x.terrain !== 'city') x.own = key(ci.c, ci.r);
      if (A.ring && A.ring.has(k) && x.terrain !== 'city' && ringNoWs().length) x.noWs = ringNoWs();
      out.push(x);
    }
    out.sort((a, b) => a.r - b.r || a.c - b.c);
    return out;
  }
  const optCellsRaw = list => { const SR = sanctReserve();
    return list.map(x => { if (x.terrain === 'city') return { c: x.c, r: x.r, terrain: 'city', name: x.name };
      const o = { c: x.c, r: x.r, terrain: x.terrain, res: x.res, bld: x.bld, own: x.own, noWs: x.noWs };
      if (SR) { const k = key(x.c, x.r); if (SR.sanct.has(k)) o.sanct = true; if (SR.animal.has(k)) o.animal = true; }
      return o; }); };
  // v52 (E6, user: "with Elyrion a Lumber Hut on a forest takes the animals' place – that weakens the Sanctuary a lot"):
  // two passes. 1) the plan as usual. 2) per city: Sanctuary on its best free tile with every forest around it kept for
  // animals (Lumber Huts of the plan there taken away) vs. the plan's Lumber Huts + a Sanctuary on what is left – the
  // Market ★ the plan loses (counted exactly on its layout) against the animals won. Cities where the Sanctuary wins keep
  // that tile and those forests free, and the plan is made again with that (it can only get better: the first plan minus
  // those Lumber Huts is still possible). opts.elyLumber: no reservation at all.
  let noRes = false, elyDec = null;
  function sanctReserve() {
    const m = M(); if (noRes || !m.opts.elyrion) return null;
    const fs = elyFreeSig();
    if (!elyDec && m.elyDec) { const d = m.elyDec; elyDec = { sig: d.sig, res: d.by ? { sanct: new Set(d.sanct), animal: new Set(d.animal), by: d.by } : null }; } // kept in the game
    return elyDec && elyDec.sig === fs ? elyDec.res : null;
  }
  const elyFreeSig = () => { noRes = true; try { return planSig(); } finally { noRes = false; } };
  // best Sanctuary of city k on layout F (keys of tiles taken = blocked) → { c, r, spots, inc }
  function sanctBest(TA, F, k, okForest, blocked) {
    let best = null;
    for (const [kk, o] of TA.owner) {
      if (o !== k || blocked.has(kk) || F.has(kk)) continue;
      const [c, r] = kk.split(',').map(Number), x = cellAt(c, r);
      if (x.bld || ['field', 'forest', 'mountain'].indexOf(x.terrain) < 0) continue;
      const spots = NB.map(([dc, dr]) => [c + dc, r + dr]).filter(([a, b]) => okForest(a, b) && !blocked.has(key(a, b)));
      const n = Math.min(CAP, spots.length), sc = n * 10 + (x.terrain === 'mountain' && !(x.res || []).includes('ore') ? 3 : x.terrain === 'forest' ? 2 : 0);
      if (n > 0 && (!best || sc > best.sc)) best = { c, r, k, sc, spots: spots.slice(0, CAP), inc: n };
    }
    return best;
  }
  function elyDecide(p) {
    const TA = area('plan'), F = new Map(); (p.final || []).forEach(f => F.set(key(f.c, f.r), f.bld));
    const land = (a, b) => TA.ownerOf(a, b) >= 0 && cellAt(a, b).terrain === 'forest' && !cellAt(a, b).bld;
    const sanct = new Set(), animal = new Set(), by = [], blocked = new Set();
    let cur = new Map(F);
    TA.cities.forEach((ci, k) => {
      const keepB = sanctBest(TA, cur, k, (a, b) => land(a, b) && !cur.has(key(a, b)), blocked); // with the plan's Lumber Huts
      const freeB = sanctBest(TA, cur, k, (a, b) => land(a, b) && (!cur.has(key(a, b)) || cur.get(key(a, b)) === 'lumber'), blocked);
      if (!freeB) return;
      const G = new Map(cur); freeB.spots.forEach(([a, b]) => { if (G.get(key(a, b)) === 'lumber') G.delete(key(a, b)); });
      const win = roiIncome(G) + freeB.inc - (roiIncome(cur) + (keepB ? keepB.inc : 0));
      if (win >= 0) { cur = G; /* a draw: the forests stay unused (user) */ sanct.add(key(freeB.c, freeB.r)); blocked.add(key(freeB.c, freeB.r)); freeB.spots.forEach(([a, b]) => { animal.add(key(a, b)); blocked.add(key(a, b)); }); by.push(freeB); }
    });
    return by.length ? { sanct, animal, by } : null;
  }
  // called with a finished plan: the first pass is done → decide, which re-plans when a city keeps its forests free
  function elyCheck(res) {
    const m = M(); if (!m.opts.elyrion || !res || res.pending || res.altPending || !res.best) return;
    const fs = elyFreeSig(); if (elyDec && elyDec.sig === fs) return;
    if (planSig() !== fs) return; // this result is not the first pass
    elyDec = { sig: fs, res: elyDecide(res.best), free: res.best.income };
    m.elyDec = { sig: fs, by: elyDec.res ? elyDec.res.by : null, sanct: elyDec.res ? [...elyDec.res.sanct] : [], animal: elyDec.res ? [...elyDec.res.animal] : [] };
    if (PP.app && PP.app.save) PP.app.save();
    if (elyDec.res) requestAnimationFrame(() => { PP.board.redraw(); PP.app.refresh(); });
  }
  // v52 (A8: buildings marked ✓ Built were replaced by the next plan): what is built in the game (✓ Built marks) is how
  // the tiles are now – a new plan starts from it and never destroys or replaces what was built
  function builtNow() {
    const by = new Map(), d = M().done || {};
    for (const k in d) { if (!d[k]) continue; const m = /^(-?\d+),(-?\d+):(\w+)$/.exec(k); if (!m) continue; const kk = m[1] + ',' + m[2]; (by.get(kk) || by.set(kk, []).get(kk)).push(m[3]); }
    return by;
  }
  function withBuilt(cells) {
    const by = builtNow(); if (!by.size) return cells;
    return cells.map(x => {
      const items = x.terrain === 'city' ? null : by.get(key(x.c, x.r)); if (!items) return x;
      const y = Object.assign({}, x, { res: (x.res || []).slice() });
      applyItems(y, items);
      return y;
    });
  }
  // the tile after these steps (in phase order: destroy, harvest, terrain, building)
  function applyItems(y, items) {
    items.slice().sort((a, b) => (PHASE[a] || 0) - (PHASE[b] || 0)).forEach(it => {
      if (it === 'destroy') { y.bld = null; y.keep = false; }
      else if (it === 'fruit') y.res = y.res.filter(q => q !== 'fruit');
      else if (it === 'plant') { y.terrain = 'forest'; y.res = []; }
      else if (it === 'clear') { y.terrain = 'field'; y.res = y.res.filter(q => q !== 'ore'); }
      else if (it === 'burn') { y.terrain = 'field'; if (y.res.indexOf('crop') < 0) y.res.push('crop'); }
      else if (BASE[it]) { y.bld = it; y.terrain = BASE[it]; y.keep = true; if (it === 'farm' && y.res.indexOf('crop') < 0) y.res.push('crop'); if (it === 'mine' && y.res.indexOf('ore') < 0) y.res.push('ore'); }
    });
    return y;
  }
  // v53 (player idea) locked tiles: { 'c,r': [the plan's steps there when it was locked] } – the new plan keeps exactly
  // these steps on the tile (nothing else is built, cut down or destroyed there) and plans everything else around them
  const lockNow = () => { const l = M().lock; return l && typeof l === 'object' && !Array.isArray(l) ? l : {}; };
  function withLock(cells) {
    const L = lockNow(), d = M().done || {}; if (!Object.keys(L).length) return cells;
    return cells.map(x => {
      const items = x.terrain === 'city' ? null : L[key(x.c, x.r)]; if (!Array.isArray(items)) return x;
      const todo = items.filter(it => typeof it === 'string' && PHASE[it] != null && !d[x.c + ',' + x.r + ':' + it]); // what is ✓ Built is the tile already
      const y = Object.assign({}, x, { res: (x.res || []).slice(), lock: true, lockWas: x.bld || null });
      applyItems(y, todo); y.lockSteps = todo; if (y.bld) y.keep = true;
      return y;
    });
  }
  const optCells = list => withLock(withBuilt(optCellsRaw(list))).map(x => (x.keep ? x : (delete x.keep, x)));
  // tiles next to the area (8-neighbourhood) that could be added
  function fringe(A) {
    const out = new Map();
    for (const k of A.owner.keys()) {
      const [c, r] = k.split(',').map(Number);
      for (const [dc, dr] of NB) {
        const q = key(c + dc, r + dr);
        if (!A.owner.has(q) && !out.has(q) && !isCityAt(c + dc, r + dr)) out.set(q, [c + dc, r + dr]);
      }
    }
    return [...out.values()];
  }
  const cityName = (ci, k) => (!ci || ci.implicit ? 'City' : ci.name || 'City ' + (k < 26 ? String.fromCharCode(65 + k) : k + 1));
  const plural = (n, a, b) => n + ' ' + (n === 1 ? a : b);

  // ------------------------------------------------------------------ plan (async job, memoized)
  let cache = null, cacheSig = '', running = null;
  const MAX_COMBOS = 20000, QUICK_EXACT = 300, EXACT_MS = 30000; // exact search ≤ MAX_COMBOS (≤ EXACT_MS in the background); below QUICK_EXACT right away
  function planSig() {
    const m = M();
    const L = lockNow(), lk = Object.keys(L).sort().map(k => k + '=' + L[k].join('+')); // v53: locked tiles (only when there are any – old saved plans stay valid)
    return JSON.stringify(lk.length ? [optCellsRaw(areaCells(area('plan'))), m.opts, lk] : [optCellsRaw(areaCells(area('plan'))), m.opts]); // v52: without the ✓ Built marks – ticking one doesn't re-plan
  }
  // v29 Border Growth check – only on request (button). Greedy over combinations: start from the plan as it is, add the
  // city whose growth to 5×5 brings the most ★ TOGETHER with the ones already chosen, repeat. Plus "all of them" to
  // catch synergies the steps miss. Each configuration is solved like the main plan (exact or group search).
  // growth = { sig, state: 'running'|'done', steps: [{ key, name, k, income, cost, gain }], all: { income, cost }, base, done, total }
  let growth = null, growthAuto = false;
  const GROW_PROOF_SECS = 10, GROW_COST_SECS = 5; // HiGHS time per Border Growth plan (alone usually a few seconds)
  const growthNow = () => (growth && growth.sig === cacheSig && growth.noT3 === ringNoWs().join() && growth.quick === (M().growQuick === true) && (!growth.prio || growth.prio === (GROW_PRIO[M().growPrio] ? M().growPrio : 'bal')) ? growth : null);
  const growVerdict = k => { const g = growthNow(); return g && g.state === 'done' && g.byKey ? g.byKey[k] || null : null; };
  // one configuration: group search / exact search first, then HiGHS proves the maximum ★ (same model as the main proof),
  // so the numbers are the same on every run. → { income, cost, proven }
  // v48: a small pool of HiGHS workers – several plans are proven at the same time (one per CPU core, at most 4)
  const GROW_PAR = Math.max(1, Math.min(4, ((typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 2) - 1));
  function poolWorker(g) {
    if (!PP.marketMilp || typeof Worker === 'undefined') return null;
    g.pool = g.pool || [];
    let w = g.pool.find(x => !x.busy);
    if (!w) { try { w = { w: new Worker('js/market-worker.js?v=STAMP'), busy: false }; } catch (e) { return null; } g.pool.push(w); }
    return w;
  }
  function stopPool(g) { if (g && g.pool) { g.pool.forEach(x => { try { x.w.terminate(); } catch (e) { /* gone */ } }); g.pool = []; } }
  // v54 (user): estimated time left of the Border Growth check – from the time the check has taken per plan so far
  // (that includes the plans running side by side and those that came from the cache); before a few plans are done
  // from the last checks (localStorage, on the safe side). total is an upper bound, so the estimate is one as well.
  // v54 (user: "it showed a time and later a higher one"): the shown end time only ever moves EARLIER – a new estimate
  // that would end later is ignored; when the time is used up while plans are still running it says "almost done".
  const GR_KEY = 'pp.growRate';
  function growEta(g) {
    const left = Math.max(0, g.total - g.done); if (!left) return null;
    const now = Date.now(), el = now - g.t0, stored = +(localStorage.getItem(GR_KEY) || 0);
    const per = g.done >= 3 ? el / g.done : Math.max(stored > 0 ? stored * 1.3 : 6000, g.done ? el / g.done : 0);
    const end = now + left * per;
    if (!g.etaEnd || end < g.etaEnd) g.etaEnd = end;
    return Math.max(0, g.etaEnd - now) / 1000;
  }
  // seconds per plan of a check that really had to solve most of its plans (a check served from the cache would make
  // the next first guess far too short)
  function growRate(g) { if (g.done > 2 && (g.work || 0) >= g.done / 2) try { localStorage.setItem(GR_KEY, String(Math.round((Date.now() - g.t0) / g.done))); } catch (e) { /* ignore */ } }
  // v54 (user): "Estimated time: ≤ 2 min" – minutes from one minute on, seconds below
  const etaTxt = g => { const e = growEta(g); return e == null ? '' : e < 3 ? 'almost done' : e < 60 ? '≤ ' + Math.max(5, Math.ceil(e / 5) * 5) + ' s' : '≤ ' + Math.ceil(e / 60) + ' min'; };
  // run fn over the items, at most GROW_PAR at a time; results in the order of the items (null → stop: returns null)
  async function parMap(items, fn) {
    const out = new Array(items.length); let next = 0, bad = false;
    const lane = async () => { while (!bad && next < items.length) { const i = next++; const v = await fn(items[i], i); if (v == null) { bad = true; return; } out[i] = v; } };
    await Promise.all(Array.from({ length: Math.min(GROW_PAR, items.length) }, lane));
    return bad ? null : out;
  }
  let searchQ = Promise.resolve();
  function searchLock() { let rel; const p = new Promise(ok => { rel = ok; }), prev = searchQ; searchQ = prev.then(() => p); return prev.then(() => rel); }
  // v48: plans already solved in this session (same tiles + options → same result), also across checks
  const scenCache = new Map();
  // v54 (user: "the second check computes B and C again"): the ★ results also survive a reload (the phone drops the page
  // often) – localStorage, keyed by a hash of the board + options, emptied whenever the solver code changes (the deploy
  // stamps these URLs with the files' content hash). Only income / cost / proven – a plan itself is not stored.
  const GC_KEY = 'pp.growCache', GC_MAX = 600, GC_VER = ['js/market.js?v=STAMP', 'js/market-milp.js?v=STAMP', 'js/market-worker.js?v=STAMP'].join('|');
  let gcData = null, gcTimer = 0;
  const gcHash = str => { let h1 = 0xdeadbeef, h2 = 0x41c6ce57; for (let i = 0; i < str.length; i++) { const c = str.charCodeAt(i); h1 = Math.imul(h1 ^ c, 2654435761); h2 = Math.imul(h2 ^ c, 1597334677); }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909); h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (h2 >>> 0).toString(36) + (h1 >>> 0).toString(36) + str.length.toString(36); };
  function gcLoad() {
    if (gcData) return gcData;
    try { const d = JSON.parse(localStorage.getItem(GC_KEY) || 'null'); gcData = d && d.v === GC_VER && d.e ? d : { v: GC_VER, e: {} }; } catch (e) { gcData = { v: GC_VER, e: {} }; }
    return gcData;
  }
  function gcGet(ck) { const r = gcLoad().e[gcHash(ck)]; return r ? { income: r[0], cost: r[1], proven: !!r[2] } : null; }
  function gcPut(ck, v) {
    const d = gcLoad(); d.e[gcHash(ck)] = [v.income, v.cost, v.proven ? 1 : 0, Date.now()];
    const ks = Object.keys(d.e); if (ks.length > GC_MAX) ks.sort((a, b) => d.e[a][3] - d.e[b][3]).slice(0, ks.length - GC_MAX).forEach(k => { delete d.e[k]; });
    clearTimeout(gcTimer); gcTimer = setTimeout(() => { try { localStorage.setItem(GC_KEY, JSON.stringify(d)); } catch (e) { /* full – the session cache still works */ } }, 400);
  }
  function runJob(g, job) {
    return new Promise(done => {
      const step = () => { if (!alive(g)) return done(null); if (job.step(Date.now() + 20)) done(job.result); else setTimeout(step, 0); };
      setTimeout(step, 0);
    });
  }
  // HiGHS in the Border Growth worker. spec = { mode: 'income' } or { mode: 'cost', minIncome } → { p, D, optimal, bound } | null
  function milpRun(g, P, spec, D, secs) {
    const pw = poolWorker(g);
    if (!pw) return Promise.resolve(null);
    pw.busy = true;
    const w = pw.w;
    return new Promise(done0 => {
      const done = v => { pw.busy = false; done0(v); };
      const model = PP.marketMilp.build(P, spec), id = (g.msg = (g.msg || 0) + 1);
      let names = null;
      w.onmessage = ev => {
        const m = ev.data || {};
        if (m.id !== id) return;
        if (m.type === 'names') { names = m.names; return; }
        if (m.type === 'error') return done(null);
        if (m.type !== 'done') return;
        let p = null, d = null;
        if (names) { const cols = {}; names.forEach((nm, k) => { cols[nm] = { Primal: m.values[k] }; }); d = model.decode(cols); p = materialize(P, d, 'inc'); }
        done({ p, D: d, optimal: !!m.optimal, bound: isFinite(m.bound) ? Math.floor(m.bound + 1e-6) : null });
      };
      w.postMessage({ id, lp: model.lp, start: D ? model.start(D) : null, opts: { time_limit: secs } });
    });
  }
  // one configuration: quick search, then HiGHS proves the maximum ★ (same model as the main proof). If HiGHS finds
  // more ★ than the search, a short cost run makes the cost of that plan comparable. → { income, cost, proven }
  // a background check (Border Growth, tech advisor) is still wanted? g.alive() for the tech advisor
  const alive = g => (g.alive ? g.alive() : growth === g);
  async function solveGrowCfg(g, set) { return solveScenario(g, optCells(areaCells(area(set))), M().opts, g.quick); }
  // best plan for these cells and options: quick search, then HiGHS proves the maximum ★ → { income, cost, proven }
  // quick = true (v48 Quick check): only the quick search, no HiGHS – faster, but a plan can come out 1–3 ★ too low.
  // Its results are kept apart (an exact check never uses them); an exact result is fine for a quick check.
  async function solveScenario(g, cells, opts, quick) {
    const ck = JSON.stringify([cells, opts]);
    const hit = v => { g.reused = (g.reused || 0) + 1; return Object.assign({}, v); };
    if (scenCache.has(ck)) return hit(scenCache.get(ck));
    if (quick && scenCache.has('q' + ck)) return hit(scenCache.get('q' + ck));
    { const pv = gcGet(ck) || (quick ? gcGet('q' + ck) : null); if (pv) return hit(pv); } // solved before a reload
    // v54 (user): parts of the board that cannot influence each other are solved (and remembered) on their own – a city
    // taken out of the check then only changes its own part, the others come from the cache. Exact: the best plan of
    // the whole board is the best plan of every part (★ and cost add up), see splitCells.
    const parts = splitCells(cells);
    if (parts.length > 1) {
      let income = 0, cost = 0, proven = true;
      for (const pc of parts) { const r = await solveScenario(g, pc, opts, quick); if (!r || !alive(g)) return null; income += r.income; cost += r.cost; proven = proven && !!r.proven; }
      const v = { income, cost, proven, plan: null, D: null, parts: parts.length };
      const sk = quick && !proven ? 'q' + ck : ck;
      if (scenCache.size > 400) scenCache.delete(scenCache.keys().next().value); scenCache.set(sk, v); gcPut(sk, v);
      return Object.assign({}, v);
    }
    // the plan shown in ③ – once it is proven there is nothing to do
    const mr = cache && cacheSig === ck ? cache : null;
    if (mr && mr.best && (!mr.large || (mr.proof && mr.proof.inc === 'proven' && mr.proof.cost === 'proven'))) {
      const v = { income: mr.best.income, cost: mr.best.cost, proven: true }; scenCache.set(ck, v); return Object.assign({}, v);
    }
    const out = await solveScenario0(g, cells, opts, quick);
    if (out && alive(g)) { const sk = quick && !out.proven ? 'q' + ck : ck; if (scenCache.size > 400) scenCache.delete(scenCache.keys().next().value); scenCache.set(sk, out); gcPut(sk, out); }
    return out ? Object.assign({}, out) : out;
  }
  // v54: split the cells into parts that cannot influence each other. Two tiles are linked when they belong to the same
  // city (one Market / Windmill / Forge / Sawmill per city) or touch (every effect – Market ← workshop ← producer, a
  // Sanctuary's forests – reaches only the 8 neighbours). Links chain (A touches B, B touches C → one part), so a
  // Border Growth that turns a neighbour's Market around and with it the next city stays in one part. Tiles without a
  // city (implicit territory) → no split.
  function splitCells(cells) {
    if (cells.length < 2) return [cells];
    const n = cells.length, idx = new Map(cells.map((x, i) => [key(x.c, x.r), i])), par = cells.map((x, i) => i);
    const find = i => { while (par[i] !== i) { par[i] = par[par[i]]; i = par[i]; } return i; };
    const join = (a, b) => { a = find(a); b = find(b); if (a !== b) par[a] = b; };
    const byCity = new Map();
    for (let i = 0; i < n; i++) {
      const x = cells[i], ck = x.terrain === 'city' ? key(x.c, x.r) : x.own;
      if (ck == null) return [cells];
      if (byCity.has(ck)) join(i, byCity.get(ck)); else byCity.set(ck, i);
      for (const [dc, dr] of NB) { const j = idx.get(key(x.c + dc, x.r + dr)); if (j !== undefined) join(i, j); }
    }
    const groups = new Map();
    for (let i = 0; i < n; i++) { const r = find(i); if (!groups.has(r)) groups.set(r, []); groups.get(r).push(cells[i]); }
    return [...groups.values()];
  }
  async function solveScenario0(g, cells, opts, quick) {
    const o = Object.assign({}, opts, { alts: false });
    // the quick search runs on the page (one CPU) and has a time budget: one after the other, so every search gets the
    // same time as before; the HiGHS proofs (own workers) run at the same time
    const unlock = await searchLock();
    let r, job;
    try {
      if (!alive(g)) return null;
      job = createJob(cells, o);
      if (job.combos > QUICK_EXACT) job = createLargeJob(cells, Object.assign(o, { largeMs: 3000, quick: false }));
      r = await runJob(g, job);
    } finally { unlock(); }
    if (!alive(g) || !r) return null;
    const b = r.best;
    // v49: the plan itself is kept too – after "Plan with 5×5" the main plan starts from it (no weaker first result)
    let out = { income: b ? b.income : 0, cost: b ? b.cost : 0, proven: !r.large || !!(b && b.income >= r.large.ub), plan: b || null, D: r.decision || null };
    if (out.proven || quick) return out;
    const P = prepare(cells, Object.assign({}, opts));
    const pr = await milpRun(g, P, { mode: 'income' }, r.decision, GROW_PROOF_SECS);
    if (!alive(g)) return null;
    if (!pr) return out;
    out.proven = pr.optimal;
    if (pr.p && pr.p.income > out.income) {
      out.income = pr.p.income; out.cost = pr.p.cost; out.plan = pr.p; out.D = pr.D;
      const pc = await milpRun(g, P, { mode: 'cost', minIncome: out.income }, pr.D, GROW_COST_SECS);
      if (!alive(g)) return null;
      if (pc && pc.p && pc.p.income >= out.income && pc.p.cost < out.cost) { out.cost = pc.p.cost; out.plan = pc.p; out.D = pc.D; }
    }
    return out;
  }
  // Which cities should grow? Up to GROW_ALL_MAX cities with 3×3: every combination is solved → the best one for sure.
  // More: every city alone, then added one by one (in the order of their gain alone, each together with the ones
  // already chosen), then every left-out city again on top of the result, then left-out NEIGHBOURS in pairs (only
  // neighbours can help each other). Result per city: take it or not, the ★ it adds, its cost, synergy partners.
  const GROW_ALL_MAX = 5;
  // v52 (A6: "plan 40 of ≈45" kept rising): an upper bound over all phases – the sets (all of them up to GROW_ALL_MAX
  // cities; else base + alone + adding one by one + local search (capped at 6 n) + each city left out), and the growth
  // order (at most n(n+1)/2 plans). The search may finish earlier; it never counts past it.
  const growSolves = n => (n <= GROW_ALL_MAX ? 2 ** n : 1 + 2 * n + 6 * n + n) + n * (n + 1) / 2;
  function startGrowth(res) {
    if (!res || !res.best) return;
    const skip = growSkip(), A = area(), cand = A.cities.filter(ci => ci.rad === 1 && !skip.has(key(ci.c, ci.r))).map(ci => ({ key: key(ci.c, ci.r), name: cityName(ci, ci.k), k: ci.k, c: ci.c, r: ci.r }));
    if (!cand.length) return;
    stopGrowth(); if (tech && tech.state !== 'done') stopTech(); // only one check at a time; finished results stay
    const n = cand.length, exhaustive = n <= GROW_ALL_MAX;
    const g = growth = { sig: cacheSig, noT3: ringNoWs().join(), quick: M().growQuick === true, state: 'running', exhaustive, n, done: 0, total: growSolves(n), t0: Date.now(), open: 0, cities: [], best: null, base: null };
    const memo = new Map(), cfgKey = set => [...set].sort().join('|');
    const refresh = () => { if (growth === g && PP.modes && PP.modes.current === 'market') PP.app.refresh(); };
    // v48 plans run in parallel – a plan asked for twice at the same time is solved once
    const pend = new Map();
    const track = (k, run) => {
      if (memo.has(k)) return Promise.resolve(memo.get(k));
      if (!pend.has(k)) { const t1 = Date.now(); pend.set(k, run().then(v => {
        pend.delete(k); if (!v) return null;
        // v54 (user): the time left – from the plans that really had to be solved (those from the cache take no time)
        if (Date.now() - t1 > 150) g.work = (g.work || 0) + 1; else g.fromCache = (g.fromCache || 0) + 1;
        if (!v.proven) g.open++; memo.set(k, v); g.done++; if (g.done > g.total) g.total = g.done; refresh();
        return v;
      })); }
      return pend.get(k);
    };
    const solve = set => track(cfgKey(set), () => solveGrowCfg(g, set));
    const got = set => memo.get(cfgKey(set));
    // v47 one growth ORDER: the city that grows first gets the free tiles between growing cities. Same tiles as
    // "all at the same time" → the same plan (memo of the set); else its own plan.
    const sameOwners = (A, B) => A.owner.size === B.owner.size && [...A.owner].every(([k, v]) => B.owner.get(k) === v);
    const solveOrd = async ord => {
      const A = area(ord); if (ord.length < 2 || sameOwners(A, area(new Set(ord)))) return solve(new Set(ord));
      return track('o:' + ord.join('>'), () => solveScenario(g, optCells(areaCells(A)), M().opts, g.quick));
    };
    // best order of the chosen cities: each step the city that adds the most on top of the ones before
    g.orderOf = async set => {
      const keys = [...set], ord = [], steps = []; let prev = g.base;
      // v49: no free tile that two of them could take → every order gives the same territories → no order to show
      // order doesn't matter: still what each city adds one after the other (biggest first), so the numbers add up to the total
      if (keys.length > 1 && orderFree(keys)) {
        const gainOf = k => { const c = (g.cities || []).find(x => x.key === k); return c ? c.gain : 0; };
        const ks = keys.slice().sort((a, b) => gainOf(b) - gainOf(a)), out = [];
        for (let i = 0; i < ks.length; i++) {
          const r = await solve(new Set(ks.slice(0, i + 1))); if (!r) return null;
          const c = cand.find(x => x.key === ks[i]);
          out.push({ key: ks[i], k: c.k, name: c.name, free: true, gain: r.income - prev.income, dcost: r.cost - prev.cost, income: r.income, cost: r.cost }); prev = r;
        }
        return out;
      }
      while (ord.length < keys.length) {
        let best = null;
        const left = keys.filter(k => ord.indexOf(k) < 0);
        const rs = await parMap(left, k => solveOrd(ord.concat(k))); if (!rs) return null;
        left.forEach((k, i) => { const r = rs[i], v = (r.income - prev.income) * PR.H - (r.cost - prev.cost); if (!best || v > best.v + 1e-9) best = { k, r, v }; });
        ord.push(best.k);
        const c = cand.find(x => x.key === best.k);
        steps.push({ key: best.k, k: c.k, name: c.name, gain: best.r.income - prev.income, dcost: best.r.cost - prev.cost, income: best.r.income, cost: best.r.cost });
        prev = best.r;
      }
      return steps;
    };
    // v40: a city only grows if Border Growth beats Population Growth (+3 pop ≈ 7.5 ★ + a bonus for the Giant sooner):
    // value of a choice = extra Market ★/turn × horizon − extra building cost − (cities that grow) × value of Pop Growth
    const PR = growPrio(); g.prio = PR.id; g.PR = PR;
    const cap = growCapital(); g.capital = cap;
    const valOf = (r, set) => (r.income - g.base.income) * PR.H - (r.cost - g.base.cost) - (set.size - (cap && set.has(cap) ? 1 : 0)) * PR.pg;
    const better = (a, sa, b, sb) => { if (!b) return true; const va = valOf(a, sa), vb = valOf(b, sb); return va > vb + 1e-9 || (Math.abs(va - vb) <= 1e-9 && sa.size < sb.size); };
    const near = (a, b) => Math.max(Math.abs(a.c - b.c), Math.abs(a.r - b.r)) <= 5;
    // v49: in the game cities grow ONE AFTER THE OTHER (the first gets the tiles between them) – so what counts is the result
    // in the order, not of all growing at once (that showed "+10 (64 → 74)" above an order that reaches 72 with a city at
    // ±0). A city that adds nothing in the order is taken out and the order worked out again; the verdicts and the summary
    // then use the order's result.
    async function settleOrder(set) {
      for (;;) {
        const o = set.size ? await g.orderOf(set) : []; if (!o) return null;
        const z = o.find(st => st.gain != null && st.gain <= 0);
        if (z && set.size > 1) { set = new Set([...set].filter(k => k !== z.key)); continue; }
        if (z) { set = new Set(); continue; }
        const last = o[o.length - 1], r = last && last.income != null ? { income: last.income, cost: last.cost } : set.size ? got(set) : g.base;
        if (r) g.verdicts(set, r);
        return { set, order: o };
      }
    }
    // a chosen city whose Border Growth adds no ★/turn on top of the others (known plans only) → its key, else null
    // v49 "try it yourself": the plan for any choice of cities (known at once when the check had it, else solved now)
    g.tryGot = set => (set.size ? got(set) : g.base) || null;
    g.trySolve = set => solve(set);
    const zeroGain = (set, r) => { for (const k of set) { const w = got(new Set([...set].filter(x => x !== k))) || (set.size === 1 ? g.base : null); if (w && w.income >= r.income) return k; } return null; };
    (async () => {
      pauseProof(g);
      g.t0 = Date.now();
      const base = await solve(new Set()); if (!base) return;
      g.base = base;
      let bestSet = new Set(), bestR = base;
      const addGain = {};
      if (exhaustive) {
        const masks = []; for (let m = 1; m < (1 << n); m++) masks.push(m);
        const bits = m => { let c = 0; for (; m; m &= m - 1) c++; return c; };
        masks.sort((a, b) => bits(a) - bits(b) || a - b);
        const setOf = m => new Set(cand.filter((c, i) => m & (1 << i)).map(c => c.key));
        const rs = await parMap(masks, m => solve(setOf(m))); if (!rs) return;
        masks.forEach((m, i) => { const set = setOf(m); if (better(rs[i], set, bestR, bestSet)) { bestR = rs[i]; bestSet = set; } });
      } else {
        if (!(await parMap(cand, c => solve(new Set([c.key]))))) return;
        const aloneOf = c => got(new Set([c.key])).income - base.income;
        const order = cand.slice().sort((a, b) => aloneOf(b) - aloneOf(a));
        const tryAdd = async keys => {
          const set = new Set([...bestSet, ...keys]), r = await solve(set); if (!r) return null;
          if (valOf(r, set) > valOf(bestR, bestSet) + 1e-9) { keys.forEach(k => { addGain[k] = { gain: r.income - bestR.income, dcost: r.cost - bestR.cost, with: keys.length > 1 ? keys : null }; }); bestSet = set; bestR = r; return true; }
          return false;
        };
        for (const c of order) if ((await tryAdd([c.key])) === null) return;
        // local search: add a city, take one out, swap a chosen city for a neighbour, add two neighbours –
        // the first move that makes the result better is kept, then again, until no move helps (or the budget is used)
        const lsCap = g.done + 6 * n;
        for (let improved = true; improved && g.done < lsCap;) {
          improved = false;
          const inn = cand.filter(c => bestSet.has(c.key)), out = cand.filter(c => !bestSet.has(c.key));
          const moves = [];
          out.forEach(c => moves.push({ add: [c.key], del: [] }));
          inn.forEach(c => moves.push({ add: [], del: [c.key] }));
          inn.forEach(a => out.forEach(b => { if (near(a, b)) moves.push({ add: [b.key], del: [a.key] }); }));
          for (let a = 0; a < out.length; a++) for (let b = a + 1; b < out.length; b++) if (near(out[a], out[b])) moves.push({ add: [out[a].key, out[b].key], del: [] });
          // a few moves at the same time; the first one (in this order) that helps wins – as one after the other
          const setMv = mv => new Set([...bestSet].filter(k => mv.del.indexOf(k) < 0).concat(mv.add));
          for (let i = 0; i < moves.length && !improved && g.done < lsCap; i += GROW_PAR) {
            const batch = moves.slice(i, i + GROW_PAR), rs = await parMap(batch, mv => solve(setMv(mv))); if (!rs) return;
            for (let j = 0; j < batch.length; j++) { const set = setMv(batch[j]); if (better(rs[j], set, bestR, bestSet)) { bestSet = set; bestR = rs[j]; improved = true; break; } }
          }
        }
      }
      // v52 (A6): the sets are done – from here only "each city left out" and the order of the chosen ones are left
      { const k = bestSet.size; g.total = Math.max(g.done + 1, Math.min(g.total, g.done + k + k * (k + 1) / 2)); }
      // what each chosen city adds on top of the others (exact: the choice without it)
      if (bestSet.size && !(await parMap([...bestSet], k => solve(new Set([...bestSet].filter(x => x !== k)))))) return;
      // v49: Border Growth only where it adds ★/turn – a plan that is just cheaper is not worth the +3 population the
      // city gives up ("+0 ★/turn" looked odd). Take such cities out (one at a time, the others' gain can change).
      for (;;) {
        const z = zeroGain(bestSet, bestR); if (!z) break;
        bestSet = new Set([...bestSet].filter(x => x !== z)); bestR = bestSet.size ? await solve(bestSet) : base; if (!bestR) return;
        if (bestSet.size && !(await parMap([...bestSet], k => solve(new Set([...bestSet].filter(x => x !== k)))))) return;
      }
      g.verdicts = (bestSet, bestR) => {
      // verdict per city
      g.best = { set: bestSet, income: bestR.income, cost: bestR.cost };
      const aloneR = c => got(new Set([c.key]));
      g.cities = cand.map(c => {
        const al = aloneR(c), alone = al ? al.income - base.income : 0, take = bestSet.has(c.key);
        let gain = 0, dcost = 0, partners = [];
        if (take) {
          const without = new Set([...bestSet].filter(k => k !== c.key)), w = got(without);
          if (w) { gain = bestR.income - w.income; dcost = bestR.cost - w.cost; }
          else if (addGain[c.key]) { gain = addGain[c.key].gain; dcost = addGain[c.key].dcost; }
          // synergy: a partner in the choice with which the pair earns more than both alone
          for (const d of cand) {
            if (d === c || !bestSet.has(d.key)) continue;
            const pr = got(new Set([c.key, d.key])), ad = aloneR(d);
            if (pr && ad && pr.income - base.income > alone + (ad.income - base.income)) partners.push(d);
          }
          if (!partners.length && addGain[c.key] && addGain[c.key].with) partners = cand.filter(d => d !== c && addGain[c.key].with.indexOf(d.key) >= 0);
        }
        // why not: no gain at all / pays back too slowly against Population Growth / nothing on top of the growing cities
        const aloneCost = al ? al.cost - base.cost : 0, why = take ? null : alone <= 0 ? 'nogain' : alone * PR.H - aloneCost - (c.key === cap ? 0 : PR.pg) <= 0 ? 'slow' : 'others';
        // v52 (A9): what it adds ON TOP of the chosen cities (known when the check had that plan) and which of them it competes with
        const onR = take ? null : got(new Set([...bestSet, c.key])), onTop = onR ? onR.income - bestR.income : null, onTopCost = onR ? onR.cost - bestR.cost : null;
        const rivals = take ? [] : cand.filter(d => bestSet.has(d.key) && near(c, d)).map(d => ({ k: d.k, name: d.name }));
        return { key: c.key, k: c.k, name: c.name, c: c.c, r: c.r, take, gain, dcost, alone, aloneCost, why, onTop, onTopCost, rivals, partners: partners.map(d => ({ k: d.k, name: d.name })) };
      });
      g.byKey = {}; g.cities.forEach(ci => { g.byKey[ci.key] = ci; });
      };
      g.verdicts(bestSet, bestR);
      { const so = await settleOrder(bestSet); if (!so) return; bestSet = so.set; g.order = so.order; }
      // v40: all combinations known → another priority is just another choice among them (no new plans needed)
      if (exhaustive) g.rechoose = P2 => {
        Object.assign(PR, P2); g.prio = P2.id;
        let bs = new Set(), br = g.base;
        for (const [k, r] of memo) { if (k.startsWith('o:')) continue; const set = new Set(k ? k.split('|') : []); if (better(r, set, br, bs)) { br = r; bs = set; } }
        for (let z = zeroGain(bs, br); z; z = zeroGain(bs, br)) { bs = new Set([...bs].filter(x => x !== z)); br = bs.size ? got(bs) || br : g.base; }
        g.verdicts(bs, br);
        // v47 the order of the new choice may need a few more plans (the worker was closed – a new one is made)
        g.order = null; g.ordering = true;
        settleOrder(bs).then(so => {
          if (!alive(g) || !so) return;
          g.order = so.order; g.ordering = false;
          stopPool(g); refresh();
        });
      };
      g.state = 'done'; g.ms = Date.now() - g.t0;
      stopPool(g);
      resumeProof(g);
      refresh();
      growRate(g);
      seedWhole(g);
    })();
  }
  // v54: a plan solved in parts has no layout of its own (only ★ and cost) – for the recommended choice the whole board
  // is solved once more in the background, so "Plan with 5×5" shows that plan at once (as before the split)
  async function seedWhole(g) {
    if (!g.best || !g.best.set || !g.best.set.size || g.quick) return;
    const keys = g.order && g.order.length ? g.order.map(o => o.key) : [...g.best.set];
    const free = !(g.order && g.order.length) || g.order[0].free;
    const cells = optCells(areaCells(area(free ? new Set(keys) : keys))), ck = JSON.stringify([cells, M().opts]);
    const have = scenCache.get(ck); if (!have || have.plan) return;
    const out = await solveScenario0(g, cells, M().opts, false);
    stopPool(g);
    if (!out || !alive(g)) return;
    if (out.income > have.income || (out.income === have.income && out.cost <= have.cost)) scenCache.set(ck, Object.assign({}, out, { proven: out.proven || have.proven }));
  }
  // the proof of the main plan needs the same CPU (each check is ~4× slower next to it) → pause it, go on afterwards
  function pauseProof(g) {
    if (!prover) return;
    const pr = prover;
    g.paused = { res: pr.res, sig: pr.sig, costSecs: pr.costSecs || COST_SECS };
    stopProver();
    ['inc', 'cost', 'fast'].forEach(k => { if (pr.res.proof && (pr.res.proof[k] === 'running' || pr.res.proof[k] === 'waiting')) pr.res.proof[k] = 'waiting'; });
    if (pr.res.proof) pr.res.proof.paused = true;
  }
  function resumeProof(g) {
    const pz = g && g.paused; if (!pz) return;
    g.paused = null;
    if (pz.res.proof) pz.res.proof.paused = false;
    if (pz.sig === cacheSig && cache === pz.res && !prover) startProof(pz.res, pz.sig, pz.costSecs, true);
  }
  function stopGrowth() {
    const g = growth;
    stopPool(g);
    growth = null;
    if (g && g.state !== 'done') resumeProof(g);
  }
  // ====================================================================== v36 tech advisor
  // Which tech (that you don't have yet) brings your Markets the most? Every scenario is the best Market plan with your
  // techs plus that tech (and the techs it needs) – solved like the Border Growth check. Then the best order: the best
  // tech counts as bought and the others are checked again on top of it.
  const MK_TECHS = ['trade', 'construction', 'mathematics', 'smithery', 'farming', 'forestry', 'mining', 'spiritualism'];
  const TECH_PICK = ['riding', 'roads', 'trade', 'organization', 'farming', 'construction', 'hunting', 'forestry', 'mathematics', 'climbing', 'mining', 'smithery', 'archery', 'spiritualism', 'philosophy'];
  const TECH_UNLOCKS = { trade: 'Markets', construction: 'Windmill, Burn Forest', mathematics: 'Sawmill', smithery: 'Forge', farming: 'Farm', forestry: 'Lumber Hut, Clear Forest', mining: 'Mine', spiritualism: 'Grow Forest' };
  let tech = null;
  // v52 (user): the tech lines that matter for Markets (Trade is needed for all of them)
  const TECH_LINES = [
    { id: 'farm', ic: '🌾', name: 'Farming line', techs: ['farming', 'construction'], gives: 'Farm, Windmill, Burn Forest' },
    { id: 'wood', ic: '🪵', name: 'Forestry line', techs: ['forestry', 'mathematics'], gives: 'Lumber Hut, Sawmill, Clear Forest' },
    { id: 'mine', ic: '⛏️', name: 'Mining line', techs: ['mining', 'smithery'], gives: 'Mine, Forge' },
  ];
  const TECH_H = 20; // turns for "★ in total" (income × turns − what it costs)
  const lineName = ids => ids.map(id => { const L = TECH_LINES.find(x => x.id === id); return L ? L.name.replace(' line', '') : id; }).join(' + ');
  const techName = id => (PP.TECH && PP.TECH[id] ? PP.TECH[id].name : id);
  const ownedTechs = () => { const b = S().build || {}; return new Set(Array.isArray(b.owned) ? b.owned : []); };
  const techNow = () => (tech && tech.sig === techSig() ? tech : null);
  function techSig() { return cacheSig + '|' + [...ownedTechs()].sort().join(','); }
  // the techs needed for id that are not in have, prerequisites first
  function techPath(id, have) { const out = []; let t = PP.TECH && PP.TECH[id]; while (t && !have.has(t.id)) { out.unshift(t.id); t = t.parent ? PP.TECH[t.parent] : null; } return out; }
  function techCityCount() {
    const own = (S().cities || []).filter(c => c && c.side === 'me').length, b = S().build || {};
    return Math.max(1, own, selCities().length, +b.cityCount || 1);
  }
  function techCost(list, owned) {
    const n = techCityCount(), ow = [...owned];
    return list.reduce((a, id) => a + (PP.engine && PP.engine.techCost ? PP.engine.techCost(id, n, ow) : (PP.TECH[id] ? PP.TECH[id].tier : 1) * n + 4), 0);
  }
  // what the plan may build with these techs (and the options you set)
  function techOpts(have) {
    const h = id => have.has(id), u = M().opts, o = Object.assign({}, u);
    const lim = { market: h('trade'), farm: h('farming'), mine: h('mining'), lumber: h('forestry'), clear: h('forestry'), burn: h('construction'),
      destroy: h('construction'), grow: h('spiritualism'), windmill: h('construction'), sawmill: h('mathematics'), forge: h('smithery') };
    for (const k in lim) o[k] = u[k] !== false && lim[k];
    return o;
  }
  function stopTech() {
    const g = tech;
    stopPool(g);
    tech = null;
    if (g && g.state !== 'done') resumeProof(g);
  }
  function startTech() {
    if (growth && growth.state !== 'done') stopGrowth(); // only one check at a time; finished results stay
    stopTech();
    const owned = ownedTechs(), cand = MK_TECHS.filter(t => !owned.has(t));
    const g = tech = { sig: techSig(), state: 'running', done: 0, total: 1 + cand.length, open: 0, rows: [], order: [], t0: Date.now(), alive: () => tech === g };
    const cells = optCells(areaCells()), memo = new Map();
    const refresh = () => { if (tech === g && PP.modes && PP.modes.current === 'market') PP.app.refresh(); };
    const solve = async have => {
      const k = [...have].sort().join(',');
      if (!memo.has(k)) {
        const v = await solveScenario(g, cells, techOpts(have)); if (!v) return null;
        if (!v.proven) g.open++; memo.set(k, v); g.done++; if (g.done > g.total) g.total = g.done; refresh();
      }
      return memo.get(k);
    };
    // a scenario always includes Trade (no Trade → no new Market)
    const withTech = (have, id) => { const add = techPath(id, have); const h2 = new Set([...have, ...add]); if (!h2.has('trade')) techPath('trade', h2).forEach(t => { add.push(t); h2.add(t); }); return { have: h2, add }; };
    // v52 (user): which tech LINE pays most – Trade is always assumed (no Markets without it); each line alone, every
    // pair and all three, on top of the techs you have. → g.variants [{ lines, add, income, gain, tcost, dcost, proven }]
    const trade = techPath('trade', owned), open = TECH_LINES.filter(L => L.techs.some(t => !owned.has(t)));
    g.trade = trade; g.lines = open; g.total = 1 + (1 << open.length) - 1;
    (async () => {
      pauseProof(g);
      g.t0 = Date.now();
      const base = await solve(owned); if (!base) return;
      g.base = base; g.variants = [];
      for (let mask = 1; mask < (1 << open.length); mask++) {
        const ls = open.filter((L, i) => mask & (1 << i)), have = new Set([...owned, ...trade]);
        ls.forEach(L => L.techs.forEach(t => techPath(t, have).forEach(x => have.add(x))));
        const add = [...have].filter(t => !owned.has(t)), r = await solve(have); if (!r) return;
        g.variants.push({ lines: ls.map(L => L.id), add, income: r.income, gain: r.income - base.income, tcost: techCost(add, owned), dcost: r.cost - base.cost, proven: r.proven, plan: r.plan || null });
        refresh();
      }
      g.state = 'done'; g.ms = Date.now() - g.t0;
      stopPool(g);
      resumeProof(g);
      refresh();
    })();
  }
  function techHtml(res) {
    if (!res || res.pending || res.tooBig || res.altPending || !res.best) return '';
    const g = techNow(), owned = ownedTechs();
    if (!g) {
      if (!ui.techMenu) return '<button class="mk-btn" data-a="techMenu">Which tech line brings the most ★? ▾</button>';
      const cand = MK_TECHS.filter(t => !owned.has(t));
      let h = '<div class="gw-menu"><div class="gw-mh"><b>🔬 Which techs do you have?</b><button class="lnk" data-a="techMenu">close ▴</button></div><div class="gw-pick">';
      h += TECH_PICK.map(id => { const on = owned.has(id); return `<button class="${on ? 'on' : ''}" data-tech="${id}" style="--cc:${on ? '#06d6a0' : '#5a6488'}" aria-pressed="${on}"><span class="bx">${on ? '✓' : ''}</span>${esc(techName(id))}</button>`; }).join('');
      h += '</div>';
      h += cand.length ? `<button class="mk-btn pri" data-a="tech">Start</button>`
        : '<div class="mk-note">You have every tech the Markets need.</div>';
      return h + '</div>';
    }
    const box = inner => '<div class="mk-grow tl"><div class="gw-t">Which tech line brings the most ★?</div>' + inner + '</div>';
    if (g.state === 'running') {
      const pct = Math.min(100, Math.round(100 * g.done / Math.max(1, g.total)));
      return box(`<div class="mk-prog"><div class="bar"><i style="width:${pct}%;background:#7bd389"></i></div><span><span class="mk-spin"></span>checking plan ${Math.min(g.done + 1, g.total)} of ≈${g.total}…</span></div>`);
    }
    // v52 (user): one main line on top – what it brings, the ★/turn you reach with it, what it costs, when it pays back –
    // then only the order of the other lines (best line first, then the line that adds most on top, …). Trade is always in.
    const H = TECH_H, vs = (g.variants || []).map(v => Object.assign({}, v, { cost: v.tcost + Math.max(0, v.dcost), net: v.gain * H - (v.tcost + Math.max(0, v.dcost)) }));
    const key_ = ls => ls.slice().sort().join('+'), byLines = new Map(vs.map(v => [key_(v.lines), v]));
    let h = '';
    const singles = vs.filter(v => v.lines.length === 1).sort((a, b) => b.net - a.net), main = singles[0];
    if (!main) h += '<div class="tl-main">You have every tech line the Markets need.</div>';
    else if (main.gain <= 0) h += '<div class="tl-main">No tech line adds Market income with these cities and tiles.</div>';
    else {
      const L = TECH_LINES.find(x => x.id === main.lines[0]);
      h += `<div class="tl-main">Go for the <b>${esc(L.name)}</b></div>` +
        `<div class="tl-facts"><span>brings <b>+${main.gain} ★/turn</b></span><span>reaches <b>${main.income} ★/turn</b></span><span>costs <b>${main.cost} ★</b></span><span>pays back in <b>${plural(Math.max(1, Math.ceil(main.cost / main.gain)), 'turn', 'turns')}</b></span></div>`;
      // the order of the rest: each step the line that adds the most ★ in total on top of the ones before
      let chosen = [main.lines[0]], rest = g.lines.map(x => x.id).filter(id => id !== main.lines[0]), then = [];
      while (rest.length) {
        const cur = byLines.get(key_(chosen)); let best = null;
        for (const id of rest) { const v = byLines.get(key_(chosen.concat(id))); if (v && cur && (!best || v.net - cur.net > best.d)) best = { id, d: v.net - cur.net }; }
        if (!best) break;
        then.push(best.id); chosen.push(best.id); rest = rest.filter(id => id !== best.id);
      }
      if (then.length) h += `<div class="tl-then">Then: ${then.map(id => TECH_LINES.find(x => x.id === id).name.replace(' line', '')).join(', then ')}</div>`;
    }
    if (g.trade && g.trade.length) h += '<p class="mk-note tl-note">Trade is included – every Market needs it.</p>';
    h += '<button class="mk-btn sm" data-a="techAgain" style="margin-top:8px">↻ Change my techs and check again</button>';
    return box(h);
  }
  // v33: cities the player does not want to grow (chosen in the Border Growth menu) – kept with the plan
  const GROW_PRIO = {
    eco: { id: 'eco', name: '💰 Economy', H: 20, giant: 0, note: 'Market income first' },
    bal: { id: 'bal', name: '⚖️ Balanced', H: 10, giant: 5, note: 'only a clear gain' },
    war: { id: 'war', name: '🛡️ War – Giants first', H: 5, giant: 20, note: 'only if it pays back very fast' },
  };
  function growPrio() { const id = M().growPrio; const P = GROW_PRIO[id] || GROW_PRIO.bal; return Object.assign({ pg: 7.5 + P.giant }, P); }
  function ringNoWs() { const m = M(); if (Array.isArray(m.ringNoWs)) return m.ringNoWs; return m.growNoT3 === false ? [] : WS.slice(); }
  // v52 (tester D4): the capital is easier to grow – for it the check doesn't count the +3 population it gives up.
  // M().growCapital = 'c,r' | '' (none chosen) | undefined (default: the city marked as capital, if any)
  function growCapital() {
    const m = M(); if (m.growCapital !== undefined) return m.growCapital || null;
    const ce = S().cities.find(ci => ci && ci.capital && selAt(ci.c, ci.r)); return ce ? key(ce.c, ce.r) : null;
  }
  function growSkip() { const m = M(); if (!Array.isArray(m.growSkip)) m.growSkip = []; return new Set(m.growSkip); }
  // v47: which workshops may NOT be built new in the ring a city only gets with Border Growth (all three by default)
  const t3Btn = () => { const l = ringNoWs();
    return '<div class="gw-t3"><span>Only inside 3×3:</span>' + WS.map(T => { const on = l.indexOf(T) >= 0, it = ITEM(T);
      return `<button class="${on ? 'on' : ''}" data-not3="${T}" aria-pressed="${on}"><span class="bx">${on ? '✓' : ''}</span>${esc(it && it.name ? it.name : T)}</button>`; }).join('') + '</div>'; };
  // v49: does the order of Border Growth matter? Only if a free tile lies in the 5×5 of two growing cities – checked
  // pairwise (A before B vs. B before A gives other owners); then the one that grows first gets it
  function orderFree(keys) {
    const same = (A, B) => A.owner.size === B.owner.size && [...A.owner].every(([k, v]) => B.owner.get(k) === v);
    for (let i = 0; i < keys.length; i++) for (let j = i + 1; j < keys.length; j++) if (!same(area([keys[i], keys[j]]), area([keys[j], keys[i]]))) return false;
    return true;
  }
  // v52 (tester D3): the order only matters between cities that compete for the same tiles. Pairwise: A before B and B before
  // A give other owners → they compete (the tiles that change hands are the contested ones). Competing cities form
  // groups; each group has its own order (numbered 1, 2 … inside it), every other growing city grows any time.
  // keys: growing cities in the planned order → { of: key → { grp, n } (only cities in a group), groups: [[keys]], tiles: Set }
  let grpMemo = { sig: '', v: null };
  function growGroups(keys) {
    const sig = keys.join('|') + '#' + JSON.stringify(M().edits || {}) + '#' + selCities().map(s => s.c + ',' + s.r + ',' + s.rad).join(';');
    if (grpMemo.sig === sig) return grpMemo.v;
    const par = keys.map((k, i) => i), find = i => (par[i] === i ? i : (par[i] = find(par[i]))), tiles = new Set();
    for (let i = 0; i < keys.length; i++) for (let j = i + 1; j < keys.length; j++) {
      const A = area([keys[i], keys[j]]), B = area([keys[j], keys[i]]); let hit = false;
      for (const [k, v] of A.owner) if (B.owner.get(k) !== v) { tiles.add(k); hit = true; }
      for (const [k, v] of B.owner) if (A.owner.get(k) !== v) { tiles.add(k); hit = true; }
      if (hit) par[find(j)] = find(i);
    }
    const by = new Map(); keys.forEach((k, i) => { const r = find(i); (by.get(r) || by.set(r, []).get(r)).push(k); });
    const groups = [...by.values()].filter(g => g.length > 1), of = new Map();
    groups.forEach((g, gi) => g.forEach((k, n) => of.set(k, { grp: gi, n: n + 1 })));
    return (grpMemo = { sig, v: { of, groups, tiles } }).v;
  }
  // v47 the order to take Border Growth in (the one that grows first gets the free tiles between growing cities)
  function orderHtml(g) {
    if (g.ordering) return '<div class="mk-note" style="margin:0 0 8px"><span class="mk-spin"></span>working out the order…</div>';
    const o = g.order; if (!o || o.length < 2) return '';
    if (o[0].free) return '<div class="mk-note" style="margin:0 0 8px">🌱 <b>Order doesn\'t matter</b> – no tile between these cities that two of them could take, so grow them in any order.</div>';
    const nm = s => `<b class="cn" style="color:${cityCol(s.k)};--cc:${cityCol(s.k)}">${esc(s.name)}</b>`;
    const G = growGroups(o.map(s => s.key));
    let h = '<div class="gw-ord"><div class="gw-oh">🌱 Order' + (G.groups.length ? ` <small style="font-weight:400;opacity:.75">${G.groups.length > 1 ? 'only inside each group – the groups are independent' : 'only where cities compete for tiles (orange on the map)'}</small>` : '') + '</div>' + o.map((s, i) => `<div class="gw-os"><span class="n" title="${G.of.has(s.key) ? 'group ' + (G.of.get(s.key).grp + 1) : 'any time'}">${G.of.has(s.key) ? (G.groups.length > 1 ? String.fromCharCode(65 + G.of.get(s.key).grp) : '') + G.of.get(s.key).n : '·'}</span>${nm(s)}<span class="v">${s.gain > 0 ? '+' + s.gain + ' ★/turn' : s.gain < 0 ? s.gain + ' ★/turn' : '±0'}</span></div>`).join('');
    const last = o[o.length - 1];
    if (last.income !== g.best.income) h += `<div class="mk-note" style="margin:4px 0 0">In this order: ${g.base.income} → <b>${last.income} ★/turn</b></div>`;
    return h + '</div>';
  }
  // v49: switch Border Growth on / off per city and see what that choice earns (vs. the recommendation)
  function tryHtml(g, nm) {
    if (!g.cities || !g.cities.length || !g.tryGot) return '';
    const rec = new Set(g.cities.filter(c => c.take).map(c => c.key));
    const set = g.custom || rec, same = set.size === rec.size && [...set].every(k => rec.has(k));
    let h = '<div class="gw-try"><div class="gw-oh">🔀 Try it yourself</div><div class="gw-tryc">' + g.cities.map(c => {
      const on = set.has(c.key);
      return `<button class="${on ? 'on' : ''}" data-gtry="${c.key}" aria-pressed="${on}" style="--cc:${cityCol(c.k)}">${nm(c.k, c.name)}<small>${on ? '🌱 grows' : '👥 no'}</small></button>`;
    }).join('') + '</div>';
    if (same) return h + '<div class="mk-note" style="margin:6px 0 0">This is the recommended choice – tap a city to switch.</div></div>';
    const r = g.tryGot(set);
    if (!r) {
      if (!g.tryBusy || g.tryBusy !== cfgKeyOf(set)) { const k = g.tryBusy = cfgKeyOf(set); g.trySolve(set).then(() => { if (g.tryBusy === k) g.tryBusy = null; if (growth === g) PP.app.refresh(); }); }
      return h + '<div class="mk-note" style="margin:6px 0 0"><span class="mk-spin"></span>calculating this choice…</div></div>';
    }
    const di = r.income - g.best.income, dco = r.cost - g.best.cost;
    h += `<div class="gw-tryr"><b>${r.income} ★/turn</b> · cost ${r.cost} ★ <small>(${di === 0 ? 'same ★' : (di > 0 ? '+' : '') + di + ' ★/turn'}, ${dco === 0 ? 'same cost' : (dco > 0 ? '+' : '') + dco + ' ★ cost'} vs. recommended · ${plural(set.size, 'city grows', 'cities grow')})</small></div>`;
    h += `<button class="mk-btn" data-a="growthApplyTry" style="width:100%;margin:6px 0 0">Plan with this choice</button>`;
    return h + '</div>';
  }
  const cfgKeyOf = set => [...set].sort().join('|');
  // v51 (issue #2): "Plan with 5×5 for …" can be undone with one tap – the cities' 3×3 / 5×5 and order as before
  function growthHtml(res) {
    const u = M().growUndo, h = growthHtml0(res);
    return u ? `<button class="mk-btn" data-a="growthUndo" style="width:100%;margin:12px 0 4px">↶ Undo “Plan with 5×5” – back to the cities as before</button>` + h : h;
  }
  function growthHtml0(res) {
    if (!res || res.pending || res.tooBig || res.altPending || !res.best) return '';
    const A = area(), small = A.cities.filter(ci => ci.rad === 1), grown = A.cities.filter(ci => ci.rad === 2);
    const box = inner => '<div class="mk-grow"><div class="gw-t">🌱 Border Growth – which cities should take it?</div>' + inner + '</div>';
    // cities set to 5×5 count as already grown and are not checked – say so clearly and offer to check them all
    const allBtn = grown.length ? `<button class="mk-btn" data-a="growthAll" style="margin-top:8px;width:100%">🌱 Check all ${A.cities.length} cities from 3×3</button>` : '';
    if (growthAuto && !growthNow()) { growthAuto = false; setTimeout(() => { startGrowth(planResult()); PP.app.refresh(); }, 0); }
    if (!small.length) return box(allBtn.replace('margin:8px 0 0', 'margin:0'));
    const g = growthNow(), rs = ringStats(), skip = growSkip();
    const pick = small.filter(ci => !skip.has(key(ci.c, ci.r))), n = pick.length;
    const openRing = pick.reduce((a, ci) => a + ((rs[ci.k] || {}).open || 0), 0);
    const ringWarn = openRing ? `<div class="gw-warn">⚠ ${plural(openRing, 'tile', 'tiles')} with <b>?</b> in the Border Growth rings (dashed light-green, outside 3×3) – <button class="lnk" data-step="2">check them in ②</button></div>` : '';
    if (!g) {
      // v33: a plain button; tapping it opens a small menu: which cities may grow, then Start
      if (!ui.growMenu) return `<button class="mk-btn" data-a="growthMenu">🌱 Check Border Growth ▾</button>`;
      const qk = M().growQuick === true;
      const PRn = growPrio();
      let h = '<div class="gw-menu"><div class="gw-mh"><b>🌱 Border Growth or Population Growth?</b><button class="lnk" data-a="growthMenu">close ▴</button></div>';
      h += '<div class="gw-prio">' +
        Object.values(GROW_PRIO).map(P => `<button class="${PRn.id === P.id ? 'on' : ''}" data-gprio="${P.id}"><b>${P.name}</b><small>${esc(P.note)}</small></button>`).join('') + '</div>';
      h += '<div class="mk-note" style="margin:8px 0 4px">Which cities may grow?</div><div class="gw-pick">';
      h += small.map(ci => { const k = key(ci.c, ci.r), on = !skip.has(k);
        return `<button class="${on ? 'on' : ''}" data-gskip="${k}" style="--cc:${cityCol(ci.k)}" aria-pressed="${on}"><span class="bx">${on ? '✓' : ''}</span>${esc(cityName(ci, ci.k))}</button>`; }).join('');
      h += '</div>';
      // v52 (D4): which city is the capital – it grows whenever Border Growth adds ★ (it is easier to grow)
      { const cap = growCapital();
        h += '<div class="mk-note" style="margin:8px 0 4px">👑 Capital – grows whenever Border Growth adds ★ (easier to grow):</div><div class="gw-pick">' +
          `<button class="${cap ? '' : 'on'}" data-gcap="" aria-pressed="${!cap}"><span class="bx">${cap ? '' : '✓'}</span>none</button>` +
          small.map(ci => { const k = key(ci.c, ci.r), on = cap === k;
            return `<button class="${on ? 'on' : ''}" data-gcap="${k}" style="--cc:${cityCol(ci.k)}" aria-pressed="${on}"><span class="bx">${on ? '✓' : ''}</span>${esc(cityName(ci, ci.k))}</button>`; }).join('') + '</div>'; }
      // v49: planned Border Growth (from an earlier check) is not "already 5×5" – say which is which
      const g5 = grown.filter(ci => !ci.seq), gp = grown.filter(ci => ci.seq);
      if (grown.length) h += `<div class="mk-note" style="margin:4px 0">${g5.length ? 'Already 5×5: ' + g5.map(ci => esc(cityName(ci, ci.k))).join(', ') : ''}${g5.length && gp.length ? ' · ' : ''}${gp.length ? '🌱 Border Growth planned: ' + gp.map(ci => esc(cityName(ci, ci.k))).join(', ') : ''} <button class="lnk" data-a="growthAll">set all to 3×3 and check</button></div>`;
      h += ringWarn + t3Btn();
      h += `<button class="mk-opt wide${qk ? ' on' : ''}" data-a="growQuick" aria-pressed="${qk}" style="margin:0 0 6px;width:100%"><span class="bx">${qk ? '✓' : ''}</span><span>⚡ Quick check<small>less exact: ★ can be 1–3 too low</small></span></button>`;
      // v41: no time estimate before the start (it scared people off) – the progress bar shows it while checking
      h += n ? `<button class="mk-btn pri" data-a="growth">Start</button>`
        : '<button class="mk-btn" disabled>Pick at least one city</button>';
      return h + '</div>';
    }
    if (g.state === 'running') {
      const pct = Math.min(100, Math.round(100 * g.done / Math.max(1, g.total)));
      // v54 (user): a round spinner, the two lines exactly one above the other, the bar below them
      return box(`<div class="gw-prog"><span class="mk-spin"></span><div class="gw-lines"><span>Checking plans · <b>${pct} %</b></span>${(e => e ? `<span class="gw-eta">Estimated time: ${e}</span>` : '')(etaTxt(g))}</div></div>` +
        `<div class="gw-pbar"><i style="width:${pct}%"></i></div>`);
    }
    const nm = (k, name) => `<b class="cn" style="color:${cityCol(k)};--cc:${cityCol(k)}">${esc(name)}</b>`;
    const take = g.cities.filter(c => c.take).sort((a, b) => b.gain - a.gain), noTake = g.cities.filter(c => !c.take).sort((a, b) => b.alone - a.alone);
    const sum = g.best.income - g.base.income, dc = g.best.cost - g.base.cost;
    let h = '';
    { const PRr = growPrio(); h += `<div class="gw-prio" style="margin:0 0 8px">` + Object.values(GROW_PRIO).map(P => `<button class="${PRr.id === P.id ? 'on' : ''}" data-gprio="${P.id}"><b>${P.name}</b><small>${esc(P.note)}</small></button>`).join('') + '</div>'; }
    h += take.length
      ? `<div class="gw-sum">👉 🌱 Border Growth in <b>${take.length} of ${g.cities.length}</b> ${g.cities.length === 1 ? 'city' : 'cities'}: ${take.map(c => nm(c.k, c.name)).join(', ')}<br>` +
        `<b class="gw-plus">+${sum} ★/turn</b> <small>(${g.base.income} → ${g.best.income}${dc > 0 ? ' · builds ' + dc + ' ★ more · pays back in ' + plural(Math.ceil(dc / Math.max(1, sum)), 'turn', 'turns') : ''})</small></div>` +
        orderHtml(g) +
        `<button class="mk-btn pri" data-a="growthApply" style="width:100%;margin:0 0 8px">Plan with 5×5 for ${(g.order && g.order.length > 1 ? g.order : take).map(c => esc(c.name)).join(g.order && g.order.length > 1 && !g.order[0].free ? ' → ' : ', ')}</button>`
      : '<div class="gw-sum">👉 <b>Population Growth in every city</b> – Border Growth doesn\'t pay back fast enough here (Giant sooner).</div>';
    // v49: one number per city everywhere (list, cards, map): what it adds in the order of the list – they add up to the total
    const stepOf = c => (g.order || []).find(o => o.key === c.key && o.gain != null);
    const card = c => {
      const rr = rs[c.k] || { open: 0, unsure: 0 };
      let x = '';
      const so = c.take ? stepOf(c) : null; if (so) c = Object.assign({}, c, { gain: so.gain, dcost: so.dcost });
      if (c.take) {
        x += `<div class="gw-d"><b class="gw-plus">+${c.gain} ★/turn</b>${c.dcost > 0 ? ` · builds ${c.dcost} ★ · pays back in ${plural(Math.ceil(c.dcost / Math.max(1, c.gain)), 'turn', 'turns')}` : c.dcost < 0 ? ` · plan gets ${-c.dcost} ★ cheaper` : ' · no extra cost'}</div>`;
        if (c.partners.length) x += `<div class="gw-x">🔗 ${c.alone > 0 ? 'Pays off more' : 'Only pays off'} together with ${c.partners.map(d => nm(d.k, d.name)).join(' + ')} <small>(alone +${c.alone})</small></div>`;
        else if (c.alone > c.gain) x += `<div class="gw-x">Alone it would add +${c.alone} – less together, because the growing neighbours share tiles and Markets</div>`;
        else if (c.alone < c.gain) x += `<div class="gw-x">Alone only +${c.alone} – more together with the other growing cities</div>`;
      } else {
        const PRc = g.PR || growPrio(), pb = c.alone > 0 && c.aloneCost > 0 ? Math.ceil(c.aloneCost / c.alone) : 0;
        // v52 (A9 – "the check says no, by hand it gives +1"): say plainly what Border Growth WOULD add and why it is not chosen
        const riv = (c.rivals || []).map(d => nm(d.k, d.name)).join(' + ');
        x += `<div class="gw-d">${c.why === 'nogain' ? 'Border Growth adds no ★/turn to the Markets here'
          : c.why === 'slow' ? `Border Growth would add <b class="gw-plus">+${c.alone} ★/turn</b>${c.aloneCost > 0 ? ` for ${c.aloneCost} ★ (pays back in ${plural(pb, 'turn', 'turns')})` : ''} – but with “${PRc.name.replace(/^\S+ /, '')}” +3 population counts more${PRc.id !== 'eco' ? ' · with 💰 Economy it may grow' : ''}`
          : c.onTop != null && c.onTop > 0
            ? `Border Growth would add <b class="gw-plus">+${c.onTop} ★/turn</b> on top of the growing cities${c.onTopCost > 0 ? ` for ${c.onTopCost} ★ more (pays back in ${plural(Math.ceil(c.onTopCost / c.onTop), 'turn', 'turns')})` : ''} – but with “${PRc.name.replace(/^\S+ /, '')}” +3 population counts more · switch it on in “Try it yourself” to compare`
            : `Alone Border Growth would add <b class="gw-plus">+${c.alone} ★/turn</b>${c.onTop != null ? ` – together with the growing cities <b>${c.onTop}</b>` : ' – not on top of the growing cities'}${riv ? `: ${riv} already ${(c.rivals || []).length > 1 ? 'take' : 'takes'} the tiles between them` : ''} · switch it on in “Try it yourself” to compare`}</div><div class="gw-x">+3 population: Level 5 (Giant / Park) sooner</div>`;
      }
      if (rr.open) x += `<div class="gw-w">⚠ ${plural(rr.open, 'tile', 'tiles')} with ? in its Border Growth ring – check them in ②</div>`;
      return `<div class="gw-card ${c.take ? 'take' : 'skip'}" style="--cc:${cityCol(c.k)}"><div class="gw-h"><span class="dot"></span>${c.key === g.capital ? '👑 ' : ''}${nm(c.k, c.name)}` +
        `<span class="gw-v">${c.take ? '🌱 Border Growth' : '👥 Population Growth'}</span></div>${x}</div>`;
    };
    h += take.concat(noTake).map(card).join('');
    h += tryHtml(g, nm);
    h += ringWarn + t3Btn();
    if (g.quick) h += `<div class="gw-warn">⚡ Quick check – ★ can be 1–3 too low <button class="lnk" data-a="growExact">check exactly</button></div>`;
    else if (g.open) h += `<p class="mk-note" style="margin:8px 0 0;color:#ffb703">⚠ ${plural(g.open, 'plan', 'plans')} not proven</p>`;
    const left = small.filter(ci => skip.has(key(ci.c, ci.r)));
    if (left.length) h += `<div class="mk-note" style="margin:4px 0 0">Not checked (your choice): ${left.map(ci => esc(cityName(ci, ci.k))).join(', ')}</div>`;
    h += '<button class="mk-btn sm" data-a="growthAgain" style="margin-top:8px">↻ Choose cities and check again</button>';
    return box(h);
  }
  // v29 proof with HiGHS (js/market-worker.js): after the group search (many cities) the plan is checked by a MILP –
  // first that no plan earns more ★, then that no plan with these ★ is cheaper. Better plans found on the way replace
  // the shown one. res.proof = { inc: 'proven'|'running'|'open', cost: …, incBound, costBound, gap, secs }
  let prover = null; // { sig, worker, res }
  const PROOF_SECS = 300, COST_SECS = 60, COST_MORE_SECS = 600; // income proof · automatic cost proof · on request
  function stopProver() { if (prover && prover.worker) try { prover.worker.terminate(); } catch (e) { /* gone */ } prover = null; }
  function proofRefresh() { if (!prover) savePlanSnap(); if (PP.modes && PP.modes.current === 'market' && ui.step === 3) PP.app.refresh(); }
  // v49: the finished plan is kept in the game (M().savedPlan) – opening the game again shows the same plan at once instead
  // of a new search that can come out different (same ★, other layout). Only while the board is unchanged (hash of it).
  const hashStr = t => { let h = 5381; for (let i = 0; i < t.length; i++) h = ((h * 33) ^ t.charCodeAt(i)) >>> 0; return h.toString(36) + ':' + t.length; };
  function savePlanSnap() {
    if (!cache || !cacheSig || running || cache.exactPending || cache.restored || !cache.best) return;
    const keep = { best: cache.best, alts: cache.alts || [], fastPlan: cache.fastPlan || null, proof: cache.proof || null, large: cache.large ? { ub: cache.large.ub, optimal: cache.large.optimal } : null };
    const h = hashStr(cacheSig), m = M();
    if (m.savedPlan && m.savedPlan.h === h && m.savedPlan.t === (cache.best.income + '/' + cache.best.cost)) return;
    m.savedPlan = { h, t: cache.best.income + '/' + cache.best.cost, res: JSON.parse(JSON.stringify(keep)) };
    if (PP.app && PP.app.save) PP.app.save(); // stored without its own undo step
  }
  // time budget (s) of a worker task – used for the "≤ … s" hints at the plan options
  const taskBudget = (t, costSecs) => (t === 'inc' ? PROOF_SECS : t === 'cost' || t === 'fast' ? costSecs : Math.min(costSecs, 30));
  // seconds until the task that refines an option is done (upper bound) – null if nothing is pending for it
  function etaFor(res, tag) {
    if (!prover || prover.res !== res || !prover.task) return null;
    const seq = [prover.task].concat(prover.queue || []);
    const want = tag === 'best' ? (seq.indexOf('cost') >= 0 ? 'cost' : 'inc') : tag;
    let t = Math.max(0, (prover.until - Date.now()) / 1000);
    if (seq[0] === want) return t;
    for (const k of seq.slice(1)) { t += taskBudget(k, prover.costSecs); if (k === want) return t; }
    return null;
  }
  const fmtEta = sec => (sec == null ? '' : sec < 60 ? '≤ ' + Math.max(1, Math.ceil(sec / 5) * 5) + ' s' : '≤ ' + Math.ceil(sec / 60) + ' min');
  // Tasks run one after the other in the worker (time-limited each):
  //   fast    fastest payback (Dinkelbach: min cost − λ·★, λ = best ratio so far; an optimum ≥ 0 proves it)
  //   inc     no plan earns more ★ (many cities only; instant when every Market can reach 8 ★)
  //   cost    no plan with these ★ is cheaper (many cities only)
  // resume = true: after a pause (Border Growth check) – parts that already ended ('proven' or timed out) are kept
  function startProof(res, sig, costSecs, resume) {
    if (!res || !res.best) return;
    costSecs = costSecs || COST_SECS;
    const prev = res.proof || {};
    const large = !!res.large;
    if (!PP.marketMilp || typeof Worker === 'undefined') { res.proof = { inc: large ? (res.large.optimal ? 'proven' : 'open') : 'proven', cost: large ? 'open' : 'proven', exact: !large, fast: 'open', noSolver: true }; return; }
    stopProver();
    const P = prepare(optCells(areaCells()), Object.assign({}, M().opts));
    const pr = prover = { sig, res, t0: Date.now() };
    const incDone = !large || res.best.income >= res.large.ub || prev.inc === 'proven';
    res.proof = { inc: incDone ? 'proven' : 'waiting', cost: !large || prev.cost === 'proven' ? 'proven' : 'waiting', fast: prev.fast === 'proven' ? 'proven' : 'waiting',
      exact: !large, secs: 0, costSecs };
    if (resume) ['inc', 'cost', 'fast'].forEach(k => { if (prev[k] === 'open') res.proof[k] = 'open'; ['incBound', 'costBound'].forEach(b => { if (prev[b] != null) res.proof[b] = prev[b]; }); });
    // ?v=STAMP becomes the worker's content hash on release (scripts/stamp-assets.js)
    let worker;
    try { worker = pr.worker = new Worker('js/market-worker.js?v=STAMP'); } catch (e) { res.proof.noSolver = true; ['inc', 'cost', 'fast'].forEach(k => { if (res.proof[k] !== 'proven') res.proof[k] = 'open'; }); return; }
    const SC = PP.marketMilp.SCALE;
    const val = p => p.income * HUGE - ((p.wcost != null ? p.wcost : p.cost) * BIG + p.actions);
    const score = p => (p.cost * SC + p.actions) / p.income;   // fastest payback: ★ cost per ★/turn (steps break ties)
    const same = (a, b) => a && b && a.income === b.income && a.cost === b.cost && a.actions === b.actions;
    const setAlt = (tag, p) => {
      res.alts = (res.alts || []).filter(q => q.tag !== tag);
      if (p && p.income > 0) res.alts.push(Object.assign({}, p, { tag }));
    };
    let model = null, names = null, stage = null, task = null, until = 0;
    // the fastest payback is the best ratio of ALL plans we know – any task may find a better one
    const improveFast = p => {
      if (!p || !(p.income > 0)) return;
      if (res.fastPlan && score(p) >= score(res.fastPlan) - 1e-9) return;
      res.fastPlan = p; setAlt('fast', same(p, res.best) ? null : p);
      if (res.proof.fast === 'proven') res.proof.fast = 'open'; // (cannot happen: a proven optimum has no better plan)
    };
    const plan = values => {
      const cols = {}; names.forEach((nm, j) => { cols[nm] = { Primal: values[j] }; });
      const D = model.decode(cols); return { D, p: materialize(P, D, task) };
    };
    const send = (spec, secs, startD) => {
      stage = (stage || 0) + 1; model = PP.marketMilp.build(P, spec); names = null;
      worker.postMessage({ id: stage, lp: model.lp, start: startD ? model.start(startD) : null, opts: { time_limit: Math.max(5, secs) } });
    };
    const left = () => (until - Date.now()) / 1000;
    const queue = pr.queue = [];
    pr.costSecs = costSecs;
    // v52: no Fastest payback any more – nothing to prove for it
    if (res.proof.inc === 'waiting') queue.push('inc');
    if (res.proof.cost === 'waiting') queue.push('cost');
    let dk = null; // Dinkelbach state { tag, minInc, plan, D }
    const next = () => {
      if (prover !== pr) return;
      task = queue.shift();
      if (!task) { try { worker.terminate(); } catch (e) { /* gone */ } prover = null; proofRefresh(); return; }
      res.proof[task] = 'running'; pr.tc = Date.now(); pr.task = task;
      const B = taskBudget(task, costSecs); pr.until = Date.now() + B * 1000; proofRefresh();
      if (task === 'inc') { until = Date.now() + PROOF_SECS * 1000; send({ mode: 'income' }, PROOF_SECS, res.decision); }
      else if (task === 'cost') { until = Date.now() + costSecs * 1000; send({ mode: 'cost', minIncome: res.best.income }, costSecs, res.decision); }
      else {
        // fast: start from the best known ratio among the plans we have
        const minInc = 1;
        let st = res.best, D = res.decision || null;
        (res.alts || []).forEach(q => { if (q.income >= minInc && q.income > 0 && score(q) < score(st)) { st = q; D = null; } });
        dk = { minInc, plan: st, D };
        improveFast(st);
        until = Date.now() + costSecs * 1000;
        dkStep();
      }
    };
    const dkStep = () => {
      if (left() < 3) { dkDone(false); return; }
      send({ mode: 'ratio', lambda: score(dk.plan) / SC, minIncome: dk.minInc }, left(), dk.D);
    };
    const dkDone = proven => {
      const p = dk.plan;
      improveFast(p); res.proof.fast = proven ? 'proven' : 'open';
      proofRefresh(); next();
    };
    worker.onmessage = ev => {
      if (prover !== pr) return;
      const m = ev.data || {};
      if (m.id !== stage) return;
      res.proof.secs = Math.round((Date.now() - pr.tc) / 1000);
      if (m.type === 'names') { names = m.names; return; }
      if (m.type === 'incumbent') {
        if (!names) return;
        const { D, p } = plan(m.values);
        if ((task === 'inc' || task === 'cost') && val(p) > val(res.best) + 0.5) { res.best = Object.assign(p, { tag: 'best' }); res.decision = D; improveFast(p); proofRefresh(); }
        // fast: show a better ratio right away (the search goes on with the old λ)
        if (task === 'fast' && dk && p.income >= dk.minInc && p.income > 0 && score(p) < score(dk.plan) - 1e-9) {
          dk.plan = p; dk.D = D; improveFast(p); proofRefresh();
        }
        return;
      }
      if (m.type === 'progress') {
        if (task === 'inc' && isFinite(m.bound)) res.proof.incBound = Math.floor(m.bound + 1e-6);
        if (task === 'cost' && isFinite(m.bound)) res.proof.costBound = Math.ceil(m.bound / SC - 1e-6);
        proofRefresh(); return;
      }
      if (m.type === 'error') {
        res.proof.error = m.message;
        ['inc', 'cost', 'fast'].forEach(k => { if (res.proof[k] !== 'proven') res.proof[k] = 'open'; });
        try { worker.terminate(); } catch (e) { /* gone */ } prover = null; proofRefresh(); return;
      }
      if (m.type !== 'done') return;
      const got = names ? plan(m.values) : null;
      if (task === 'inc' || task === 'cost') {
        if (got && val(got.p) > val(res.best) + 0.5) { res.best = Object.assign(got.p, { tag: 'best' }); res.decision = got.D; improveFast(got.p); }
        if (task === 'inc') { res.proof.inc = m.optimal ? 'proven' : 'open'; if (!m.optimal && isFinite(m.bound)) res.proof.incBound = Math.floor(m.bound + 1e-6); }
        else { res.proof.cost = m.optimal ? 'proven' : 'open'; if (isFinite(m.bound)) res.proof.costBound = Math.ceil(m.bound / SC - 1e-6); }
        proofRefresh(); next(); return;
      }
      // fast (Dinkelbach)
      const p = got && got.p;
      if (p && p.income >= dk.minInc && m.obj < -1e-6 && score(p) < score(dk.plan) - 1e-9) { dk.plan = p; dk.D = got.D; dkStep(); return; }
      dkDone(m.optimal && m.obj > -1e-6);
    };
    next();
  }
  function proofHtml(res) {
    if (res && res.exactPending) return '<p class="mk-note"><span class="mk-spin"></span>Exact search running…</p>';
    const q = res && res.proof; if (!q) return '';
    if (q.paused) return '<p class="mk-note">⏸ Plan check paused</p>';
    const ok = '<b style="color:#7bd389">✓</b>', spin = '<span class="mk-spin"></span>', b = res.best, lines = [];
    if (res.fromCheck) lines.push('🌱 Plan taken from the Border Growth check (already worked out there)');
    if (q.exact) lines.push(`${ok} Most ★ and cheapest proven`);
    else {
      if (q.inc === 'proven') lines.push(`${ok} Most ★ proven`);
      else if (q.inc === 'running') lines.push(`${spin}Checking for more ★…`);
      else if (q.inc === 'waiting') lines.push('⏳ Next: check for more ★');
      else lines.push(`⚠ More ★ not ruled out${q.incBound != null ? ` (at most ${q.incBound} ★/turn)` : ''}`);
      if (q.cost === 'proven') lines.push(`${ok} Cheapest proven`);
      else if (q.cost === 'running') lines.push(`${spin}Checking for a cheaper plan…`);
      else if (q.cost === 'open') lines.push('Cheapest not proven');
    }
    if (q.noSolver) lines.push('<small>Check not available in this browser</small>');
    else if (q.cost === 'open' && !(q.costSecs >= COST_MORE_SECS) && !prover)
      lines.push(`<button class="mk-btn sm" data-a="proveMore">🔎 Keep checking (up to ${Math.round(COST_MORE_SECS / 60)} min)</button>`);
    return `<p class="mk-note">${lines.join('<br>')}${q.secs && prover ? ` <small>· ${q.secs} s</small>` : ''}</p>`;
  }
  function planResult() {
    const m = M(); if (!selCities().length) return null;
    if (detecting()) return { pending: true, detecting: true }; // v53: no plan on half-known tiles
    const sig = planSig();
    if (cache && sig === cacheSig) return cache;
    // v49: the plan saved with this game, for exactly this board
    if (m.savedPlan && m.savedPlan.res && m.savedPlan.h === hashStr(sig)) { stopProver(); running = null; cache = Object.assign({}, m.savedPlan.res, { restored: true }); cacheSig = sig; return cache; }
    if (prover && prover.sig !== sig) stopProver();
    if (growth && growth.sig !== sig) stopGrowth(); // board changed → that check is worthless
    if (tech && tech.sig.split('|')[0] !== sig) stopTech();
    if (running && running.sig === sig) {
      const ws = running.withSeed || (r => r), sp = running.seed;
      return running.job.partial ? ws(Object.assign({}, running.job.partial, { altPending: true, etaMs: running.job.eta ? running.job.eta() : null }))
        : sp ? { best: Object.assign({}, sp.plan, { tag: 'best' }), alts: [], altPending: true, decision: sp.D } : { pending: true, job: running.job };
    }
    // v49: a plan the Border Growth / tech check already found for exactly this board is shown at once and kept unless
    // the search finds a better one
    const sd = scenCache.get(sig) || scenCache.get('q' + sig), seed = sd && sd.plan ? sd : null;
    // v52 (tester D2): the check already PROVED it the best plan (most ★/turn) – take it, no new search ("Plan with 5×5"
    // made the app work out the very plan the check had just found)
    if (seed && seed.proven && !scenCache.has('q' + sig)) {
      stopProver(); running = null; cacheSig = sig;
      cache = { best: Object.assign({}, seed.plan, { tag: 'best' }), alts: [], decision: seed.D, fromCheck: true, proof: { inc: 'proven', cost: 'open', exact: false } };
      ui.alt = 0; return cache;
    }
    let job = createJob(optCells(areaCells()), Object.assign({}, m.opts)), exact = null;
    const vW = p => (p ? p.income * HUGE - ((p.wcost != null ? p.wcost : p.cost) * BIG + p.actions) : -Infinity);
    const withSeed = r => (!seed || !r || r.pending || vW(seed.plan) <= vW(r.best) ? r : Object.assign({}, r, { best: Object.assign({}, seed.plan, { tag: 'best' }), decision: seed.D || r.decision }));
    // v29: results first. Tiny problems: the exact search right away. Otherwise the fast group search shows a plan within
    // milliseconds and quick options within seconds; if the problem is small enough (≤ MAX_COMBOS Market combinations)
    // the exact search runs afterwards and replaces it with the proven result. More: group search + HiGHS proof.
    if (job.combos > QUICK_EXACT) {
      // the exact check only proves the best plan (the options come from the quick search and HiGHS)
      if (job.combos <= MAX_COMBOS) exact = createJob(optCells(areaCells()), Object.assign({}, m.opts, { alts: false }));
      job = createLargeJob(optCells(areaCells()), Object.assign({}, m.opts));
    }
    const run = running = { sig, job, seed, withSeed };
    // the exact search after the quick one (same board): its result replaces the quick one and starts the proof
    const runExact = () => {
      if (!exact) { startProof(cache, sig); return; }
      cache.exactPending = true;
      const ex = run.exact = exact, t0 = Date.now(), tickEx = () => {
        if (cacheSig !== sig || run.exact !== ex) return; // board changed
        if (!ex.step(Date.now() + 25)) {
          // some boards take the exact search minutes – after EXACT_MS HiGHS takes over the proof
          if (Date.now() - t0 > EXACT_MS) { cache.exactPending = false; run.exact = null; startProof(cache, sig); proofRefresh(); return; }
          setTimeout(tickEx, 0); return;
        }
        const r = ex.result;
        // keep the better plan (the exact one is never worse – but keep quick options it doesn't have)
        const quickAlts = (cache.alts || []).filter(q => !r.alts.some(a => a.tag === q.tag));
        r.alts = r.alts.concat(quickAlts);
        cache = withSeed(r); ui.alt = ui.alt || 0;
        startProof(cache, sig);
        if (PP.modes && PP.modes.current === 'market') PP.app.refresh();
      };
      setTimeout(tickEx, 0);
    };
    if (job.step(Date.now() + 60)) { running = null; cacheSig = sig; cache = withSeed(job.result); ui.alt = 0; runExact(); return cache; }
    let shown = !!job.partial, ver = job.version || 0;
    const tick = () => {
      if (running !== run) return; // abandoned (board changed)
      const done = job.step(Date.now() + 28);
      if (done) {
        running = null; cacheSig = sig; cache = withSeed(job.result);
        runExact();
      } else setTimeout(tick, 0);
      const better = job.large && job.version !== ver; ver = job.version || 0;
      if (done || (!shown && job.partial) || better) {
        const first = !shown; shown = true;
        if (PP.modes && PP.modes.current === 'market') { PP.app.refresh(); if (ui.step === 3 && first) requestAnimationFrame(fitPlan); }
      }
    };
    setTimeout(tick, 0);
    return job.partial ? withSeed(Object.assign({}, job.partial, { altPending: true, etaMs: job.eta ? job.eta() : null })) : seed ? { best: Object.assign({}, seed.plan, { tag: 'best' }), alts: [], altPending: true, decision: seed.D } : { pending: true, job };
  }
  // v29: the plan options are fixed (ui.alt = tag); a missing one falls back to Best
  const ALT_TAGS = ['best']; // v29: Cheaper / Fewer steps removed on request; v52 (user): Fastest payback (ROI) removed too
  const altOf = (res, tag) => (!tag || tag === 'best' || ALT_TAGS.indexOf(tag) < 0 ? res.best
    : (res.alts || []).find(q => q.tag === tag && (tag !== 'fewer' || q.income >= res.best.income)) || null);
  const curPlan = res => { const v = viewedPlan(); if (v) return v.plan; return res && !res.pending ? altOf(res, ui.alt) || res.best : null; };
  // v49 saved plans (per game): compare plans (e.g. with / without Border Growth) and look at one on the map
  const curPlanRaw = res => (res && !res.pending ? altOf(res, ui.alt) || res.best : null);
  const savedPlans = () => { const m = M(); if (!Array.isArray(m.plans)) m.plans = []; return m.plans; };
  const viewedPlan = () => (ui.view ? savedPlans().find(x => x.id === ui.view) || null : null);
  function planLabel(p) {
    const g = M().cities.filter(sc => sc.grow > 0), A = area('plan');
    const nmOf = sc => { const ci = A.cities.find(c => c.c === sc.c && c.r === sc.r); return ci ? cityName(ci, ci.k) : 'City'; };
    return (g.length ? 'BG ' + g.map(nmOf).join(', ') : 'No BG') + ' · ' + p.income + ' ★';
  }
  // the same plan (same buildings on the same tiles, same steps) is saved only once
  const planKey = p => JSON.stringify([(p.final || []).map(f => f.c + ',' + f.r + ':' + f.bld).sort(), (p.steps || []).map(st => st.c + ',' + st.r + ':' + st.item).sort(), p.income, p.cost]);
  const savedTwin = p => (p ? savedPlans().find(x => x.plan && planKey(x.plan) === planKey(p)) || null : null);
  function savePlan(p) {
    const l = savedPlans(), twin = savedTwin(p);
    if (twin) return null;
    if (l.length >= 8) l.shift();
    const name = planLabel(p);
    l.push({ id: Date.now().toString(36), name, t: Date.now(), income: p.income, cost: p.cost, actions: p.actions, payback: p.payback || null,
      // v52 (user): the settings the plan was made with – "Edit" brings them back so it can be changed and saved again
      set: { opts: JSON.parse(JSON.stringify(M().opts || {})), cities: M().cities.map(sc => ({ k: key(sc.c, sc.r), rad: sc.rad, grow: sc.grow == null ? null : sc.grow })) },
      plan: JSON.parse(JSON.stringify(p, (k, v) => (k === '_now' || k === '_ak' || k === '_roi' || k === '_sa' || k === '_es' ? undefined : v))) });
    return name;
  }
  // v52 (tester E1): a saved plan you look at vs the current plan, per tile – 'same' (the same new building in both),
  // 'diff' (another building), 'only' (only the shown plan builds here), 'gone' (only the current plan builds here)
  function planCompare(shown, cur) {
    const built = q => { const m = new Map(); (q.steps || []).forEach(s => { if (BASE[s.item]) m.set(key(s.c, s.r), s.item); }); return m; };
    const a = built(shown), b = built(cur), cat = new Map(), n = { same: 0, diff: 0, only: 0, gone: 0 };
    for (const k of new Set([...a.keys(), ...b.keys()])) {
      const x = a.get(k), y = b.get(k), c = x && y ? (x === y ? 'same' : 'diff') : x ? 'only' : 'gone';
      cat.set(k, { c, x, y }); n[c]++;
    }
    return { cat, n };
  }
  const CMP_COL = { same: '#16a34a', diff: '#ff5fd2', only: '#3b82f6', gone: '#94a3b8' };
  // v52 (user): which two plans are compared – a saved plan you look at vs the current plan, or (on the current plan)
  // the current plan vs a saved one picked in "Compare with" (default: the newest saved plan that differs; 'none' = off)
  function cmpPair(res) {
    const cur = curPlanRaw(res), vp = viewedPlan(), l = savedPlans();
    if (!cur || !l.length) return null;
    if (vp) return { shown: vp.plan, other: cur, sName: vp.name, oName: 'current plan' };
    if (ui.cmpWith === 'none') return null;
    const k = planKey(cur), x = l.find(q => q.id === ui.cmpWith) || l.slice().reverse().find(q => q.plan && planKey(q.plan) !== k) || null;
    return x && x.plan ? { shown: cur, other: x.plan, sName: 'current plan', oName: x.name, id: x.id } : null;
  }
  function plansHtml(cur) {
    const l = savedPlans(); if (!l.length) return '';
    const v = viewedPlan(), rows = [{ id: '', name: 'Current plan', income: cur ? cur.income : null, cost: cur ? cur.cost : null, actions: cur ? cur.actions : null, payback: cur ? cur.payback : null }].concat(l);
    const base = rows[0], d = (a, b, inv) => (a == null || b == null || a === b ? '' : `<small class="${(a > b) !== !!inv ? 'up' : 'dn'}">${a > b ? '+' : ''}${a - b}</small>`);
    let h = '<div class="mk-plans"><div class="gw-oh">Saved plans</div><table><thead><tr><th></th><th>★/turn</th><th>cost</th><th>steps</th><th>pays back</th><th></th></tr></thead><tbody>';
    h += rows.map(r => { const on = (r.id || '') === (v ? v.id : '');
      return `<tr class="${on ? 'on' : ''}"><td class="pn">${esc(r.name)}</td><td>${r.income ?? '–'}${r.id ? d(r.income, base.income) : ''}</td><td>${r.cost ?? '–'}${r.id ? d(r.cost, base.cost, true) : ''}</td><td>${r.actions ?? '–'}</td><td>${r.payback ? r.payback + ' t' : '–'}</td>` +
        `<td class="pa">${on ? (r.id ? `<button class="lnk" data-pedit="${r.id}" title="Make this the current plan again to change it – then save it again to compare"><b>Edit</b></button>` : '<b>shown</b>') : `<button class="lnk" data-pview="${r.id}">Show</button>`}${r.id ? `<button class="lnk" data-pdel="${r.id}" title="Delete">🗑️</button>` : ''}</td></tr>`; }).join('');
    h += '</tbody></table>';
    const P = cur ? cmpPair(planResult()) : null;
    if (!v && cur) h += `<label class="cmp-w"><span>Compare with:</span><select data-cmpsel><option value="none" ${P ? '' : 'selected'}>nothing</option>` +
      l.map(x => `<option value="${x.id}" ${P && P.id === x.id ? 'selected' : ''}>${esc(x.name)}</option>`).join('') + '</select></label>';
    if (P) {
      const { n } = planCompare(P.shown, P.other), f = ui.cmp || 'all';
      const lg = (c, t) => `<span class="cmp-l"><i style="background:${CMP_COL[c]}"></i>${t} <b>${n[c]}</b></span>`;
      h += `<div class="cmp">${v ? '<div class="cmp-h">Compared with the current plan</div>' : ''}<div class="cmp-lg">${lg('same', 'same')}${lg('diff', 'other building')}${lg('only', 'only in ' + esc(P.sName))}${lg('gone', 'only in ' + esc(P.oName))}</div>` +
        `<div class="cmp-f">${[['all', 'All'], ['diff', 'Differences'], ['same', 'Same']].map(([k, t]) => `<button class="${f === k ? 'on' : ''}" data-cmp="${k}">${t}</button>`).join('')}</div></div>`;
    }
    return h + '</div>';
  }
  function altsHtml(res) {
    const q = res.proof || {}, info = { best: 'most ★/turn', fast: 'return on investment' };
    const pending = tag => !res.proof || res.altPending || (tag === 'fast' ? q.fast === 'waiting' || q.fast === 'running'
      : res.large && (q[tag] === 'waiting' || q[tag] === 'running'));
    const shown = [];
    // state of an option: still searching (with time), quick result being improved, final or proven
    const status = (tag, pl) => {
      if (res.exactPending) return pl ? '<span class="mk-spin"></span>quick result · exact check running' : '<span class="mk-spin"></span>exact check running';
      if (res.altPending) return `<span class="mk-spin"></span>${pl && tag === 'best' ? 'quick result · ' : 'calculating… '}${fmtEta(res.etaMs != null ? res.etaMs / 1000 : null)}`;
      const eta = etaFor(res, tag);
      if (eta != null) return `<span class="mk-spin"></span>${pl ? 'quick result · improving ' : 'calculating… '}${fmtEta(eta)}`;
      if (!pl) return '';
      if (tag === 'best') return q.exact || (q.inc === 'proven' && q.cost === 'proven') ? '✓ proven best' : q.inc === 'proven' ? '✓ most ★ proven' : 'final';
      if (tag === 'fast') return q.fast === 'proven' ? '✓ proven fastest' : 'final · not proven';
      return 'final';
    };
    let h = '<div class="mk-alts">';
    for (const tag of ALT_TAGS) {
      const pl = altOf(res, tag), on = (ui.alt || 'best') === tag, stt = status(tag, pl);
      const sline = stt ? `<small style="display:block;opacity:.75;font-size:10.5px">${stt}</small>` : '';
      let body;
      if (pl) {
        const twin = shown.find(x => x.p.income === pl.income && x.p.cost === pl.cost && x.p.actions === pl.actions);
        body = `<b>${pl.income} ★/turn</b>${pl.cost} ★ · ${plural(pl.actions, 'step', 'steps')}` +
          (pl.payback ? `<small style="display:block;opacity:.8">pays back in ${plural(pl.payback, 'turn', 'turns')}</small>` : '') +
          (twin ? `<small style="display:block;opacity:.65">same plan as ${TAG[twin.tag]}</small>` : '') + sline;
        shown.push({ tag, p: pl });
      } else if (pending(tag) || stt) body = `<small style="display:block">${stt || '<span class="mk-spin"></span>calculating…'}</small>`;
      else body = '<small style="display:block;opacity:.75">Best already pays back fastest</small>';
      h += `<button class="mk-alt ${on ? 'on' : ''}" data-alt="${tag}" title="${esc(info[tag])}"${pl ? '' : ' disabled'}>${TAG[tag]}${body}</button>`;
    }
    return h + '</div>';
  }

  // ------------------------------------------------------------------ cities (shared PP.state.cities)
  function sideOf(color) {
    const my = S().ui && S().ui.myColor, ok = v => Array.isArray(v) && v.length >= 3 && v.every(x => isFinite(x));
    if (!ok(my) || !ok(color)) return null;
    if (PP.recog && PP.recog.sideFor) {
      let tl = []; try { tl = PP.recog.tribes ? PP.recog.tribes() : []; } catch (e) { tl = []; }
      return PP.recog.sideFor(color, my, tl);
    }
    return Math.hypot(color[0] - my[0], color[1] - my[1], color[2] - my[2]) < 60 ? 'me' : 'enemy';
  }
  const uid = () => (PP.util && PP.util.uid ? PP.util.uid() : Date.now().toString(36) + Math.random().toString(36).slice(2, 7));
  function upsertCity(c, r, src, extra) {
    const list = S().cities, k = key(c, r);
    const nc = noCity(), ni = nc.indexOf(k);
    if (src === 'user' && ni >= 0) nc.splice(ni, 1);
    let ci = cityEntry(c, r);
    if (ci) {
      if (src === 'user' && ci.src === 'auto') ci.src = 'user';
      if (extra && extra.color && !ci.color) ci.color = extra.color;
      if (ci.side == null && extra && extra.side) ci.side = extra.side;
      return ci;
    }
    ci = { id: uid(), c, r, side: (extra && extra.side) || null, name: '', level: 1, pop: 0, capital: false, src };
    if (extra && extra.color) ci.color = extra.color;
    if (extra && extra.conf != null) ci.conf = extra.conf;
    list.push(ci);
    return ci;
  }
  function removeCity(c, r) {
    const k = key(c, r), t = S().tiles[k];
    S().cities = S().cities.filter(x => !(x && x.c === c && x.r === r));
    if (t && t.city) { delete t.city; if (!Object.keys(t).some(q => q !== 'src')) delete S().tiles[k]; }
    if (noCity().indexOf(k) < 0) noCity().push(k);
  }
  // cities on the screenshot (name plates), from the Units tool's detection (cached there)
  function detectedList() {
    let list = [];
    try {
      if (PP.units && PP.units.detectedCities) list = PP.units.detectedCities() || [];
      else if (PP.vision && PP.vision.detectCities && PP.board && PP.board.image && S().grid) {
        const tr = [[150, 95, 60], [100, 66, 51], [60, 60, 170]];
        try { if (PP.recog && PP.recog.tribes) PP.recog.tribes().forEach(k => { if (Array.isArray(k.color)) tr.push(k.color.slice(0, 3)); }); } catch (e) { /* ignore */ }
        list = PP.vision.detectCities(PP.board.image, Object.assign({}, S().grid), tr) || [];
      }
    } catch (e) { list = []; }
    list = list.filter(d => d && Number.isInteger(d.c) && Number.isInteger(d.r) && noCity().indexOf(key(d.c, d.r)) < 0);
    // v51 (issue #2): cities are never on neighbouring tiles (diagonals too) – of two detections next to each other the
    // surer one stays, and none next to a city the user marked (S().cities)
    const near = (a, b) => Math.max(Math.abs(a.c - b.c), Math.abs(a.r - b.r)) <= CITY_GAP; // same tile: handled below
    const known = S().cities.filter(ci => ci && noCity().indexOf(key(ci.c, ci.r)) < 0);
    const out = [];
    list.slice().sort((a, b) => (b.conf || 0) - (a.conf || 0)).forEach(d => {
      if (known.some(ci => near(ci, d) && !(ci.c === d.c && ci.r === d.r))) return;
      if (out.some(o => near(o, d) && !(o.c === d.c && o.r === d.r))) return;
      out.push(d);
    });
    return out;
  }
  const detColor = d => (Array.isArray(d.color) ? d.color.slice(0, 3).map(Math.round) : null);
  // own cities the app knows (city list side 'me', detected name plates of my colour) that are not selected yet
  function knownOwn() {
    const out = [], seen = new Set(M().cities.map(s => key(s.c, s.r)));
    // v51: never two neighbouring cities (an old saved state or two detections) – the first one stays
    const add = (c, r) => { const k = key(c, r); if (seen.has(k) || out.concat(M().cities).some(o => { const g = Math.max(Math.abs(o.c - c), Math.abs(o.r - r)); return g > 0 && g <= CITY_GAP; })) return; seen.add(k); out.push({ c, r }); };
    S().cities.forEach(ci => { if (ci && ci.side === 'me' && noCity().indexOf(key(ci.c, ci.r)) < 0) add(ci.c, ci.r); });
    detectedList().forEach(d => { if (!cityEntry(d.c, d.r) && sideOf(detColor(d)) === 'me') add(d.c, d.r); });
    return out;
  }
  // v52 (user): every city already marked on the map (detected name plates + the city list), not yet chosen, not an
  // enemy and not taken away – for "Select all pre-marked cities" in ①
  function preMarked() {
    const m = M(), seen = new Set(m.cities.map(s => key(s.c, s.r))), out = [];
    const ok = (c, r) => { const k = key(c, r); if (seen.has(k) || noCity().indexOf(k) >= 0 || enemyAt(c, r)) return; const ce = cityEntry(c, r); if (ce && ce.side === 'enemy') return; seen.add(k); out.push({ c, r }); };
    S().cities.forEach(ci => { if (ci) ok(ci.c, ci.r); });
    detectedList().forEach(d => ok(d.c, d.r));
    return out;
  }
  // select a city tile (creates the city entry if the app did not know it)
  function selectCity(c, r, rad) {
    const m = M();
    { const nk = key(c, r), ni = noCity().indexOf(nk); if (ni >= 0 && !cityNeighbour(c, r)) noCity().splice(ni, 1); }
    // v52 (user): you can always set a city – also right next to another one (the 2-tile rule is only for suggestions)
    let s = selAt(c, r);
    if (!isCityAt(c, r)) {
      const d = detectedList().find(q => q.c === c && q.r === r);
      const made = !cityEntry(c, r) && !(S().tiles[key(c, r)] || {}).city;
      upsertCity(c, r, 'user', d ? { color: detColor(d), side: sideOf(detColor(d)) || 'me', conf: d.conf } : { side: 'me' });
      if (s) s.made = s.made || made;
      else s = { c, r, rad: 1, made };
    }
    if (!s) s = { c, r, rad: 1 };
    if (rad) s.rad = rad;
    if (m.cities.indexOf(s) < 0) {
      m.cities = m.cities.filter(x => !(x.c === c && x.r === r)).concat(s);
    }
    m.touched = true;
    ui.alt = 0;
    return s;
  }
  function unselectCity(c, r) {
    const m = M(), s = selAt(c, r), ck = key(c, r);
    // v49: its border changes go with it (tiles added to it, and tiles taken away inside its radius)
    for (const k in m.edits) if (m.edits[k] === ck) delete m.edits[k]; remDrop(m, ck);
    m.cities = m.cities.filter(x => x !== s);
    m.touched = true; ui.alt = 0;
    // a city this tool created (tap on an unknown tile) disappears again
    if (s && s.made) {
      const ce = cityEntry(c, r);
      if (ce && ce.src === 'user' && !ce.name) S().cities = S().cities.filter(x => x !== ce);
    }
    if (!m.cities.length) m.edits = {};
  }
  // v52 (user): a city taken away (last tap of the cycle or ✕) is no city any more – a wrong detection must not keep
  // blocking the tiles around it (no city within 2 tiles). Tapping the tile again makes it a city again.
  function dropCity(c, r) {
    const k = key(c, r); if (noCity().indexOf(k) < 0) noCity().push(k);
    const m = M(); m.enemies = m.enemies.filter(e => !(e.c === c && e.r === r));
  }
  // tap in step ①: city → select (3×3) → 5×5 → off; other tiles → snap to a city next to it or mark a new city
  function tapCity(c, r) {
    const s = selAt(c, r), m = M(), en = enemyAt(c, r);
    delete m.growUndo;
    if (s && isCityAt(c, r)) {
      const nm1 = cityLabel(c, r);
      if (s.rad === 1) { s.rad = 2; delete s.grow; m.touched = true; ui.alt = 0; toast(nm1 + ': 5×5 territory · tap again: enemy city'); }
      else {
        // v49: next tap = an enemy city – it stays a city, its 3×3 is left out of our territories and Border Growth
        for (const k in m.edits) if (m.edits[k] === key(c, r)) delete m.edits[k]; remDrop(m, key(c, r));
        m.cities = m.cities.filter(x => x !== s); m.touched = true; ui.alt = 0;
        const ce = cityEntry(c, r); if (ce) ce.side = 'enemy'; else upsertCity(c, r, 'user', { side: 'enemy' });
        m.enemies.push({ c, r, rad: 1 }); toast(nm1 + ': enemy city (3×3 is not ours) · tap again for 5×5');
      }
      return;
    }
    if (en && isCityAt(c, r)) {
      if (en.rad !== 2) { en.rad = 2; toast(cityLabel(c, r) + ': enemy city 5×5 · tap again to remove'); }
      else { m.enemies = m.enemies.filter(x => x !== en); unEnemy(c, r); dropCity(c, r); toast(cityLabel(c, r) + ': no city any more – tap again to mark it as a city'); }
      m.touched = true; ui.alt = 0; return;
    }
    if (en) { m.enemies = m.enemies.filter(x => x !== en); m.touched = true; ui.alt = 0; toast('Old enemy mark removed'); return; } // v51: a mark on a tile that is no city
    if (!isCityAt(c, r)) {
      // v46: a tile right next to a selected city: the detection sat one tile off → the city moves here
      // (before, the tap snapped back to the wrong tile and the real city could not be picked)
      // v52 (user: "you can always set cities, also next to another one"): only a city that came from the detection moves
      // (it was probably one tile off); next to a city you set yourself a new city is set
      const fromDet = q => { const ce = cityEntry(q.c, q.r); return !!(ce && ce.conf != null) || detectedList().some(d => d.c === q.c && d.r === q.r); };
      const adj = selCities().filter(q => Math.max(Math.abs(q.c - c), Math.abs(q.r - r)) === 1 && fromDet(q));
      if (adj.length === 1) { moveCity(adj[0], c, r); return; }
    }
    if (!isCityAt(c, r)) {
      // v52 (user): you can always set a city; detected suggestions within 2 tiles of it go away
      if (dropSuggestions(c, r)) toast('City set here – the suggestion next to it is gone', 2200);
    }
    const was = isCityAt(c, r), n = selectCity(c, r, 1);
    if (n) toast(cityLabel(c, r) + (was ? '' : ' (marked as city)') + ': 3×3 territory · tap again for 5×5');
  }
  // v51 (issue #2): cities are at least 2 tiles apart – no new city next to a known or detected one (says which)
  // v51 (issue #2): no city within CITY_GAP tiles of another one (Chebyshev: the 24 tiles around, diagonals included)
  const CITY_GAP = 2;
  // v52 (user): only cities YOU set count for the 2-tile rule (chosen in ①, marked enemy, marked by hand / in Costs);
  // the detection's suggestions (dashed rings, cities the app found itself) never block – a city next to one replaces it.
  // → the nearest user city ({ det: false }) if there is one, else the nearest suggestion ({ det: true, d })
  function cityNeighbour(c, r, except) {
    const ex = except ? key(except.c, except.r) : null, det = detectedList();
    let sug = null;
    for (let dc = -CITY_GAP; dc <= CITY_GAP; dc++) for (let dr = -CITY_GAP; dr <= CITY_GAP; dr++) {
      if (!dc && !dr) continue;
      const x = c + dc, y = r + dr, k = key(x, y), d = Math.max(Math.abs(dc), Math.abs(dr));
      if (k === ex || noCity().indexOf(k) >= 0) continue;
      const ce = cityEntry(x, y), t = S().tiles[k];
      if (selAt(x, y) || enemyAt(x, y) || (ce && ce.src !== 'auto') || (t && t.city && t.src !== 'auto')) return { c: x, r: y, det: false };
      if (!sug || d < sug.d) { if (ce || isCityAt(x, y) || det.some(q => q.c === x && q.r === y)) sug = { c: x, r: y, det: true, d }; }
    }
    return sug;
  }
  // the suggestions within 2 tiles of (c, r) go away (a city is set there)
  function dropSuggestions(c, r) {
    let n = 0;
    for (let dc = -CITY_GAP; dc <= CITY_GAP; dc++) for (let dr = -CITY_GAP; dr <= CITY_GAP; dr++) {
      if (!dc && !dr) continue;
      const x = c + dc, y = r + dr, k = key(x, y);
      if (noCity().indexOf(k) >= 0 || selAt(x, y) || enemyAt(x, y)) continue;
      const ce = cityEntry(x, y), t = S().tiles[k];
      if ((ce && ce.src !== 'auto') || (t && t.city && t.src !== 'auto')) continue;
      if (ce || isCityAt(x, y) || detectedList().some(q => q.c === x && q.r === y)) { noCity().push(k); n++; }
    }
    return n;
  }
  // v52 (user): the 2-tile rule is only for the detection's suggestions (detectedList) – whatever you set yourself is never
  // blocked, so this never stops you any more (kept for the callers)
  function cityNearHere() { return false; }
  // v51: an enemy mark taken off → the city is no longer shown as an enemy's (unless its name plate says so)
  function unEnemy(c, r) {
    const ce = cityEntry(c, r); if (!ce || ce.side !== 'enemy') return;
    const d = detectedList().find(q => q.c === c && q.r === r); ce.side = (d && sideOf(detColor(d))) || 'me';
  }
  // the selected city s really is on (c, r): no city on the old tile any more, territory, name and border edits move along
  function moveCity(s, c, r) {
    if (cityNearHere(c, r, s)) return;
    const m = M(), oldK = key(s.c, s.r), newK = key(c, r), ce = cityEntry(s.c, s.r);
    const keep = ce ? { name: ce.name, side: ce.side, color: ce.color, level: ce.level, pop: ce.pop, capital: ce.capital } : null;
    const d = detectedList().find(q => q.c === c && q.r === r);
    removeCity(s.c, s.r);
    const ne = upsertCity(c, r, 'user', d ? { color: detColor(d), side: sideOf(detColor(d)) || 'me', conf: d.conf } : { side: (keep && keep.side) || 'me' });
    if (ne && keep) {
      if (keep.name && !ne.name) ne.name = keep.name;
      if (keep.side) ne.side = keep.side;
      if (keep.color && !ne.color) ne.color = keep.color;
      ['level', 'pop', 'capital'].forEach(f => { if (keep[f] && !ne[f]) ne[f] = keep[f]; });
    }
    // same entry, same place in the list: City A stays City A, the territory size stays
    m.cities = m.cities.filter(x => x === s || !(x.c === c && x.r === r));
    s.c = c; s.r = r;
    for (const k in m.edits) { if (m.edits[k] === oldK) m.edits[k] = newK; else if (remOf(m.edits[k]).indexOf(oldK) >= 0) m.edits[k] = '-' + remOf(m.edits[k]).map(x => (x === oldK ? newK : x)).join('|'); }
    delete m.edits[newK];
    if (ui.editCity === oldK) ui.editCity = newK;
    m.touched = true; ui.alt = 0;
    toast(cityLabel(c, r) + ' moved here · ↶ to undo');
  }
  // name as shown in the chips (City A, B … by selection order)
  const cityLabel = (c, r) => {
    const ce = cityEntry(c, r);
    if (ce && ce.name) return ce.name;
    const k = selCities().findIndex(s => s.c === c && s.r === r);
    return k >= 0 ? cityName({}, k) : 'City';
  };
  // Edit borders: add a tile next to the territory / remove a territory tile (want: true add, false remove, null toggle)
  // v44: borders are edited for ONE city (ui.editCity = 'c,r'): tap a tile → it belongs to that city (also when it
  // belonged to another one); tap one of its tiles → it is removed. want: true add, false remove, null toggle.
  function editCityK(A) {
    A = A || area();
    const isE = typeof ui.editCity === 'string' && ui.editCity.startsWith('e:') && A.enemies.some(e => 'e:' + key(e.c, e.r) === ui.editCity);
    if (!isE && !A.cities.some(ci => key(ci.c, ci.r) === ui.editCity)) ui.editCity = A.cities.length ? key(A.cities[0].c, A.cities[0].r) : A.enemies.length ? 'e:' + key(A.enemies[0].c, A.enemies[0].r) : null;
    return ui.editCity;
  }
  // v53: borders of an enemy city – tap one of its tiles → not its any more; tap a tile next to it → its
  function editEnemyBorder(A, ek, c, r, want) {
    const m = M(), k = key(c, r), ck = ek.slice(2), [ec, er] = ck.split(',').map(Number), e = A.enemies.find(x => key(x.c, x.r) === ck);
    if (!e) return 'none';
    if (A.enemy.get(k) === ck) { if (want === true) return 'same'; m.edits[k] = remAdd(m.edits[k], ek); }
    else {
      if (want === false) return 'same';
      const near = Math.max(Math.abs(c - ec), Math.abs(r - er)) <= (e.rad || 1) || NB.some(([dc, dr]) => A.enemy.get(key(c + dc, r + dr)) === ck);
      if (!near) return 'far';
      m.edits[k] = ek;
    }
    m.touched = true; ui.alt = 0;
    return 'ok';
  }
  function editBorder(c, r, want) {
    const m = M(), A = area(), k = key(c, r), ek = editCityK(A);
    if (!ek) return 'none';
    if (isCityAt(c, r)) return 'city';
    if (ek.startsWith('e:')) return editEnemyBorder(A, ek, c, r, want);
    if (!A.cities.length) return 'none';
    const ci = A.cities.find(x => key(x.c, x.r) === ek), mine = A.ownerOf(c, r) === ci.k;
    if (mine) {
      if (want === true) return 'same';
      m.edits[k] = remAdd(m.edits[k], ek);                                // not this city's any more (others may have it)
    } else {
      if (want === false) return 'same';
      const near = Math.max(Math.abs(c - ci.c), Math.abs(r - ci.r)) <= ci.rad || NB.some(([dc, dr]) => A.ownerOf(c + dc, r + dr) === ci.k);
      if (!near) return 'far';
      m.edits[k] = ek;                                                    // belongs to the chosen city
    }
    m.touched = true; ui.alt = 0;
    return 'ok';
  }

  // ------------------------------------------------------------------ painting
  function storeTile(c, r, o) {
    const tiles = S().tiles, k = key(c, r), cur = tiles[k] || {};
    const next = Object.assign({}, cur, o, { src: 'user' });
    next.res = (next.res || []).filter((x, i, a) => a.indexOf(x) === i && RES_TER[x] === next.terrain);
    if (!next.city) delete next.city;
    delete next.mk;
    if (!next.bld) next.bld = null;
    tiles[k] = next;
  }
  function brushOn(id, x) {
    if (id === 'enemy') return M().enemyT.indexOf(key(x.c, x.r)) >= 0;
    if (id === 'unit') return M().unitT.indexOf(key(x.c, x.r)) >= 0;
    if (id === 'ruin') return !!x.ruin;
    if (id === 'city') return x.terrain === 'city';
    if (id === 'cloud') return x.stored && !!x.cloud;
    if (id === 'monument') return !!x.monument;
    if (id === 'water' && x.cloud) return false;
    if (TER_B.indexOf(id) >= 0) return x.stored && x.terrain === id && !x.bld && !x.res.length;
    if (RES_B.indexOf(id) >= 0) return x.res.indexOf(id) >= 0;
    return x.bld === id;
  }
  function applyBrush(c, r, id, on) {
    if (!inPaint(c, r) || BRUSH.indexOf(id) < 0) return;
    const x = cellAt(c, r), k = key(c, r);
    // v50 enemy territory: only the mark – what the tile is stays as it is (also for the training data)
    if (id === 'enemy') {
      if (x.terrain === 'city') return;
      const m = M(); m.enemyT = m.enemyT.filter(q => q !== k); if (on) m.enemyT.push(k);
      return;
    }
    // v50 a unit stands on the tile (also on a city): only the mark – what the tile is stays as it is
    if (id === 'unit') { const m = M(); m.unitT = m.unitT.filter(q => q !== k); if (on) m.unitT.push(k); return; }
    // v52 a ruin: only the mark (what the tile is stays) – off also removes a detected ruin
    if (id === 'ruin') {
      if (x.terrain === 'city') return;
      const m = M(); m.ruinT = m.ruinT.filter(q => q !== k); m.noRuin = m.noRuin.filter(q => q !== k);
      if (on) m.ruinT.push(k); else { const a = autoTerrain(c, r); if (a && a.ruin) m.noRuin.push(k); }
      return;
    }
    if (id === 'city') {
      // a city inside the area is one of the planned cities (own territory 3×3)
      if (on && cityNearHere(c, r)) return;
      if (on) dropSuggestions(c, r);
      if (on) { upsertCity(c, r, 'user', { side: 'me' }); storeTile(c, r, { terrain: 'field', res: [], bld: null }); selectCity(c, r); }
      else { unselectCity(c, r); removeCity(c, r); delete S().tiles[k]; }
      return;
    }
    if (x.terrain === 'city') { if (!ui.paint || ui.paint.first) toast('City tile – use the City brush to remove it'); return; }
    if (id === 'monument') { if (on) storeTile(c, r, { terrain: 'field', res: [], bld: 'monument' }); else delete S().tiles[k]; return; }
    if (TER_B.indexOf(id) >= 0) {
      if (!on) { delete S().tiles[k]; return; } // back to "not marked" (= Empty)
      // v49: a terrain brush sets just that terrain – "Empty" really is empty (a detected fruit / crop / building goes);
      // resources and buildings are added with their own brushes
      storeTile(c, r, { terrain: id, res: [], bld: null });
      return;
    }
    if (RES_B.indexOf(id) >= 0) {
      const ter = RES_TER[id];
      if (!on) {
        storeTile(c, r, { terrain: x.terrain, res: x.res.filter(q => q !== id), bld: (id === 'crop' && x.bld === 'farm') || (id === 'ore' && x.bld === 'mine') ? null : x.bld === 'other' ? x.other : x.bld });
        return;
      }
      let res = x.terrain === ter ? x.res.filter(q => q !== 'crop' && q !== 'fruit' && q !== 'ore') : [];
      res = res.concat(id);
      // Market / workshops need a tile without resource; Farm needs Crop, Mine needs Metal
      let bld = x.terrain === ter ? x.bld : null;
      if (bld && ((UNIQUE.indexOf(bld) >= 0 && id !== 'crop') || (bld === 'farm' && id !== 'crop'))) bld = null; // a Market / workshop may stand on Crop
      storeTile(c, r, { terrain: ter, res, bld: bld === 'other' ? x.other : bld });
      return;
    }
    // buildings
    if (!on) { storeTile(c, r, { terrain: x.terrain, res: x.res, bld: null }); return; }
    if (UNIQUE.indexOf(id) >= 0) {
      const T = terr(), own = T.ownerOf(c, r);
      if (own >= 0 && !T.implicit) {
        for (const y of areaCells(T)) {
          if (y.bld === id && !(y.c === c && y.r === r) && T.ownerOf(y.c, y.r) === own) {
            storeTile(y.c, y.r, { terrain: y.terrain, res: y.res, bld: null });
            toast(nm(id) + ' moved – one per city');
          }
        }
      }
    }
    const ter = BASE[id];
    const res = id === 'farm' ? ['crop'] : id === 'mine' ? ['ore'] : UNIQUE.indexOf(id) >= 0 && x.res.indexOf('crop') >= 0 ? ['crop'] : [];
    storeTile(c, r, { terrain: ter, res, bld: id });
  }
  function paintAt(c, r) {
    if (!ui.paint || !ui.brush) return;
    const k = key(c, r);
    if (ui.paint.done.has(k) || !inPaint(c, r)) return;
    ui.paint.done.add(k);
    applyBrush(c, r, ui.brush, ui.paint.on);
    ui.paint.first = false;
  }
  function fitTiles(list, maxTile) {
    if (!list.length || !PP.board || !PP.grid || !PP.board.visibleRect) return;
    const pts = [];
    for (const [c, r] of list) PP.grid.corners(c, r).forEach(p => pts.push(p));
    const xs = pts.map(p => p.x), ys = pts.map(p => p.y);
    const w = Math.max(...xs) - Math.min(...xs), h = Math.max(...ys) - Math.min(...ys);
    // fit into the map area above the collapsed panel: an expanded panel would shrink the map to a dot
    // (and it stayed that small after the panel went back down)
    const vr = PP.board.visibleRect(), fr = PP.board.fitRect ? PP.board.fitRect() : vr, g = S().grid, tw = Math.max(Math.abs(g.ux + g.vx), Math.abs(g.ux - g.vx)) || 1;
    let s = Math.min((fr.w - 16) / w, (fr.h - 30) / h);
    if (maxTile) s = Math.min(s, maxTile / tw);
    const cx = (Math.max(...xs) + Math.min(...xs)) / 2, cy = (Math.max(...ys) + Math.min(...ys)) / 2;
    // centred in what is visible now; panel expanded → centre again in the bigger area once it goes back down
    PP.board.setView({ s, x: vr.x + vr.w / 2 - cx * s, y: vr.y + vr.h / 2 - cy * s });
    refitOnPeek = vr.h < fr.h - 1 ? { list, maxTile, view: PP.board.view } : null;
  }
  // v52 (tester): checking tiles one by one – bigger on a large screen (a tile was at most 110 px, small on a PC)
  const chkTile = () => { const fr = PP.board && PP.board.fitRect ? PP.board.fitRect() : { h: 600 }; return Math.max(110, Math.min(240, fr.h / 4)); };
  let refitOnPeek = null;
  // core: the bottom sheet switched between peek and expanded
  function onSheet(peek) {
    const r = refitOnPeek; refitOnPeek = null;
    if (!peek || !r) return;
    // only if the user has not moved the map since
    const v = PP.board.view;
    if (Math.abs(v.s - r.view.s) > 1e-6 || Math.abs(v.x - r.view.x) > 0.5 || Math.abs(v.y - r.view.y) > 0.5) return;
    requestAnimationFrame(() => fitTiles(r.list, r.maxTile));
  }
  function fitRegion() {
    const A = area(); if (!A.n) return;
    const l = [...A.owner.keys()].map(k => k.split(',').map(Number));
    if (ui.step === 1) fringe(A).forEach(q => l.push(q));
    fitTiles(l, 150);
  }
  function fitPlan() {
    const p = curPlan(planResult()); if (!p) { fitRegion(); return; }
    const l = [];
    const of = onlyOn(p);
    if (of === 'grow') { const A = area(); growCities().forEach(g => l.push([g.ci.c, g.ci.r])); A.ring.forEach(k => l.push(k.split(',').map(Number))); fitTiles(l, 150); return; }
    if (of) { onlySteps(p, of).forEach(s => l.push([s.c, s.r])); fitTiles(l, 150); return; }
    p.tiles.forEach(t => l.push([t.c, t.r]));
    p.buildings.forEach(b => { l.push([b.c, b.r]); (b.producers || []).forEach(q => l.push([q.c, q.r])); });
    if (!l.length) { fitRegion(); return; }
    fitTiles(l, 150);
  }
  const mode = {
    label: 'Market', icon: '🏪',
    mapAct: () => mapActHtml(),
    sheetExtra: () => (ui.step === 3 && S().ui && S().ui.barMin ? '<button type="button" data-sx="bar" title="Show the step bar on the map" aria-label="Show the step bar on the map">▭</button>' : ''),
    sheetExtraClick(ev) { const b = ev.target.closest('[data-sx]'); if (b && b.dataset.sx === 'bar') { S().ui.barMin = false; PP.app.commit(); } },
    mapActClick,
    hint() {
      // v53: the tile network is still at work (a few seconds) – the tiles are filled in when it is done
      const det = detecting();                     // also starts the network once there is a screenshot + grid
      if (det && !ui.borders && !ui.chk && ui.step !== 1 && selCities().length) return '🔍 Recognising the tiles on your screenshot…';
      if (ui.step === 2 && !ui.brush && !ui.chk && cnnMap() === false && S().board === 'image' && S().grid && PP.tilecnn && PP.tilecnn.failed) return 'Automatic recognition is not available on this device – pick a brush and tap tiles';
      if (ui.step === 1 || !selCities().length) {
        if (ui.borders) { const A = area(), ek = editCityK(A), ci = A.cities.find(x => key(x.c, x.r) === ek); return ci ? 'Editing ' + cityName(ci, ci.k) + ': tap a tile to give it to ' + cityName(ci, ci.k) + ' · tap one of its tiles to remove it' : ''; }
        return selCities().length ? 'Tap a city: 3×3 → 5×5 → enemy → off · wrong tile? tap the right one' : 'Tap your own cities (the city tile) to plan their Markets';
      }
      if (ui.step === 2 && ui.chk) return ui.chk.edit ? 'Pick what the framed tile is – tap a brush in the panel' : '✓ if the framed tile is what it says · ✗ if not';
      if (ui.step === 2) return ui.brush ? 'Tap tiles: ' + nm(ui.brush) + ' (tap again = remove)' : 'Pick a brush, then tap tiles';
      if (ui.only === 'forest') return '🪓 Only the forests to cut down (🔥 = burn), in the order of the plan';
      if (ui.only === 'destroy') return '💥 Only the buildings to destroy, in the order of the plan';
      if (ui.only === 'plant') return '🌲 Only the forests to grow, in the order of the plan';
      if (ui.only === 'grow') return '🌱 Cities that take Border Growth (dashed: the tiles they get)';
      return 'Tap a Market or a city to see what belongs to it · tap any tile for details';
    },
    onEnter() {
      const m = M();
      ui.only = null;
      if (!m.touched && !m.cities.length) knownOwn().forEach(q => { if (cityEntry(q.c, q.r)) m.cities.push({ c: q.c, r: q.r, rad: 1 }); });
      // v49: a game opens in the step it was left in (③ with its saved plan), else ② once cities are chosen
      if (!selCities().length) ui.step = 1;
      else if (!ui.entered && (m.lastStep === 2 || m.lastStep === 3)) ui.step = m.lastStep;
      else if (ui.step === 1 && !ui.entered) ui.step = 2;
      ui.entered = true;
    },
    onExit() { ui.paint = null; ui.edit = null; },
    wantsDrag(t) {
      if (!t) return false;
      if (ui.step === 1 || !selCities().length) {
        if (!ui.borders) return false;
        const A = area(), ek = editCityK(A), ci = A.cities.find(x => key(x.c, x.r) === ek);
        if (!ci) return false;
        return A.ownerOf(t.c, t.r) === ci.k || Math.max(Math.abs(t.c - ci.c), Math.abs(t.r - ci.r)) <= ci.rad || NB.some(([dc, dr]) => A.ownerOf(t.c + dc, t.r + dr) === ci.k);
      }
      // v52 (user, B8): no painting by dragging any more – a brush sets one tile per tap, dragging always moves the map
      return false;
    },
    onDrag(phase, t) {
      if (ui.step === 1 || !selCities().length) {
        if (phase === 'start') { const A = area(), ek = editCityK(A), ci = A.cities.find(x => key(x.c, x.r) === ek); ui.edit = { want: !(ci && A.ownerOf(t.c, t.r) === ci.k), done: new Set() }; }
        if (ui.edit && t && (phase === 'start' || phase === 'move' || phase === 'end')) {
          const k = key(t.c, t.r);
          if (!ui.edit.done.has(k)) { ui.edit.done.add(k); editBorder(t.c, t.r, ui.edit.want); }
        }
        if (phase === 'end' || phase === 'cancel') { ui.edit = null; PP.app.commit(); return; }
        PP.board.redraw();
        return;
      }
      if (ui.step === 2) {
        if (phase === 'start') { ui.paint = { on: !brushOn(ui.brush, cellAt(t.c, t.r)), done: new Set(), first: true }; paintAt(t.c, t.r); }
        else if (phase === 'move' && ui.paint) paintAt(t.c, t.r);
        else if (ui.paint) { if (phase === 'end') paintAt(t.c, t.r); ui.paint = null; PP.app.commit(); return; }
        PP.board.redraw();
      }
    },
    onSheet,
    onTap(t) {
      if (ui.step === 1 || !selCities().length) {
        if (ui.borders) {
          const A0 = area(), sel = A0.cities.find(x => x.c === t.c && x.r === t.r), selE = A0.enemies.find(x => x.c === t.c && x.r === t.r);
          if (sel) { ui.editCity = key(sel.c, sel.r); toast('Editing ' + cityName(sel, sel.k)); PP.app.commit(); return; } // tap a city: edit that one
          if (selE) { ui.editCity = 'e:' + key(selE.c, selE.r); toast('Editing ' + enemyName(selE)); PP.app.commit(); return; }
          const r = editBorder(t.c, t.r, null);
          const A = area();
          if (String(ui.editCity).startsWith('e:')) {
            const e = A.enemies.find(x => 'e:' + key(x.c, x.r) === ui.editCity);
            if (r === 'far') toast('Too far from ' + enemyName(e) + ' – pick another city above');
            else if (r === 'city') tapCity(t.c, t.r);
            else if (r === 'ok' && e) toast(A.enemy.get(key(t.c, t.r)) === key(e.c, e.r) ? '→ ' + enemyName(e) : 'Removed from ' + enemyName(e), 1200);
            PP.app.commit(); return;
          }
          const ci = A.cities.find(x => key(x.c, x.r) === ui.editCity);
          if (r === 'far') toast('Too far from ' + cityName(ci, ci.k) + ' – pick another city above');
          else if (r === 'city') tapCity(t.c, t.r);
          else if (r === 'none') toast('Tap a city first');
          else if (r === 'ok' && ci) toast(A.ownerOf(t.c, t.r) === ci.k ? '→ ' + cityName(ci, ci.k) : 'Removed from ' + cityName(ci, ci.k), 1200);
        } else tapCity(t.c, t.r);
        PP.app.commit(); return;
      }
      if (ui.step === 2 && ui.hl && ui.hlT && ui.hl.has(key(t.c, t.r))) {
        const k = key(t.c, t.r); if (ui.hlOut.has(k)) ui.hlOut.delete(k); else ui.hlOut.add(k);
        PP.board.redraw(); PP.app.refresh(); return;
      }
      if (ui.step === 2 && ui.brush) {
        if (!inPaint(t.c, t.r)) { toast('Outside the cities’ territories – change them in ① Cities'); return; }
        ui.paint = null;
        const x0 = cellAt(t.c, t.r), on = !brushOn(ui.brush, x0);
        applyBrush(t.c, t.r, ui.brush, on);
        // v44: say whose tile it is
        { const A = area(), o = A.ownerOf(t.c, t.r), ci = A.cities[o];
          toast((ci ? cityName(ci, o) : inRing(t.c, t.r) ? 'Border Growth ring' : 'Outside the territories'), 1200); }
        PP.app.commit(); return;
      }
      if (ui.step === 3 && ui.lockMode) { lockToggle(t.c, t.r); return; }
      ui.sel = ui.sel && ui.sel.c === t.c && ui.sel.r === t.r ? null : (inArea(t.c, t.r) ? { c: t.c, r: t.r } : null);
      // v51: a tapped tile in ③ wants its "✓ Built" – the step bar comes back if it was folded away (on the phone the
      // way back was a small button on the sheet's edge, so the bar – and "Built" – seemed to be missing)
      if (ui.sel && ui.step === 3 && S().ui && S().ui.barMin) { S().ui.barMin = false; PP.app.commit(); return; }
      PP.app.refresh();
    },
    renderPanel,
    drawUnder,
    drawOver,
  };

  // ------------------------------------------------------------------ drawer
  let cssDone = false;
  function injectCss() {
    if (cssDone) return; cssDone = true;
    const s = document.createElement('style');
    s.textContent = `
.mk{font-size:14px;line-height:1.35}
.mk h3{margin:12px 0 4px;font-size:14px;color:var(--muted,#9aa5c8);font-weight:700;text-transform:none}
.mk svg{vertical-align:middle}
.mk .mk-steps{display:flex;gap:3px;background:var(--bg,#12172b);border-radius:10px;padding:3px;margin:0 0 6px}
.mk .mk-steps button{flex:1;min-width:0;border:0;background:none;color:var(--muted,#9aa5c8);font-weight:650;font-size:13px;padding:6px 2px;border-radius:8px;line-height:1.1;min-height:36px;white-space:nowrap;touch-action:manipulation}
.mk .mk-steps button.on{background:var(--panel2,#252e52);color:var(--text,#e8ecf8)}
.mk .mk-steps button:disabled{opacity:.4}
.mk .mk-pal{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:3px;margin:0 0 2px}
.mk .mk-ptabs{display:flex;gap:3px;background:var(--bg,#12172b);border-radius:10px;padding:3px;margin:0 0 5px}
.mk .mk-ptabs button{flex:1;min-width:0;border:0;background:none;color:var(--muted,#9aa5c8);font-weight:700;font-size:12.5px;border-radius:8px;min-height:32px;white-space:nowrap;position:relative;touch-action:manipulation}
.mk .mk-ptabs button.on{background:var(--panel2,#252e52);color:var(--text,#e8ecf8);box-shadow:inset 0 0 0 1px rgba(255,255,255,.12)}
.mk .mk-ptabs button i{position:absolute;top:5px;right:8px;width:6px;height:6px;border-radius:50%;background:var(--gold,#ffd166)}
.mk .mk-pal button{border:1px solid var(--line,#33406e);background:var(--panel2,#252e52);color:var(--text,#e8ecf8);border-radius:8px;padding:2px 0 1px;font-size:clamp(7.5px,2.45vw,9.5px);letter-spacing:-.4px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:0;min-width:0;min-height:44px;overflow:hidden;white-space:nowrap;touch-action:manipulation}
.mk .mk-pal button span{font-size:18px;line-height:1.1;height:22px;display:flex;align-items:center}
.mk .mk-pal button.on{border-color:var(--gold,#ffd166);background:rgba(255,209,102,.22);color:var(--gold,#ffd166);box-shadow:inset 0 0 0 1px var(--gold,#ffd166)}
.mk .mk-pal button.t{background:rgba(155,211,90,.08)}
.mk .mk-pal button.rs{background:rgba(255,255,255,.04);border-style:dashed}
.mk .mk-pal button.b{background:rgba(76,201,240,.08)}
.mk .mk-pal button.o{background:rgba(255,255,255,.03)}
.mk .mk-pal button.en.on{border-color:#ef476f;background:rgba(239,71,111,.22);color:#ff8fa3;box-shadow:inset 0 0 0 1px #ef476f}
.mk .mk-pal button.on{background:rgba(255,209,102,.22)}
.mk .mk-plan{margin:6px 0 2px;min-height:46px;font-size:15px;border-radius:12px}
.mk .mk-pal button.go{background:var(--accent,#4cc9f0);color:#08121f;border-color:transparent;font-weight:800;font-size:11px}
.mk .mk-btn{display:block;width:100%;border:0;border-radius:11px;padding:10px;margin:6px 0;font-weight:700;background:var(--panel2,#252e52);color:var(--text,#e8ecf8);min-height:44px;font-size:14px}
.mk .mk-btn.pri{background:var(--accent,#4cc9f0);color:#08121f}
.mk .mk-btn.ok{background:rgba(6,214,160,.18);color:var(--ok,#06d6a0);border:1px solid rgba(6,214,160,.5)}
.mk .mk-btn.sm{display:inline-block;width:auto;min-height:36px;padding:6px 12px;font-size:13px;margin:4px 4px 4px 0}
.mk .mk-note{color:var(--muted,#9aa5c8);font-size:12.5px;margin:6px 0}
.mk .mk-lead{margin:2px 0 0}.mk .mk-lead:empty{display:none}.mk .mk-lead .mk-btn{margin:0}
.mk .mk-tip{font-size:13px;color:var(--muted,#9aa5c8);padding:8px 2px;text-align:center}
#drawer.peek .mk .mk-steps{margin-bottom:4px}#drawer.peek .mk .mk-steps button{min-height:30px;padding:3px 2px}
#drawer.peek .mk .mk-pal.all{grid-template-columns:none;grid-auto-flow:column;grid-auto-columns:calc((100% - 28px) / 7.5);overflow-x:auto;scrollbar-width:none;overscroll-behavior-x:contain}
#drawer.peek .mk .mk-pal.all::-webkit-scrollbar{display:none}
#drawer.peek .mk .mk-go .mk-btn{min-height:36px}
#drawer.peek .mk .mk-key{min-height:0;padding:4px 6px 4px 10px}
#drawer.peek .mk .mk-lock:not(.mk-lock-low),#drawer:not(.peek) .mk .mk-lock-low{display:none}
#drawer.peek .mk .mk-key .km~.km{display:none}
#drawer.peek .mk .kh b{font-size:30px!important;line-height:1!important}
#drawer.peek .mk .kh{display:inline-flex!important;margin-right:8px}
.mk .mk-key{display:flex;align-items:center;gap:8px;background:var(--panel2,#252e52);border:1px solid var(--line,#33406e);border-radius:12px;padding:6px 6px 6px 10px;min-height:44px}
.mk .mk-key .t{flex:1;min-width:0;font-size:13.5px;line-height:1.3}
.mk .mk-key .t b.g{color:var(--gold,#ffd166);font-size:16px}
.mk .mk-key .t small{color:var(--muted,#9aa5c8);font-size:12px}
.mk .mk-key .mk-btn{margin:0;width:auto;min-height:40px;padding:6px 10px;font-size:13px;flex:none}
.mk .mk-spin{display:inline-block;width:16px;height:16px;border:2.5px solid rgba(255,255,255,.25);border-top-color:var(--accent,#4cc9f0);border-radius:50%;animation:mkspin .8s linear infinite;vertical-align:-3px;margin-right:6px}
@keyframes mkspin{to{transform:rotate(360deg)}}
.mk .mk-alts{display:grid;grid-template-columns:1fr 1fr;gap:5px;margin:6px 0 2px}
.mk .mk-alt:disabled{opacity:.6;cursor:default}
.mk .mk-alt{flex:1;min-width:0;border:1px solid var(--line,#33406e);background:var(--panel2,#252e52);color:var(--text,#e8ecf8);border-radius:10px;padding:4px 3px;font-size:11.5px;line-height:1.25;text-align:center;min-height:44px}
.mk .mk-alt b{display:block;font-size:13.5px;color:var(--gold,#ffd166)}
.mk .mk-alt.on{border-color:var(--accent,#4cc9f0);box-shadow:inset 0 0 0 1px var(--accent,#4cc9f0)}
.mk .mk-opts{display:grid;grid-template-columns:1fr 1fr;gap:5px;margin:4px 0}
.mk .mk-opt{display:flex;align-items:center;gap:6px;border:1px solid var(--line,#33406e);background:var(--bg,#12172b);color:var(--muted,#9aa5c8);border-radius:10px;padding:5px 7px;min-height:42px;text-align:left;font-size:12.5px;line-height:1.2}
.mk .mk-opt .bx{flex:none;width:18px;height:18px;border-radius:5px;border:2px solid var(--line,#33406e);display:flex;align-items:center;justify-content:center;font-size:12px;font-weight:900}
.mk .mk-opt.on{color:var(--text,#e8ecf8);border-color:rgba(76,201,240,.6);background:rgba(76,201,240,.1)}
.mk .mk-opt.on .bx{background:var(--accent,#4cc9f0);border-color:var(--accent,#4cc9f0);color:#08121f}
.mk .mk-opt small{display:block;color:var(--muted,#9aa5c8);font-size:11px}
.mk .mk-opt.wide{grid-column:1/-1}
.mk .mk-city{display:flex;align-items:center;gap:7px;margin:10px 0 0;padding:5px 2px 3px;border-bottom:2px solid var(--cc,#4cc9f0);font-size:14px}
.mk .mk-city .dot{width:12px;height:12px;border-radius:50%;background:var(--cc,#4cc9f0);flex:none}
.mk .mk-city .nmx{flex:1;min-width:0;font-weight:700;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.mk .mk-city .inc{color:var(--gold,#ffd166);font-weight:700;white-space:nowrap}
.mk ol.mk-list{list-style:none;margin:2px 0 6px;padding:0}
.mk ol.mk-list li{display:flex;align-items:center;gap:7px;padding:5px 2px;border-bottom:1px solid rgba(255,255,255,.06);font-size:13px;min-height:32px}
.mk ol.mk-list li .no{flex:none;min-width:22px;height:22px;padding:0 3px;box-sizing:border-box;border-radius:11px;background:#ffd166;color:#1b1300;font-weight:800;font-size:11.5px;display:flex;align-items:center;justify-content:center}
.mk ol.mk-list li .no.ex{background:rgba(255,255,255,.18);color:var(--text,#e8ecf8)}
.mk ol.mk-list li .ic{font-size:17px;width:24px;text-align:center;flex:none;display:flex;justify-content:center}
.mk ol.mk-list li .tx{flex:1;min-width:0}
.mk ol.mk-list li .tx small{color:var(--muted,#9aa5c8)}
.mk ol.mk-list li .co{font-weight:700;white-space:nowrap}
.mk ol.mk-list li.sel{background:rgba(76,201,240,.12)}
.mk .mk-btn.on{box-shadow:inset 0 0 0 2px #ffb703;background:rgba(255,183,3,.15)}
.mk .mk-grow{margin:12px 0 4px;padding:10px;border:1px solid var(--line,#33406e);border-radius:12px;background:rgba(123,211,137,.05)}
.mk .gw-t{font-weight:800;margin-bottom:6px}
.mk .tc-order{display:flex;flex-wrap:wrap;align-items:center;gap:4px 6px;font-size:13px}
.mk .tc-order span{background:rgba(255,255,255,.06);border-radius:8px;padding:4px 8px}
.mk .tc-order i{font-style:normal;color:var(--muted,#9aa5c8)}
.mk .gw-menu{margin:6px 0;padding:8px 10px;border:1px solid var(--line,#33406e);border-radius:12px;background:rgba(255,255,255,.03)}
.mk .gw-mh{display:flex;align-items:center;justify-content:space-between;margin-bottom:6px}
.mk .gw-pick{display:flex;flex-wrap:wrap;gap:6px}
.mk .mk-ecity{display:flex;flex-wrap:wrap;align-items:center;gap:5px;margin:2px 0 6px}
.mk .mk-ecity span{color:var(--muted,#9aa5c8);font-size:12.5px;font-weight:700;margin-right:2px}
.mk .mk-ecity button{border:2px solid transparent;border-radius:9px;padding:6px 10px;background:var(--panel2,#252e52);color:var(--text,#e8ecf8);font-weight:800;font-size:13px;box-shadow:inset 4px 0 0 var(--cc)}
.mk .mk-ecity button.on{border-color:var(--cc);background:color-mix(in srgb,var(--cc) 25%,transparent)}
.mk .gw-prio{display:flex;gap:5px}
.mk .gw-t3{display:flex;align-items:center;gap:5px;flex-wrap:wrap;margin:6px 0}
.mk .mk-warn-u{margin:6px 0;padding:7px 10px;border-radius:10px;background:rgba(255,183,3,.12);border:1px solid rgba(255,183,3,.45);color:#ffd27a;font-size:13px;line-height:1.35}
.mk .mk-warn-u .lnk{color:#ffb703;font-weight:700}
.mk .gw-try{margin:10px 0 4px;padding:9px 10px;border:1px dashed var(--line,#33406e);border-radius:10px}
.mk .gw-tryc{display:flex;flex-wrap:wrap;gap:5px;margin-top:6px}
.mk .gw-tryc button{display:flex;flex-direction:column;align-items:flex-start;gap:1px;border:1px solid var(--line,#33406e);border-left:4px solid var(--cc);background:var(--bg,#12172b);border-radius:9px;padding:5px 9px;min-height:40px;font-size:12.5px;color:var(--text,#e8ecf8)}
.mk .gw-tryc button small{color:var(--muted,#9aa5c8);font-size:11px}
.mk .gw-tryc button.on{background:rgba(123,211,137,.16);border-color:#7bd389;border-left-color:var(--cc)}
.mk .gw-tryc button.on small{color:#7bd389}
.mk .gw-tryr{margin-top:8px;font-size:13.5px}
.mk .gw-tryr small{color:var(--muted,#9aa5c8)}
.mk .mk-chk{margin:6px 0;padding:8px 10px;border-radius:10px;background:rgba(255,183,3,.10);border:1px solid rgba(255,183,3,.4)}
.mk .mk-chkh{display:flex;align-items:center;gap:8px;flex-wrap:wrap;color:#ffd27a;font-size:13px}
.mk .mk-chkh .mk-btn{margin:0 0 0 auto}
.mk .mk-chkg{display:flex;align-items:center;gap:12px;margin-top:6px;font-size:13px}
.mk .mk-chkg span{flex:1;display:flex;align-items:center;gap:6px}
.mk .mk-view{margin:6px 0;padding:8px 10px;border-radius:10px;background:rgba(76,201,240,.12);border:1px solid rgba(76,201,240,.5);font-size:13px;display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.mk .mk-view .mk-btn{margin:0 0 0 auto}
.mk .mk-plans{margin:10px 0 4px;padding:8px 10px;border:1px solid var(--line,#33406e);border-radius:10px;overflow-x:auto}
.mk .mk-plans table{width:100%;border-collapse:collapse;font-size:12.5px;margin-top:6px}
.mk .mk-plans th{color:var(--muted,#9aa5c8);font-weight:600;text-align:left;padding:3px 4px}
.mk .mk-plans td{padding:5px 4px;border-top:1px solid var(--line,#33406e);white-space:nowrap}
.mk .mk-plans td.pn{white-space:normal;font-weight:600}
.mk .mk-plans tr.on td{background:rgba(76,201,240,.1)}
.mk .mk-plans small{margin-left:3px;font-weight:700}
.mk .mk-plans small.up{color:#7bd389}.mk .mk-plans small.dn{color:#ff8ca6}
.mk .mk-plans .pa .lnk{margin-right:6px}
.mk .mk-barback{display:block;margin:0 0 4px auto;font-size:11.5px;color:var(--muted,#9aa5c8);opacity:.8}
.mk .mk-only{display:flex;align-items:center;gap:5px;flex-wrap:wrap;margin:6px 0}
.mk .mk-only>span{font-size:12.5px;color:var(--muted,#9aa5c8);margin-right:2px}
.mk .mk-only button{border:1px solid var(--line,#33406e);background:var(--bg,#12172b);color:var(--text,#e8ecf8);border-radius:9px;padding:5px 9px;min-height:36px;font-size:12.5px;font-weight:600}
.mk .mk-only button.on{background:var(--accent,#2f81f7);border-color:var(--accent,#2f81f7);color:#fff}
.mk .gw-t3>span{font-size:12.5px;color:var(--muted,#9aa5c8);margin-right:2px}
.mk .gw-t3 button{display:flex;align-items:center;gap:5px;border:1px solid var(--line,#33406e);background:var(--bg,#12172b);color:var(--muted,#9aa5c8);border-radius:9px;padding:5px 8px;min-height:36px;font-size:12.5px}
.mk .gw-t3 button .bx{width:16px;height:16px;border-radius:4px;border:2px solid var(--line,#33406e);display:flex;align-items:center;justify-content:center;font-size:11px;font-weight:900}
.mk .gw-t3 button.on{color:var(--text,#e8ecf8);border-color:rgba(76,201,240,.6);background:rgba(76,201,240,.1)}
.mk .gw-t3 button.on .bx{background:var(--accent,#4cc9f0);border-color:var(--accent,#4cc9f0);color:#08121f}
.mk .gw-ord{margin:0 0 8px;padding:6px 10px 8px;border-radius:10px;background:rgba(123,211,137,.07);border:1px solid rgba(123,211,137,.25)}
.mk .gw-oh{font-weight:700;font-size:13px;margin:0 0 4px}
.mk .gw-os{display:flex;align-items:center;gap:8px;padding:3px 0;font-size:14px}
.mk .gw-os .n{flex:none;width:22px;height:22px;border-radius:50%;background:#7bd389;color:#08121f;font-weight:800;display:flex;align-items:center;justify-content:center;font-size:13px}
.mk .gw-os .v{margin-left:auto;color:#7bd389;font-weight:700;font-size:13px}
.mk .gw-prio button{flex:1;display:flex;flex-direction:column;align-items:center;gap:2px;border:1px solid rgba(255,255,255,.12);border-radius:10px;padding:7px 4px;background:var(--panel2,#252e52);color:var(--text,#e8ecf8);font-size:12.5px;min-width:0}
.mk .gw-prio button small{color:var(--muted,#9aa5c8);font-size:10.5px;text-align:center}
.mk .gw-prio button.on{border-color:var(--accent,#4cc9f0);background:rgba(76,201,240,.15)}
.mk .gw-pick button{display:flex;align-items:center;gap:6px;border:1px solid rgba(255,255,255,.12);border-left:4px solid var(--cc);border-radius:9px;padding:6px 9px;background:var(--panel2,#252e52);color:var(--text,#e8ecf8);font-weight:700;font-size:13px;opacity:.6}
.mk .gw-pick button.on{opacity:1}
.mk .gw-pick .bx{width:16px;height:16px;border-radius:4px;border:2px solid rgba(255,255,255,.4);display:inline-flex;align-items:center;justify-content:center;font-size:11px;line-height:1}
.mk .gw-pick button.on .bx{background:var(--accent,#4cc9f0);border-color:var(--accent,#4cc9f0);color:#08121f}
.mk .gw-sum{font-size:14.5px;line-height:1.45;margin:0 0 8px;padding:8px 10px;border-radius:10px;background:rgba(123,211,137,.12)}
.mk .gw-plus{color:#7bd389}
.mk .gw-card{margin:6px 0;padding:8px 10px;border-radius:10px;border:1px solid rgba(255,255,255,.08);border-left:5px solid var(--cc);background:rgba(255,255,255,.03)}
.mk .gw-card.skip{opacity:.72}
.mk .gw-h{display:flex;align-items:center;gap:7px;flex-wrap:wrap}
.mk .gw-h .dot{width:10px;height:10px;border-radius:50%;background:var(--cc);flex:none}
.mk .gw-v{margin-left:auto;font-weight:800;font-size:12.5px;padding:3px 9px;border-radius:9px;white-space:nowrap}
.mk .gw-card.take .gw-v{background:#1f8a4c;color:#eafff0}
.mk .gw-card.skip .gw-v{background:rgba(255,255,255,.13);color:var(--text,#e8ecf8)}
.mk .gw-d{margin-top:4px;font-size:13px}
.mk .gw-x{margin-top:3px;font-size:12.5px;color:var(--muted,#9aa5c8)}
.mk .gw-w{margin-top:3px;font-size:12px;color:#ffb703}
.mk .gw-warn{margin:8px 0;font-size:12.5px;color:#ffd58a;background:rgba(255,183,3,.08);border-radius:8px;padding:6px 8px}
.mk button.lnk{background:none;border:0;padding:0;color:#4cc9f0;text-decoration:underline;font:inherit;cursor:pointer}
.mk ol.mk-list li .ck{flex:none;width:24px;height:24px;border-radius:6px;border:2px solid rgba(255,255,255,.35);background:transparent;color:#0b0f1f;font-weight:900;font-size:14px;line-height:1;padding:0;cursor:pointer;display:flex;align-items:center;justify-content:center}
.mk ol.mk-list li.done .ck{background:#16a34a;border-color:#16a34a;color:#fff}
.mk ol.mk-list li.done{background:rgba(22,163,74,.18);box-shadow:inset 4px 0 0 #16a34a}
.mk ol.mk-list li.done .tx{opacity:.8}
.mk ol.mk-list li .bt{flex:none;background:#16a34a;color:#fff;font-weight:900;font-size:11px;border-radius:8px;padding:3px 7px;white-space:nowrap}
.mk .mk-prog{display:flex;align-items:center;gap:8px;font-size:12.5px;margin:2px 0 4px;color:var(--muted,#9aa5c8)}
.mk .mk-prog .bar{flex:none;width:90px;height:7px;border-radius:4px;background:rgba(255,255,255,.12);overflow:hidden}
.mk .mk-prog .bar i{display:block;height:100%;background:#16a34a}
.mk .mk-prog.all{color:#16a34a;font-weight:700}
.mk .gw-prog{display:flex;align-items:center;gap:10px;margin:4px 0 6px}
.mk .gw-lines{display:flex;flex-direction:column;gap:2px;font-size:13px;line-height:1.3;color:var(--muted,#9aa5c8)}
.mk .gw-lines b{color:var(--text,inherit)}
.mk .gw-pbar{height:6px;background:rgba(127,140,170,.22);overflow:hidden;margin:0 0 4px}
.mk .gw-pbar i{display:block;height:100%;background:#16a34a}
.mk ol.mk-list li.none{color:var(--muted,#9aa5c8);font-size:12.5px}
.mk ol.mk-list li.tot{font-weight:700;border-bottom:0}
.mk ol.mk-list li.tot .co{color:var(--gold,#ffd166)}
.mk .mk-bd{font-size:12.5px;color:var(--muted,#9aa5c8);margin:4px 0;overflow-wrap:anywhere}
.mk .mk-bd b{color:var(--text,#e8ecf8)}
.mk .mk-cnt{display:flex;gap:5px;flex-wrap:wrap;margin:4px 0}
.mk .mk-cnt span{background:var(--bg,#12172b);border-radius:8px;padding:3px 7px;font-size:12px;display:inline-flex;align-items:center;gap:3px}
.mk .mk-cities{margin:6px 0}
.mk .mk-chips{display:flex;flex-direction:column;gap:5px;margin:4px 0 2px}
.mk .mk-chip{display:flex;align-items:center;gap:7px;border:1px solid var(--line,#33406e);border-left:4px solid var(--cc,#4cc9f0);background:var(--panel2,#252e52);border-radius:10px;padding:3px 4px 3px 8px;min-height:44px}
.mk .mk-chip .dot{width:12px;height:12px;border-radius:50%;background:var(--cc,#4cc9f0);flex:none}
.mk .mk-chip .nmx{flex:1;min-width:0;font-weight:700;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;line-height:1.15}
.mk .mk-chip .nmx small{display:block;font-weight:400;color:var(--muted,#9aa5c8);font-size:11.5px}
.mk .mk-chip .seg{display:flex;background:var(--bg,#12172b);border-radius:9px;padding:2px;flex:none}
.mk .mk-chip .seg button{border:0;background:none;color:var(--muted,#9aa5c8);font-weight:700;font-size:13px;min-height:36px;min-width:44px;border-radius:7px;touch-action:manipulation}
.mk .mk-chip .seg button.on{background:var(--cc,#4cc9f0);color:#08121f}
.mk .mk-chip .x{border:0;background:none;color:var(--muted,#9aa5c8);font-size:16px;min-width:40px;min-height:40px;flex:none;touch-action:manipulation}
.mk .mk-row{display:flex;flex-wrap:wrap}
.mk .mk-cities label{display:flex;align-items:center;gap:7px;margin:4px 0;font-size:12.5px;color:var(--muted,#9aa5c8)}
.mk .mk-cities .dot{width:12px;height:12px;border-radius:50%;flex:none}
.mk .mk-cities input{flex:1;min-width:0;background:var(--bg,#12172b);color:var(--text,#e8ecf8);border:1px solid var(--line,#33406e);border-radius:8px;padding:6px 8px;font-size:16px}
`;
    document.head.appendChild(s);
  }

  function stepsHtml() {
    const has = selCities().length > 0;
    return '<div class="mk-steps">' + [[1, '① Cities'], [2, '② What’s here'], [3, '③ Plan']].map(([s, l]) =>
      `<button data-step="${s}" class="${s === ui.step ? 'on' : ''}" ${s !== 1 && !has ? 'disabled' : ''}>${l}</button>`).join('') + '</div>';
  }
  const TAG = { best: 'Best', fewer: 'Fewer steps', cheaper: 'Cheaper', fast: 'Fastest payback (ROI)' };
  // v52 (tester E5): the figures while you build – what the Markets earn with what stands now, ★ spent, ★ still to spend
  function liveNow(p) {
    const now = nowBlds(p);
    let inc = 0, spent = 0, left = 0;
    for (const b of p.buildings || []) if (b.item === 'market' && now.get(key(b.c, b.r)) === 'market') inc += nowInc(p, b);
    for (const st of p.steps || []) { if (isDone(st)) spent += st.cost || 0; else left += st.cost || 0; }
    return { inc, spent, left };
  }
  function keyLine(p, res) {
    if (res && res.detecting) return '<span class="mk-spin"></span><b>Recognising tiles…</b> <small>on your screenshot</small>';
    if (res && res.pending) return '<span class="mk-spin"></span><b>Searching all plans…</b> <small>exact search</small>';
    if (res && res.tooBig) return '<b>Too many possibilities</b> <small>– see below</small>';
    if (!p) return '<b>No income possible</b> <small>– check the tiles and the options below</small>';
    // v49: what the Markets could earn at most (8 each) – shows how close the plan gets
    // v52 (user): with the share of the maximum and how much is built (the "Building" block is gone)
    // v53 (user): always the same lines – cost · steps / of the maximum · % / (built) now · built · spent
    const max = p.marketCount * CAP, share = p.marketCount ? `<span class="km"><b>${p.income}/${max} ★</b> · <b>${Math.round(100 * p.income / max)} %</b> of the maximum</span>` : '';
    const nDone = p.steps.filter(isDone).length;
    const hero = `<span class="kh"><b>${p.income}</b><i>★</i><em>per turn</em></span>`;
    if (!p.actions) return hero + `<span class="km">all built already</span>` + share;
    let L = nDone ? liveNow(p) : null, live = L ? `<span class="km km-live">Now <b>${L.inc}/${p.income} ★/turn</b> · <b>${nDone}/${p.steps.length}</b> built · <b>${L.spent}/${L.spent + L.left} ★</b> spent</span>` : '';
    if (M().opts.elyrion) { const SA = sanctPlan(p); if (SA.list.length) live += `<span class="km km-ely">+ <b>${SA.inc} ★/turn</b> from ${plural(SA.list.length, 'Sanctuary', 'Sanctuaries')} (${SA.cost} ★) – an animal comes every 3 turns</span>`;
      const kept = SA.list.filter(q => q.kept).length, dec = elyDec && elyDec.sig === elyFreeSig();
      if (dec) live += `<span class="km km-ely2">${kept ? `${plural(kept, 'Sanctuary keeps its', 'Sanctuaries keep their')} forests free – at least as many ★ as Lumber Huts there` : 'Checked every city: Lumber Huts bring at least as much as animals there (+1 ★ at once vs. +1 ★ every 3 turns) – the Sanctuaries get the forests left free'}</span>`; }
    return hero + `<span class="km">cost <b>${p.cost} ★</b> · <b>${p.actions}</b> ${p.actions === 1 ? 'step' : 'steps'}</span>` + share + live;
  }

  function renderPanel(el) {
    if (M().lastStep !== ui.step) { M().lastStep = ui.step; if (PP.app && PP.app.save) PP.app.save(); }
    injectCss();
    const m = M();
    if (!selCities().length) ui.step = 1;
    let h = '<div class="mk">';
    if (ui.step === 1) {
      const A = area(), nEd = Object.keys(m.edits).length;
      // v54 (user): the medium sheet shows only the steps and the one thing to do next
      const pm = preMarked(), ko = knownOwn();
      const allBtn = pm.length ? `<button class="mk-btn pri" data-a="allMarked">✓ Select all pre-marked cities (${pm.length})</button>` : '';
      const knownBtn = ko.length ? `<button class="mk-btn sm" data-a="addKnown">＋ Add my ${plural(ko.length, 'city', 'cities')}</button>` : '';
      const nextBtn = A.cities.length ? `<button class="mk-btn pri" data-step="2">Next: ② What’s here ▶</button>` : '';
      // v54 (user): the way to the next step is the step bar – it isn't repeated in the medium sheet
      const lead = allBtn ? 'all' : knownBtn ? 'known' : '';
      h += `<div data-peek="cities:${ui.borders ? 'b' : 'c'}:${A.cities.length}">${stepsHtml()}<div class="mk-lead">` +
        (lead === 'all' ? allBtn : lead === 'known' ? knownBtn : A.cities.length ? '' : '<div class="mk-tip">Tap your cities on the map</div>') + '</div></div>';
      // v32: Edit borders right at the top
      if (A.cities.length || A.enemies.length) h += `<button class="mk-btn ${ui.borders ? 'pri' : ''}" data-a="borders" style="margin:6px 0 4px">${ui.borders ? '✓ Done editing borders' : '✏️ Edit city borders'}</button>`;
      if (ui.borders && (A.cities.length || A.enemies.length)) {
        const ek = editCityK(A);
        h += '<div class="mk-ecity"><span>Editing:</span>' + A.cities.map(ci => { const k = key(ci.c, ci.r);
          return `<button data-ecity="${k}" class="${k === ek ? 'on' : ''}" style="--cc:${cityCol(ci.k)}">${esc(cityName(ci, ci.k))}</button>`; }).join('') +
          A.enemies.map(e => { const k = 'e:' + key(e.c, e.r);
            return `<button data-ecity="${k}" class="${k === ek ? 'on' : ''}" style="--cc:#ef476f">🚩 ${esc(enemyName(e))}</button>`; }).join('') + '</div>';
      }
      h += chipsHtml(A);
      if (nEd) h += `<div class="mk-row"><button class="mk-btn sm" data-a="resetBorders">↺ Reset borders (${nEd})</button></div>`;
      if (lead !== 'all' && allBtn) h += allBtn;
      if (lead !== 'known' && knownBtn) h += knownBtn;
      if (nextBtn) h += nextBtn;
    } else if (ui.step === 2) {
      // v49: while checking a tile the palette shows what that tile has (and its brushes change it)
      const chkX = ui.chk ? cellAt(ui.chk.c, ui.chk.r) : null, bOn = id => (chkX ? (chkX.stored || id === 'unit' || id === 'enemy' || id === 'ruin' ? brushOn(id, chkX) : id === (chkX.cloud ? 'cloud' : chkX.terrain) || chkX.res.indexOf(id) >= 0 || chkX.bld === id) : ui.brush === id);
      const bt = id => `<button data-brush="${id}" class="${bOn(id) ? 'on' : ''} ${PAL_ROWS[2].indexOf(id) >= 0 ? 'o' + (id === 'enemy' ? ' en' : '') : TER_B.indexOf(id) >= 0 || id === 'monument' ? 't' : RES_B.indexOf(id) >= 0 ? 'rs' : 'b'}" title="${esc(nm(id))}"><span>${PP.look === 'lagoon' && PP.art && PP.art.has(id) ? PP.art.svg(id, 40) : iconHtml(id, 22)}</span>${BRUSH_LABEL[id]}</button>`;
      // v33: brushes grouped by what belongs together (16 = two rows of 8), the Plan button as a wide row below
      h += `<div data-peek="tiles">${stepsHtml()}` +
        `<div class="mk-pal all">` + PAL_ORDER.map(bt).join('') + '</div>' +
        `${countsHtml()}</div>` +
        '<button class="mk-btn pri mk-plan" data-step="3">Show the plan ▶</button>' +
        // v37: the explanation is below the collapsed panel (Less shows only up to "Show the plan")
        chkPanelHtml();
      // v49: the detection always runs (unmarked tiles take it) – no button that froze its guesses as your own marks
      // (that dropped the detected resources, hid the ? warnings and sent guesses as checked labels to the training)
      // v52 (user): no explanation text here any more
      h += '<button class="mk-btn sm" data-a="clearTiles">Clear marks in territories</button>';
    } else {
      const res = planResult(), p = curPlan(res), vp = viewedPlan();
      if (p && !vp && res && !res.pending) syncCostPlan(p);
      if (!vp) elyCheck(res); // v52 (E6): Sanctuary vs Lumber Huts – may start the second pass
      const added = p && p.actions && planAdded(p);
      if (vp) h += `<div class="mk-view">👁 Showing the saved plan <b>${esc(vp.name)}</b> <small>· coloured frames = comparison with the current plan (see below)</small> <button class="mk-btn sm pri" data-pview="">Back to the current plan</button></div>`;
      // phone: a small button on the sheet's top edge (sheetExtra); desktop: a quiet link here
      if (S().ui && S().ui.barMin && !(PP.drawer && PP.drawer.isSheet && PP.drawer.isSheet())) h += '<button class="lnk mk-barback" data-a="barShow">show the step bar</button>';
      h += `<div data-peek="plan:${ui.alt}:${ui.only || ''}:${ui.sel ? ui.sel.c + '/' + ui.sel.r : ''}:${res && res.pending ? 'p' : 'd'}:${ui.lockMode ? 'L' : ''}">${stepsHtml()}${ui.lockMode ? lockHtml() : ''}<div class="mk-key"><div class="t">${keyLine(p, res)}</div>` +
        (p && p.actions ? `<button class="mk-btn ${added ? 'ok' : 'pri'}" data-a="${added ? 'fromPlan' : 'toPlan'}">${added ? '✓ In plan' : '➕ Cost plan'}</button>` : '') + '</div>';
      if (p && m.opts.elyrion && res && !res.pending && !res.altPending) h += elyHtml(p);
      // v49: the plan builds on tiles the detection is unsure about → say so right at the top (they have a ? on the map)
      const pu = p ? planUnsure(p).size : 0;
      if (pu) h += `<div class="mk-warn-u">The plan builds on <b>${plural(pu, 'tile', 'tiles')}</b> the detection is unsure about (<b>?</b> on the map) – <button class="lnk" data-step="2">check them in ②</button></div>`;
      // v49: "show only …" (forests to cut down, buildings to destroy, forests to grow, Border Growth) – also on the map bar
      const av = onlyAvail(p), of = onlyOn(p);
      // v52 (user): a dropdown – the buttons wrapped untidily
      // v52 (user): ONE dropdown "Show:" – every choice says "Only …" so it is clear the map then shows nothing else
      const tys = p && p.actions ? (have => PAL_ORDER.filter(k => have.has(k)))(new Set(planTypes(p).values())) : [];
      const tSel = !of && ui.types && ui.types.size === 1 ? [...ui.types][0] : null, lOK = !of && !tSel && !!ui.lumberOK && !!m.opts.elyrion;
      h += (ui.sel && p ? selLine(p, ui.sel.c, ui.sel.r) : '') + '</div>';
      // v54 (user): medium sheet – the lock box isn't on top but right below it (scroll down); the large sheet has it on top
      if (ui.lockMode) h += lockHtml().replace('class="mk-lock"', 'class="mk-lock mk-lock-low"');
      // v54 (user): "Show only" sits below the medium sheet (large size / scrolling)
      if (av.length || tys.length) h += '<label class="mk-only"><span>Show only:</span><select data-onlysel>' + `<option value="">Whole plan</option>` +
        (tys.length ? '<optgroup label="Buildings">' + tys.map(k => `<option value="type:${k}" ${tSel === k ? 'selected' : ''}>${esc(nmPl(k))}</option>`).join('') + '</optgroup>' : '') +
        (av.length ? '<optgroup label="Steps">' + av.map(f => `<option value="${f}" ${of === f ? 'selected' : ''}>${ONLY[f].on}</option>`).join('') + '</optgroup>' : '') +
        (m.opts.elyrion ? `<optgroup label="Elyrion"><option value="lumberOK" ${lOK ? 'selected' : ''}>Lumber Hut spots (no Sanctuary loses)</option></optgroup>` : '') + '</select></label>';
      // v52 (user): the options can be folded away (tap the heading) – v53: closed by default
      const fold = (id, title, sub) => { const on = !!(S().ui && S().ui.folds && S().ui.folds[id] === true); /* v53 (user): closed unless opened by hand */ return { on, h: `<button class="mk-foldh ${on ? 'on' : ''}" data-fold="${id}" aria-expanded="${on}"><span>${title}${sub ? `<small>${sub}</small>` : ''}</span><i>${on ? '▴' : '▾'}</i></button>` }; };
      // v52 (D5): every switch is "off" by default – a switch that is on is shown checked; "Forbid new …" is the inverse of opts.produce
      const isOn = k => (k === 'produce' ? !m.opts.produce : !!m.opts[k]), wsOn = WS_KEYS.filter(k => m.opts[k]).map(k => nm(k));
      const onL = [].concat(OPT_KEYS.filter(k => isOn(k) && !(m.opts.elyrion && (k === 'clear' || k === 'burn'))).map(k => OPT_LABEL[k][1].replace(/ (Forest|buildings)$/, '').replace(/^Forbid new .*/, 'no new producers')));
      const fa = fold('acts', 'Allowed actions', onL.length ? onL.join(', ') : 'none switched on');
      h += fa.h;
      const ely = !!m.opts.elyrion;
      if (fa.on) h += '<div class="mk-opts">' + OPT_KEYS.map(k => {
        const [ic, lab, sub] = OPT_LABEL[k], no = ely && (k === 'clear' || k === 'burn');
        return `<button class="mk-opt ${isOn(k) && !no ? 'on' : ''} ${k === 'produce' ? 'wide' : ''}" data-opt="${k}" aria-pressed="${isOn(k) && !no}" ${no ? 'disabled title="Elyrion can\'t do this"' : ''}><span class="bx">${isOn(k) && !no ? '✓' : ''}</span><span>${lab}${no ? '<small>not for Elyrion</small>' : sub ? `<small>${sub}</small>` : ''}</span></button>`;
      }).join('') + '</div>';
      const fw = fold('ws', 'Workshops you can build', wsOn.length === WS_KEYS.length ? 'all' : wsOn.length ? wsOn.join(', ') : 'none');
      h += fw.h;
      if (fw.on) h += '<div class="mk-opts">' + WS_KEYS.map(k => {
        const it = ITEM(k) || {}, tech = it.tech && PP.TECH && PP.TECH[it.tech] ? PP.TECH[it.tech].name : TECH_OF_WS[k];
        return `<button class="mk-opt ${m.opts[k] ? 'on' : ''}" data-opt="${k}" title="Uncheck if you don't have ${esc(tech)} – existing ${esc(nm(k))}s still count"><span class="bx">${m.opts[k] ? '✓' : ''}</span><span>${iconHtml(k, 16)} ${esc(nm(k))}<small>${esc(tech)}</small></span></button>`;
      }).join('') + '</div>';
      if (fw.on && !WS_KEYS.some(k => m.opts[k])) h += '<p class="mk-note" style="margin-top:2px">No new workshops</p>';
      // v53 (user): ROI map, Fade what's built, Lock tiles, saved plans, Border Growth and the tech check sit in one
      // "Advanced settings" fold below the options – closed by default (opens by itself while a saved plan is shown)
      // v53 (user): "I play Elyrion" sits in Advanced settings too
      let adv = '<div class="mk-opts">' + `<button class="mk-opt wide ${ely ? 'on' : ''}" data-opt="elyrion" aria-pressed="${ely}"><span class="bx">${ely ? '✓' : ''}</span><span>I play Elyrion<small>Sanctuaries · no Clear / Burn Forest</small></span></button></div>`;
      if (p && p.actions) adv += visHtml(p, of);
      if (p && !vp && !(res && (res.pending || res.altPending))) { const tw = savedTwin(curPlanRaw(res));
        adv += tw ? `<div class="mk-note" style="margin:6px 0 0">📌 This plan is saved as <b>${esc(tw.name)}</b></div>` : `<button class="mk-btn sm" data-a="savePlan" style="margin:6px 0 0">Save this plan to compare</button>`; }
      adv += plansHtml(vp ? (curPlanRaw(res)) : p);
      if (p) adv += growthHtml(res);
      if (p) adv += techHtml(res);
      if (adv) {
        const aOn = !!vp || !!(S().ui && S().ui.folds && S().ui.folds.adv === true);
        h += `<button class="mk-foldh ${aOn ? 'on' : ''}" data-fold="adv" aria-expanded="${aOn}"><span>Advanced settings<small>${ely ? 'Elyrion on · ' : 'Elyrion · '}ROI map · lock tiles · saved plans · Border Growth · tech lines</small></span><i>${aOn ? '▴' : '▾'}</i></button>`;
        if (aOn) h += '<div class="mk-adv">' + adv + '</div>';
      }
      const au = autoStats();
      if (au.unsure && !(p && planUnsure(p).size)) h += `<p class="mk-note" style="color:#ffb703">⚠ ${plural(au.unsure, 'tile', 'tiles')} with ? – check in ②</p>`;
      if (p) h += planHtml(p, res);
      else if (res && res.tooBig) h += `<p class="mk-note" style="color:var(--warn,#ffaa00)">⚠ Too many possibilities – mark the tiles in ② or plan fewer cities</p>`;
      else if (res && !res.pending) h += '<p class="mk-note">No Market can earn anything here</p>';
      if (res && !res.pending && !res.altPending) h += proofHtml(res);
      if (res && res.large && res.altPending) h += '<p class="mk-note"><span class="mk-spin"></span>Still improving…</p>';
    }
    if (PP.app && PP.app.tips) h += '<button class="lnk mk-tips" data-a="tips">💡 Tips for the market planner</button>'; // v52 (E7)
    h += '</div>';
    el.innerHTML = h;
    el.firstChild.addEventListener('click', onClick);
    el.firstChild.addEventListener('change', onChange);
  }
  // v29: what the screenshot detection did for the planned tiles
  function autoStats() {
    let auto = 0, unsure = 0;
    for (const x of areaCells()) { if (x.terrain === 'city' || x.stored) continue; if (x.auto) auto++; if (x.unsure) unsure++; }
    return { auto, unsure };
  }
  // planned Border Growth in more than one step (different order numbers) → show the numbers
  const planNo = () => new Set(M().cities.filter(sc => sc.grow > 0).map(sc => sc.grow)).size;
  // v53 (user): enemy cities are listed too (3×3 / 5×5, ✕) – so their borders can be edited like ours
  // v53 (user): named like our cities – Enemy A, B … (in the order they were marked), or the name from the plate
  const enemyName = e => {
    const ce = e && cityEntry(e.c, e.r); if (ce && ce.name) return ce.name;
    const i = liveEnemies().findIndex(x => e && x.c === e.c && x.r === e.r);
    return 'Enemy ' + (i < 0 ? '' : i < 26 ? String.fromCharCode(65 + i) : i + 1);
  };
  function enemyChipsHtml(A) {
    return A.enemies.map(e => {
      const ck = key(e.c, e.r), n = [...A.enemy.values()].filter(v => v === ck).length - 1, at = e.c + ',' + e.r;
      return `<div class="mk-chip en" style="--cc:#ef476f"><span class="dot"></span><span class="nmx">🚩 ${esc(enemyName(e))}<small>${n} tiles</small></span>` +
        `<span class="seg"><button data-erad="${at},1" class="${e.rad !== 2 ? 'on' : ''}">3×3</button><button data-erad="${at},2" class="${e.rad === 2 ? 'on' : ''}">5×5</button></span>` +
        `<button class="x" data-unen="${at}" title="Not an enemy city" aria-label="Remove ${esc(enemyName(e))}">✕</button></div>`;
    }).join('');
  }
  function chipsHtml(A) {
    if (!A.cities.length && !A.enemies.length) return '';
    return '<div class="mk-chips">' + A.cities.map((ci, k) => {
      // v49: a city with planned Border Growth is still 3×3 today – count only today's tiles, mark the plan separately
      const nRing = ci.seq ? [...A.ring].filter(q => A.owner.get(q) === k).length : 0;
      const n = [...A.owner.values()].filter(o => o === k).length - 1 - nRing, at = ci.c + ',' + ci.r;
      const gi = ci.rad === 1 ? growVerdict(at) : null;
      const gtxt = gi ? (gi.take ? ` · <b style="color:#7bd389">🌱 Grow: +${gi.gain} ★</b>` : ' · 👥 Pop. Growth') : '';
      // v47 planned Border Growth (from the check): its place in the order
      const sc = selAt(ci.c, ci.r), GG = sc && sc.grow > 0 ? growGroups(M().cities.filter(x => x.grow > 0).sort((a, b) => a.grow - b.grow).map(x => key(x.c, x.r))) : null, gk = GG ? GG.of.get(key(ci.c, ci.r)) : null;
      const gord = sc && sc.grow > 0 ? ` · <b style="color:#7bd389">🌱 grows${gk ? ' ' + (GG.groups.length > 1 ? String.fromCharCode(65 + gk.grp) : '') + gk.n + '.' : ''} (planned)</b>` : '';
      return `<div class="mk-chip" style="--cc:${cityCol(k)}"><span class="dot"></span><span class="nmx">${esc(cityName(ci, k))}<small>${n} tiles${gtxt}${gord}</small></span>` +
        `<span class="seg"><button data-rad="${at},1" class="${ci.rad === 1 || ci.seq ? 'on' : ''}">3×3</button><button data-rad="${at},2" class="${ci.rad === 2 && !ci.seq ? 'on' : ''}">5×5</button></span>` +
        `<button class="x" data-unsel="${at}" title="Remove" aria-label="Remove ${esc(cityName(ci, k))}">✕</button></div>`;
    }).join('') + enemyChipsHtml(A) + '</div>';
  }
  function citiesHtml() {
    const T = area();
    return '<div class="mk-cities">' + T.cities.map((ci, k) => {
      const n = [...T.owner.values()].filter(o => o === k).length - 1;
      return `<label><span class="dot" style="background:${cityCol(k)}"></span><input data-city="${ci.c},${ci.r}" value="${esc(ci.name || '')}" placeholder="${esc(cityName(ci, k))} – name" enterkeyhint="done"><span>${ci.c}/${ci.r} · ${n} tiles</span></label>`;
    }).join('') + '</div>';
  }
  function onChange(ev) {
    const os = ev.target.closest('select[data-onlysel]');
    if (os) { const v = os.value || ''; ui.sel = null;
      ui.lumberOK = v === 'lumberOK';
      if (v.indexOf('type:') === 0) { ui.only = null; ui.types = new Set([v.slice(5)]); } else { ui.only = v && v !== 'lumberOK' ? v : null; ui.types = null; }
      PP.board.redraw(); PP.app.refresh(); requestAnimationFrame(fitPlan); return; }
    const cs = ev.target.closest('select[data-cmpsel]');
    if (cs) { ui.cmpWith = cs.value; PP.board.redraw(); PP.app.refresh(); return; }
    const inp = ev.target.closest('input[data-city]'); if (!inp) return;
    const [c, r] = inp.dataset.city.split(',').map(Number);
    const ci = upsertCity(c, r, 'user');
    ci.name = inp.value.trim();
    PP.app.commit();
  }
  function countsHtml() {
    let un = 0;
    for (const x of areaCells()) if (!x.stored) un++;
    // v53 (user): the per-type icon counts are gone – only the unmarked hint stays
    return un ? `<div class="mk-cnt"><span title="Not marked – counted as Empty">❔ ${un} unmarked</span></div>` : '';
  }
  // v32: the plan numbers its cities in board order, the map (colours, "City A/B/…") in the order they were selected →
  // translate by the city's position, so a building always has the colour and name of its own city
  function pk(p, k) {
    if (!p._ak) { const A = area(); p._ak = p.groups.map((g, i) => { if (g.city.implicit) return i; const j = A.cities.findIndex(ci => ci.c === g.city.c && ci.r === g.city.r); return j >= 0 ? j : i; }); }
    return p._ak[k] != null ? p._ak[k] : k;
  }
  const pCol = (p, k) => cityCol(pk(p, k));
  const groupName = (p, k) => { const g = p.groups[k]; return g ? cityName(g.city, pk(p, k)) : 'City'; };
  function selLine(p, c, r) {
    const x = cellAt(c, r), T = terr(), own = T.ownerOf(c, r);
    let h = `<div class="mk-bd" style="margin:6px 2px 0">${iconHtml(x.terrain === 'city' ? 'city' : x.terrain, 15)} ${esc(x.terrain === 'city' ? cityName(T.cities[own] || {}, own) : nm(x.terrain))}${x.res.map(q => ' + ' + esc(nm(q))).join('')}${x.bld ? ' + ' + esc(nm(x.other || x.bld)) : ''}`;
    if (x.terrain !== 'city') h += own >= 0 ? ` <small>· territory of <b class="cn" style="color:${cityCol(own)};--cc:${cityCol(own)}">${esc(cityName(T.cities[own], own))}</b></small>` : ' <small>· outside the territories</small>';
    h += ': ';
    const tp = p.tiles.find(t => t.c === c && t.r === r);
    const b = p.buildings.find(v => v.c === c && v.r === r);
    if (b && b.item === 'market') h += '<small style="color:#ffd166">✨ highlighted: this Market, its workshops and their producers</small> · ';
    if (x.terrain === 'city' && own >= 0) h += '<small style="color:#ffd166">✨ highlighted: everything this city builds and uses</small> · ';
    if (tp) {
      const all = tp.steps.every(isDone);
      h += (all ? `<b style="color:${BUILT_COL}">✓ BUILT</b> · ` : '') + tp.steps.map(s => `${isDone(s) ? '✅' : ''}<b>${s.no}</b> ${esc(stepName(s))}`).join(' → ') + (b ? ' · ' + bldText(b, p) : '');
    }
    else if (b) h += bldText(b, p);
    else {
      const ws = p.workshops.find(w => w.producers.some(q => q.c === c && q.r === r));
      h += ws ? 'counts for a ' + nm(ws.item) : 'not used by this plan';
    }
    // v53: lock this tile (and then more) – the next plan keeps it as it is planned now
    if (x.terrain !== 'city' && own >= 0) h += lockNow()[key(c, r)] ? ' · <b>🔒 locked</b> <button class="lnk" data-a="lockMode">change</button>' : ` <button class="mk-btn sm" data-lk="${c},${r}">🔒 Lock</button>`;
    return h + '</div>';
  }
  function bldText(b, p) {
    if (b.item === 'market') {
      const f = b.feeders.map(w => `${nm(w.item)} Lv${w.level}${w.city !== b.city && p.groups.length > 1 ? ' of ' + esc(groupName(p, w.city)) : ''}`).join(' + ');
      return `<b>Market</b> ${b.isNew ? '' : '(built) '}= <b>${b.income}/${CAP} ★/turn</b>${f ? ` <small>(${f}${b.capped ? ' = ' + b.raw + ', max. ' + CAP : ''})</small>` : ''}`;
    }
    const pn = { farm: ['Farm', 'Farms'], mine: ['Mine', 'Mines'], lumber: ['Lumber Hut', 'Lumber Huts'] }[PROD[b.item]];
    const nNew = b.producers.filter(q => q.isNew).length;
    const nl = nowLvl(p, b);
    let h = `<b>${nm(b.item)}</b> ${b.isNew ? '' : '(built) '}<small>Lv${b.level}: ${plural(b.level, pn[0], pn[1])}${nNew ? ', ' + nNew + ' new' : ''}${nl < b.level ? ` · now Lv${nl} of ${b.level}` : ''}</small>`;
    const other = b.feeds.map(i => p.markets[i]).filter(mm => mm.city !== b.city);
    if (other.length) h += ` <small>· ${b.feeds.length > other.length ? 'also ' : ''}feeds ${other.map(mm => esc(groupName(p, mm.city)) + '’s Market').join(', ')}</small>`;
    return h;
  }
  const doneKey = s => s.c + ',' + s.r + ':' + s.item;
  const isDone = s => !!M().done[doneKey(s)];
  // v52: ★/turn of a planned Market with only what is there now (buildings before the plan + steps marked built)
  // the building on a plan tile before its steps – v55: plans made with locks before the fix had the planned building
  // there (so locked tiles counted as built); a step that builds what is "already there" means it wasn't there
  const fromOf = t => (t.from && !(t.steps || []).some(s => s.item === t.from) ? t.from : null);
  function nowBlds(p) {
    const sig = p.steps.map(s => (isDone(s) ? 1 : 0)).join('');
    if (p._now && p._now.sig === sig && p._now.map instanceof Map) return p._now.map; // a saved plan (JSON) has no Map here
    const map = new Map();
    (p.final || []).forEach(f => map.set(key(f.c, f.r), f.bld));
    (p.tiles || []).forEach(t => { if (!t.steps.every(isDone)) { const f = fromOf(t); if (f) map.set(key(t.c, t.r), f); else map.delete(key(t.c, t.r)); } });
    p._now = { sig, map };
    return map;
  }
  function nowInc(p, b) {
    const now = nowBlds(p), at = (c, r) => now.get(key(c, r)) || null;
    let raw = 0;
    for (let dc = -1; dc <= 1; dc++) for (let dr = -1; dr <= 1; dr++) {
      if (!dc && !dr) continue;
      const wc = b.c + dc, wr = b.r + dr, W = at(wc, wr); if (!PROD[W]) continue;
      for (let ec = -1; ec <= 1; ec++) for (let er = -1; er <= 1; er++) if ((ec || er) && at(wc + ec, wr + er) === PROD[W]) raw++;
    }
    return Math.min(CAP, raw);
  }
  // v54 (tester): level a Windmill / Forge / Sawmill has with what is built now (its producers next to it, like nowInc)
  function nowLvl(p, b) {
    const now = nowBlds(p), want = PROD[b.item]; let n = 0;
    for (let dc = -1; dc <= 1; dc++) for (let dr = -1; dr <= 1; dr++) if ((dc || dr) && now.get(key(b.c + dc, b.r + dr)) === want) n++;
    return n;
  }
  // v52 (tester E4): Market groups that are finished – the Market stands and earns all the plan wants from it with what
  // is built now; only groups the plan builds something in (an untouched old group is no news) → [{ b, keys }]
  function doneGroups(p) {
    const now = nowBlds(p), at = (c, r) => now.get(key(c, r)) || null, stepT = new Set((p.tiles || []).map(t => key(t.c, t.r))), out = [];
    for (const b of p.buildings || []) {
      if (b.item !== 'market' || !(b.income > 0) || at(b.c, b.r) !== 'market' || nowInc(p, b) < b.income) continue;
      const keys = new Set([key(b.c, b.r)]);
      for (let dc = -1; dc <= 1; dc++) for (let dr = -1; dr <= 1; dr++) {
        if (!dc && !dr) continue;
        const wc = b.c + dc, wr = b.r + dr, W = at(wc, wr); if (!PROD[W]) continue;
        keys.add(key(wc, wr));
        for (let ec = -1; ec <= 1; ec++) for (let er = -1; er <= 1; er++) if ((ec || er) && at(wc + ec, wr + er) === PROD[W]) keys.add(key(wc + ec, wr + er));
      }
      if ([...keys].some(k => stepT.has(k))) out.push({ b, keys });
    }
    return out;
  }
  const GRP_DONE = '#facc15';
  let doneSeq = Date.now(); // marks store when they were set → "undo" takes back the latest
  // what the ✓ Built bar on the map acts on: the tapped tile (all its steps), else the next step that is not built yet
  function actTarget(p) {
    if (!p || !p.steps.length) return null;
    if (ui.sel) { // a tapped tile: only that tile – never silently something else
      const tp = p.tiles.find(t => t.c === ui.sel.c && t.r === ui.sel.r);
      return tp ? { steps: tp.steps, c: tp.c, r: tp.r, tile: true } : { steps: [], c: ui.sel.c, r: ui.sel.r, tile: true, none: true };
    }
    const of = onlyOn(p);
    if (of === 'grow') return null;
    const nx = (of ? onlySteps(p, of) : p.steps).find(s => !isDone(s));
    return nx ? { steps: [nx], c: nx.c, r: nx.r, tile: false } : null;
  }
  const actOnSel = () => { const p = curPlan(planResult()); return !!(p && ui.sel && p.tiles.some(t => t.c === ui.sel.c && t.r === ui.sel.r)); };
  // v49: a check running in the background (Border Growth, techs) – also visible on the map with the panel collapsed
  function bgProg() {
    const g = growthNow(), t = techNow(), pc = x => Math.min(100, Math.round(100 * x.done / Math.max(1, x.total)));
    if (g && g.state === 'running') return { pct: pc(g), tx: `🌱 Border Growth · ${pc(g)} %${(e => e ? ' · ' + e : '')(etaTxt(g))}` };
    if (g && g.ordering) return { pct: null, tx: '🌱 Border Growth · working out the order…' };
    if (t && t.state === 'running') return { pct: pc(t), tx: `🔬 Techs · plan ${Math.min(t.done + 1, t.total)} of ≈${t.total}` };
    return null;
  }
  // v49: steps ① / ② with the panel collapsed – the "Next" button is on the map too (no need to open the panel)
  // v49: checking the tiles with ? one by one (the ones the last plan builds on first, then the least sure)
  function unsureList(all) {
    const pl = cache && cache.best ? planUnsure(cache.best) : new Set(), seen = new Set(), out = [];
    for (const x of areaCells().concat(ringCells())) {
      const k = key(x.c, x.r); if (seen.has(k)) continue; seen.add(k);
      if (x.terrain === 'city' || x.stored || !x.unsure || (ui.chkSkip && ui.chkSkip.has(k)) || (!all && ui.chkOnly && !ui.chkOnly.has(k))) continue;
      out.push(Object.assign(x, { inPlan: pl.has(k) }));
    }
    return out.sort((a, b) => (b.inPlan - a.inPlan) || (a.conf || 0) - (b.conf || 0));
  }
  function chkGo() {
    const l = unsureList();
    if (!l.length) { ui.chk = null; ui.chkOnly = null; ui.sel = null; if (PP.drawer && PP.drawer.open) PP.drawer.open(); toast(ui.chkSkip && ui.chkSkip.size ? 'No more tiles with ? (skipped ones stay)' : '✓ All tiles with ? checked'); PP.app.refresh(); return; }
    const x = l[0]; ui.chk = { c: x.c, r: x.r, n: l.length, edit: false }; ui.sel = null; ui.hl = null;
    if (PP.drawer && PP.drawer.isOverlay() && PP.drawer.isOpen() && !PP.drawer.isPeek()) PP.drawer.close();
    PP.app.refresh();
    // v49: the tile and its neighbours in the free part of the map (above the bar / the panel)
    requestAnimationFrame(() => fitTiles([[x.c - 1, x.r - 1], [x.c + 1, x.r + 1]], chkTile()));
  }
  // confirm / correct tiles (bulk = confirmed in a group without looking at each: not sent as training data)
  function chkStore(x, terrain, bulk) {
    const same = terrain === x.terrain;
    storeTile(x.c, x.r, { terrain, res: same ? x.res || [] : [], bld: same ? x.bld || null : null, bulk: !!bulk });
  }
  const CHK_T = ['field', 'forest', 'mountain', 'water'];
  const cellText = x => [x.cloud ? nm('cloud') : x.monument ? nm('monument') : nm(x.terrain)].concat((x.res || []).filter(q => !(q === 'crop' && x.bld === 'farm')).map(nm), x.bld ? [nm(x.bld)] : []).map(esc).join(' + ');
  // v50: what else the tile could be, most likely first (the model's terrain probabilities × the resource / building
  // models for that terrain) – instead of always the same four terrains. → [{ t, res, bld, p }] without what is shown now
  function chkCands(x) {
    const a = autoTerrain(x.c, x.r);
    if (!a || !a.probs || !a.cnn) return null;
    const pr = a.probs, out = [];
    const add = (t, res, bld, p) => { if (p >= 0.02) out.push({ t, res, bld, p }); };
    for (const t of ['field', 'forest', 'mountain', 'water', 'cloud']) {
      const pt = (pr[t] || 0) + (t === 'water' ? pr.outside || 0 : 0); if (pt < 0.02) continue;
      const sub = t !== 'field' && t !== 'forest' && t !== 'mountain' ? null : cnnSub(a.cnn, t);
      if (t === 'field' && sub && sub.res) {
        const pf = (sub.bld && sub.bld.farm) || 0, rp = sub.res;
        add(t, ['crop'], 'farm', pt * pf); add(t, ['crop'], null, pt * (1 - pf) * (rp.crop || 0));
        add(t, ['fruit'], null, pt * (1 - pf) * (rp.fruit || 0)); add(t, [], null, pt * (1 - pf) * (rp.none || 0));
      } else if (t === 'forest' && sub && sub.bld) { const pl = sub.bld.lumber || 0; add(t, [], 'lumber', pt * pl); add(t, [], null, pt * (1 - pl)); }
      else if (t === 'mountain' && sub && sub.res) { add(t, ['ore'], null, pt * (sub.res.metal || 0)); add(t, [], null, pt * (sub.res.none || 0)); }
      else add(t, [], null, pt);
    }
    const now = (x.cloud ? 'cloud' : x.terrain) + '|' + (x.res || []).join() + '|' + (x.bld || '');
    const top = out.filter(q => q.t + '|' + q.res.join() + '|' + (q.bld || '') !== now).sort((u, v) => v.p - u.p).slice(0, 3);
    // v52 (tester): "Empty" is needed often and rarely among the top 3 – always offer it (unless it is Empty already)
    if (now !== 'field||' && !top.some(q => q.t === 'field' && !q.res.length && !q.bld)) top.push({ t: 'field', res: [], bld: null, p: out.filter(q => q.t === 'field' && !q.res.length && !q.bld).reduce((a, q) => a + q.p, 0) });
    return top;
  }
  const candText = q => [nm(q.t)].concat(q.res.filter(r => !(r === 'crop' && q.bld === 'farm')).map(nm), q.bld ? [nm(q.bld)] : []).join(' + ');
  // v52 (user): checking one by one – the guess is written under the tile on the map; the bar only asks ✓ (right) or
  // ✗ (wrong → the panel opens with all brushes, you set it, then "Next tile"); a small ✕ in the corner stops checking
  function chkActHtml() {
    const x = cellAt(ui.chk.c, ui.chk.r), sub = `<small>${x.ruin ? '🏛️ <b>Ruin</b> – what is under it? · ' : ''}${ui.chk.n} to check${x.inPlan ? ' · used by the plan' : ''}</small>`;
    const close = '<button class="chkx" data-ma="chkend" title="Stop checking" aria-label="Stop checking">✕</button>';
    // v52 (user): set → only the Next button on the map (no card around it)
    if (x.stored) return `<div class="chkonly"><button class="ma-ok chknext" data-ma="chkdone" title="Next tile">Next tile ›</button>${close}</div>`;
    if (ui.chk.edit) return `<div class="chkbar">${close}<span class="ma-tx"><b>What is it?</b><br><small>Tap a brush in the panel · ${ui.chk.n} to check</small></span><button class="ma-alt" data-ma="chkskip" title="Leave this tile for later">Skip</button></div>`;
    return `<div class="chkbar">${close}<button class="ma-ok" data-ma="chkok" title="Yes, that's right" aria-label="Yes, that's right">✓</button><span class="ma-tx"><b>${cellText(x)}?</b><br>${sub}</span><button class="ma-no" data-ma="chkedit" title="No – pick what it is" aria-label="No – pick what it is">✗</button></div>`;
  }
  // v53 (user): the "similar tiles – … too?" offer after marking a tile is gone – you only confirm ✓ / ✗ the tile itself
  // v49: the ? tiles in the panel – check one by one, or per kind: show them, confirm them all
  // v54: a group of ? tiles = the same guess (terrain + resources + building) – "Empty + Fruit" is not "Empty"
  const chkGroup = x => [x.terrain, (x.res || []).join('.'), x.bld || ''].join('~');
  function chkPanelHtml() {
    const l = unsureList(true); if (!l.length) return '';
    const by = {}; l.forEach(x => { const t = chkGroup(x); (by[t] || (by[t] = [])).push(x); });
    let h = `<div class="mk-chk"><div class="mk-chkh"><b>${plural(l.length, 'tile', 'tiles')} with ?</b>${l.some(x => x.inPlan) ? ` · ${l.filter(x => x.inPlan).length} used by the plan` : ''}<button class="mk-btn sm pri" data-a="chkStart">Check one by one</button></div>`;
    h += Object.keys(by).sort((a, b) => by[b].length - by[a].length).map(t => { const x0 = by[t][0];
      return `<div class="mk-chkg"><span>${iconHtml(x0.bld || (x0.res || [])[0] || x0.terrain, 18)} ${by[t].length} × ${cellText(x0)}?</span><button class="lnk" data-chkshow="${t}">Show</button><button class="lnk" data-chkall="${t}">✓ All correct</button></div>`; }).join('');
    return h + '</div>';
  }
  // v54 (user): reviewing one group of ? tiles – the wrong ones are tapped out, the rest accepted in one go
  function hlLive() { return [...ui.hl].filter(k => { const [c, r] = k.split(',').map(Number), x = cellAt(c, r); return x && x.unsure && !x.stored; }); }
  function hlActHtml() {
    const live = hlLive(), out = live.filter(k => ui.hlOut.has(k)).length, ok = live.length - out, x0 = live.length ? cellAt(...live[0].split(',').map(Number)) : null;
    const close = '<button class="chkx" data-ma="hlend" title="Close" aria-label="Close">✕</button>';
    return `<div class="chkbar">${close}<span class="ma-tx"><b>${live.length} × ${x0 ? cellText(x0) : ''}?</b><br><small>${out ? `${out} taken out – you check them next` : 'Tap the wrong ones to take them out'}</small></span>${ok ? `<button class="ma-ok acc" data-ma="hlok" title="Confirm the marked tiles">✓ Accept ${ok}</button>` : `<button class="ma-ok acc" data-ma="hlok" title="Check the taken-out tiles">Check ${out} ›</button>`}</div>`;
  }
  function stepActHtml() {
    if (ui.step === 2 && ui.chk) return chkActHtml();
    if (ui.step === 2 && ui.hl && ui.hlT) return hlActHtml();
    // v54 (user): no step bar on the map in ① / ② – the medium sheet already shows the steps
    return '';
  }
  // v49: the bar can be folded into a small button (it is in the way of the map at times) – S().ui.barMin
  function mapActHtml() {
    if (ui.step === 2 && ui.chk) return stepActHtml(); // checking tiles: always open
    // v55 (tester: "can't exit the lock tiles once it's on"): while locking, a bar on the map – in every sheet size and
    // on the desktop – says so and ends it
    if (ui.step === 3 && ui.lockMode) {
      const n = Object.keys(ui.lockDraft || {}).length;
      return `<span class="ma-tx">🔒 <b>Locking tiles</b> · ${plural(n, 'tile', 'tiles')} locked<br><small>Tap tiles to lock / unlock them</small></span><button class="ma-ok" data-ma="lockdone">✓ Done</button>`;
    }
    const h = mapActOpen(); if (!h) return '';
    if (ui.step !== 3) return h; // ① / ②: only shown with the panel folded – that one stays
    if (M().opts.elyrion && elyShow(curPlan(planResult())) === 'B') return ''; // only Sanctuaries shown: no Market steps
    if (S().ui && S().ui.barMin) return progHtml(); // hidden – step ③ in the panel has "Show the step bar on the map"; v52 (tester): the search progress stays
    return h + '<button class="ma-alt ma-fold" data-ma="barmin" title="Hide this bar (show it again in the panel)" aria-label="Hide this bar">✕</button>';
  }
  function progHtml() {
    const pr = ui.step === 3 ? bgProg() : null;
    return pr ? `<button class="ma-prog" data-ma="open" title="Open the panel"><span><span class="mk-spin"></span>${pr.tx}</span>` +
      (pr.pct != null ? `<span class="bar"><i style="width:${pr.pct}%"></i></span>` : '') + '</button>' : '';
  }
  function mapActOpen() {
    if (ui.step === 1 || ui.step === 2) return stepActHtml();
    if (ui.step !== 3) return '';
    const ph = progHtml(), h = mapActInner();
    return h || ph ? ph + h : '';
  }
  function mapActInner() {
    const res = planResult(), p = curPlan(res);
    if (!p || !p.steps.length) return '';
    // v54 (user): the Built bar only comes when you tap a tile of the plan
    if (!ui.sel) return '';
    // v49: left a button that steps through the "show only …" views (🪓 → 💥 → 🌲 → 🌱 → whole plan)
    const av = onlyAvail(p), of = onlyOn(p), only = !!of, list = of && of !== 'grow' ? onlySteps(p, of) : p.steps;
    const n = list.length, nDone = list.filter(isDone).length, O = of ? ONLY[of] : null;
    const nxt = av[of ? av.indexOf(of) + 1 : 0];
    const tip = nxt ? 'Show only: ' + ONLY[nxt].on : 'Show the whole plan again';
    const undo = av.length ? `<button class="ma-undo ${only ? 'on' : ''}" data-ma="only" title="${tip}" aria-label="${tip}" aria-pressed="${only}">${O ? O.ic : ONLY[av[0]].ic}</button>` : '';
    if (of === 'grow') {
      const gc = growCities(), G = growGroups(gc.map(g => key(g.ci.c, g.ci.r))), nmG = g => `<b class="cn" style="color:${cityCol(g.k)};--cc:${cityCol(g.k)}">${esc(cityName(g.ci, g.k))}</b>`;
      const byK = new Map(gc.map(g => [key(g.ci.c, g.ci.r), g])), loose = gc.filter(g => !G.of.has(key(g.ci.c, g.ci.r)));
      const parts = G.groups.map(gr => gr.map(k => nmG(byK.get(k))).join(' → ')).concat(loose.length ? [loose.map(nmG).join(', ') + (G.groups.length ? ' <small>(any time)</small>' : '')] : []);
      return undo + `<span class="ma-tx">🌱 <b>Border Growth</b>: ${parts.join(' · ')}<br><small>${G.groups.length ? 'arrows: the first one gets the contested tiles (orange) · the rest any order' : 'any order – no tile two of them could take'}</small></span>`;
    }
    const t = actTarget(p);
    if (!t) return undo + (only ? `<span class="ma-tx">🎉 <b>All ${plural(n, O.unit[0], O.unit[1])} done</b><br><small>Tap ${O.ic} for the next view / the whole plan</small></span>`
      : `<span class="ma-tx">🎉 <b>All ${n} steps built</b><br><small>The Markets earn ${p.income} ★/turn</small></span>`);
    // v52 (user: "✓ Built can't be clicked, e.g. on a Lumber Hut"): a tile with nothing to build showed a greyed-out ✓ Built –
    // now no button at all; a building that is already there (from the screenshot / marked) is named as such
    if (t.none) {
      const f = (p.final || []).find(q => q.c === t.c && q.r === t.r), cx = cellAt(t.c, t.r), have = (f && f.bld) || cx.bld;
      return undo + (have
        ? `<span class="ma-tx">${iconHtml(have, 18)} <b>${esc(nm(have))}</b><br><small>already there – nothing to build · tap a numbered tile for a step</small></span>`
        : `<span class="ma-tx">📍 Nothing to build here<br><small>Tap a numbered tile · tap this tile again for the next step</small></span>`);
    }
    const all = t.steps.every(isDone), s0 = t.steps[0];
    const nos = t.steps.map(s => `<span class="no" style="background:${pCol(p, s.city)}">${s.no}</span>`).join('');
    const what = t.steps.map(s => esc(stepName(s))).join(' → ');
    const inc = t.steps.reduce((v, s) => s.incAfter || v, 0);
    // v52 (tester): › steps through the tiles that still have open steps (wraps around)
    const openT = openTiles(list), nxB = openT.length > 1 || (openT.length === 1 && t.tile && !(openT[0].c === t.c && openT[0].r === t.r))
      ? '<button class="ma-alt ma-nx" data-ma="nextopen" title="Next open step" aria-label="Next open step">›</button>' : '';
    return undo + `<span class="ma-tx">${t.tile ? '' : '<small>Next:</small> '}${nos}${what}${(sub => sub ? '<br><small>' + sub + '</small>' : '')([nDone && !only ? 'now ' + liveNow(p).inc + ' ★/turn' : '', inc ? `<b style="color:#ffd166">💰 then ${inc} ★/turn</b>` : ''].filter(Boolean).join(' · '))}</span>` +
      nxB + (all ? '<button class="ma-un" data-ma="toggle">Not built</button>' : '<button class="ma-ok" data-ma="toggle">✓ Built</button>');
  }
  // tiles with open steps, in the order of the plan (one entry per tile)
  function openTiles(list) {
    const seen = new Set(), out = [];
    list.forEach(s => { const k = key(s.c, s.r); if (isDone(s) || seen.has(k)) return; seen.add(k); out.push({ c: s.c, r: s.r }); });
    return out;
  }
  function mapActClick(ev) {
    const b = ev.target.closest('button[data-ma]'); if (!b || b.disabled) return;
    const m = M(), p = curPlan(planResult());
    if (b.dataset.ma === 'nextopen' && p) {
      const of = onlyOn(p), l = openTiles(of && of !== 'grow' ? onlySteps(p, of) : p.steps); if (!l.length) return;
      const t = actTarget(p), i = t ? l.findIndex(q => q.c === t.c && q.r === t.r) : -1;
      const nx = l[(i + 1) % l.length]; ui.sel = { c: nx.c, r: nx.r };
      if (PP.board.centerOn) PP.board.centerOn(nx.c, nx.r);
      PP.app.refresh(); return;
    }
    if (b.dataset.ma === 'lockdone') { lockEnd(); PP.board.redraw(); PP.app.refresh(); return; }
    if (b.dataset.ma === 'barmin' || b.dataset.ma === 'barmax') { S().ui.barMin = b.dataset.ma === 'barmin'; PP.app.commit(); return; }
    if (b.dataset.ma === 'chknext') { ui.chkSkip = new Set(); chkGo(); return; }
    if (b.dataset.ma === 'chkend') { ui.chk = null; ui.chkOnly = null; ui.sel = null; PP.app.refresh(); return; }
    if (b.dataset.ma === 'hlend') { ui.hl = null; ui.hlT = null; ui.hlOut = null; PP.app.refresh(); return; }
    if (b.dataset.ma === 'hlok' && ui.hl) {
      const live = hlLive(), out = live.filter(k => ui.hlOut.has(k)), ok = live.filter(k => !ui.hlOut.has(k));
      ok.forEach(k => { const [c, r] = k.split(',').map(Number), x = cellAt(c, r); chkStore(x, x.terrain, true); });
      ui.hl = null; ui.hlT = null; ui.hlOut = null;
      if (ok.length) toast(plural(ok.length, 'tile', 'tiles') + ' confirmed' + (out.length ? ' – now the ' + out.length + ' taken out' : ''));
      PP.app.commit();
      if (out.length) { ui.chkOnly = new Set(out); chkGo(); }
      return;
    }
    if (b.dataset.ma === 'chkdone' && ui.chk) { chkGo(); return; }
    // all brushes: the panel opens (its brushes then change the tile being checked)
    if (b.dataset.ma === 'chkedit' && ui.chk) { ui.chk.edit = true; if (PP.drawer) { PP.drawer.open(); if (PP.drawer.setFull) PP.drawer.setFull(false); } PP.app.refresh(); requestAnimationFrame(() => fitTiles([[ui.chk.c - 1, ui.chk.r - 1], [ui.chk.c + 1, ui.chk.r + 1]], chkTile())); return; }
    if (b.dataset.ma === 'chkskip' && ui.chk) { (ui.chkSkip || (ui.chkSkip = new Set())).add(key(ui.chk.c, ui.chk.r)); chkGo(); return; }
    if ((b.dataset.ma === 'chkok' || b.dataset.ma === 'chkset') && ui.chk) {
      const x = cellAt(ui.chk.c, ui.chk.r), nt = b.dataset.ma === 'chkok' ? x.terrain : b.dataset.t;
      if (b.dataset.full) storeTile(x.c, x.r, { terrain: nt, res: b.dataset.res ? b.dataset.res.split(',') : [], bld: b.dataset.bld || null, bulk: false });
      else chkStore(x, nt, false);
      PP.app.commit(); chkGo(); return;
    }
    if (b.dataset.ma === 'step') {
      lockEnd(); ui.step = +b.dataset.to; ui.sel = null; ui.only = null; ui.chk = null; ui.hl = null; ui.view = null; ui.borders = false;
      PP.app.refresh(); requestAnimationFrame(ui.step === 3 ? fitPlan : fitRegion); return;
    }
    if (b.dataset.ma === 'open') { if (PP.drawer && PP.drawer.open) PP.drawer.open(); return; }
    if (b.dataset.ma === 'only') { const av = onlyAvail(p), of = onlyOn(p); ui.only = av[of ? av.indexOf(of) + 1 : 0] || null; ui.sel = null; PP.app.refresh(); requestAnimationFrame(fitPlan); return; }
    const t = actTarget(p); if (!t || t.none) return;
    const all = t.steps.every(isDone), g0 = all ? null : new Set(doneGroups(p).map(g => key(g.b.c, g.b.r)));
    t.steps.forEach(s => { if (all) delete m.done[doneKey(s)]; else m.done[doneKey(s)] = ++doneSeq; });
    if (t.tile && !all) ui.sel = null; // back to "Next step"
    // v52 (E4): this step finished a Market group → say so
    const gNew = g0 ? doneGroups(p).filter(g => !g0.has(key(g.b.c, g.b.r))) : [];
    if (!viewedPlan()) syncCostPlan(p);
    PP.app.commit();
    if (gNew.length) toast('🎉 Market group done – ' + gNew.map(g => g.b.income + ' ★/turn').join(', '));
  }
  // v52 (user): the per-city Market list and the "Building" block are gone – the % and the progress are in the key card,
  // "Cost plan" is there too; only "needs tech" and clearing the ✓ marks stay here
  function planHtml(p, res) {
    let h = '';
    const owned = (S().build && Array.isArray(S().build.owned)) ? S().build.owned : [];
    const techs = [];
    p.steps.forEach(s => { const t = (ITEM(s.item) || {}).tech; if (t && owned.indexOf(t) < 0 && techs.indexOf(t) < 0) techs.push(t); });
    if (p.steps.some(isDone)) h += '<button class="mk-btn sm" data-a="clearDone" style="margin:6px 0 0">Clear all ✓ marks</button>';
    return h;
  }
  const sameStep = (q, s) => q.c === s.c && q.r === s.r && q.item === s.item && q.src === 'market';
  // v52 (tester E5): the cost plan stays linked to the Market plan – it always holds the steps not built yet of the
  // current plan (a new plan or a ✓ Built updates it at once) until you take it out again
  const costLinked = () => { const m = M(); if (m.costLinked == null) m.costLinked = placements().some(q => q.src === 'market'); return !!m.costLinked; };
  const planAdded = () => costLinked();
  function syncCostPlan(p) {
    if (!p || !costLinked()) return;
    const want = p.steps.filter(s => !isDone(s)), have = placements().filter(q => q.src === 'market');
    if (have.length === want.length && want.every(s => have.some(q => sameStep(q, s)))) return;
    addToPlan(p);
    if (PP.app && PP.app.save) PP.app.save(); // follows the plan – no undo step of its own
  }
  function addToPlan(p) {
    const b = build();
    b.placements = placements().filter(q => q.src !== 'market'); // replaces an earlier Market plan
    M().costLinked = true;
    for (const s of p.steps) {
      if (isDone(s)) continue; // built already – nothing left to pay
      const g = p.groups[s.city], ce = g && !g.city.implicit ? cityEntry(g.city.c, g.city.r) : null;
      const e = { id: uid(), c: s.c, r: s.r, item: s.item, src: 'market' };
      if (ce) e.city = ce.id;
      b.placements.push(e);
    }
  }
  function onClick(ev) {
    const b = ev.target.closest('button,[data-go]'); if (!b || b.disabled) return;
    const d = b.dataset, m = M();
    if (d.step) {
      if (+d.step !== 3) lockEnd(); ui.step = +d.step; ui.sel = null; ui.only = null; ui.chk = null; ui.hl = null; ui.view = null; if (ui.step !== 1) ui.borders = false;
      PP.app.refresh();
      requestAnimationFrame(ui.step === 3 ? fitPlan : fitRegion);
      return;
    }
    if (d.chkshow || d.chkall) {
      const t = d.chkshow || d.chkall, l = unsureList(true).filter(x => chkGroup(x) === t);
      if (d.chkall) { l.forEach(x => chkStore(x, x.terrain, true)); ui.hl = null; PP.app.commit(); toast(plural(l.length, 'tile', 'tiles') + ' confirmed'); return; }
      // v54 (user): "Show" = review this group – tap tiles to take them out, ✓ accepts the rest (bar on the map)
      ui.hl = new Set(l.map(x => key(x.c, x.r))); ui.hlT = t; ui.hlOut = new Set(); ui.sel = null; ui.chk = null; PP.app.refresh();
      if (PP.drawer && PP.drawer.isOverlay()) PP.drawer.yieldMap();
      requestAnimationFrame(() => fitTiles(l.map(x => [x.c, x.r]), 150)); return;
    }
    // the map stays where it is (moving it made it hard to see what changes)
    if (d.cmp) { ui.cmp = d.cmp; PP.board.redraw(); PP.app.refresh(); return; }
    if (d.pview !== undefined) { ui.view = d.pview || null; ui.sel = null; ui.only = null; PP.app.refresh(); return; }
    if (d.pdel) { M().plans = savedPlans().filter(x => x.id !== d.pdel); if (ui.view === d.pdel) ui.view = null; PP.app.commit(); return; }
    // v52 (user): Edit – the shown saved plan's settings (allowed actions, Border Growth) become the current ones again;
    // the plan is computed anew, can be changed and saved again to compare (rename button removed)
    if (d.pedit) { const x = savedPlans().find(q => q.id === d.pedit), m = M(); if (!x) return;
      if (x.set) { m.opts = JSON.parse(JSON.stringify(x.set.opts || {})); const by = new Map((x.set.cities || []).map(q => [q.k, q]));
        m.cities.forEach(sc => { const q = by.get(key(sc.c, sc.r)); if (!q) return; sc.rad = q.rad; if (q.grow == null) delete sc.grow; else sc.grow = q.grow; }); m.touched = true; }
      ui.view = null; ui.sel = null; ui.only = null; ui.alt = 0; PP.app.commit();
      toast(x.set ? 'Settings of „' + x.name + '“ loaded – change the plan, then save it again to compare' : 'This plan was saved without its settings – the current plan is shown'); return; }
    if (d.only) { ui.only = ui.only === d.only ? null : d.only; ui.sel = null; PP.app.refresh(); requestAnimationFrame(fitPlan); return; }
    if (d.brush && ui.step === 2 && ui.chk) {
      // v49: while checking, a brush changes the tile being checked (tap again = take it off, like painting)
      const x = cellAt(ui.chk.c, ui.chk.r), on = !brushOn(d.brush, x); applyBrush(ui.chk.c, ui.chk.r, d.brush, on);
      const t = S().tiles[key(ui.chk.c, ui.chk.r)]; if (t) t.bulk = false;
      PP.app.commit(); return;
    }
    if (d.paltab) { (S().ui || (S().ui = {})).palTab = d.paltab; PP.app.refresh(); return; }
    if (d.brush) { ui.brush = ui.brush === d.brush ? null : d.brush; PP.app.refresh(); return; }
    if (d.alt) { ui.alt = d.alt === 'best' ? 0 : d.alt; ui.sel = null; PP.app.refresh(); requestAnimationFrame(fitPlan); return; }
    if (d.opt) { m.opts[d.opt] = !m.opts[d.opt]; ui.alt = 0; PP.app.commit(); return; }
    if (d.tech) { const b = S().build || (S().build = {}); if (!Array.isArray(b.owned)) b.owned = []; const i = b.owned.indexOf(d.tech); if (i >= 0) b.owned.splice(i, 1); else b.owned.push(d.tech); PP.app.commit(); return; }
    if (d.ecity) { ui.editCity = d.ecity; PP.app.refresh(); return; }
    if (d.gtry) {
      const g = growthNow(); if (!g || !g.cities) return;
      const cur = new Set(g.custom || g.cities.filter(c => c.take).map(c => c.key));
      if (cur.has(d.gtry)) cur.delete(d.gtry); else cur.add(d.gtry);
      g.custom = cur; PP.app.refresh(); return;
    }
    if (d.gprio) {
      M().growPrio = d.gprio; if (growth) growth.custom = null;
      if (growth && growth.state === 'done' && growth.rechoose && growth.sig === cacheSig) growth.rechoose(growPrio()); // instant
      PP.app.commit(); return;
    }
    if (d.not3) {
      const l = ringNoWs().slice(), i = l.indexOf(d.not3); if (i >= 0) l.splice(i, 1); else l.push(d.not3);
      M().ringNoWs = WS.filter(T => l.indexOf(T) >= 0); delete M().growNoT3;
      if (growth && growth.state === 'done') growthAuto = true; PP.app.commit(); return;
    }
    if (d.gcap !== undefined) { M().growCapital = d.gcap; PP.app.commit(); return; }
    if (d.gskip) { const sk = growSkip(); const on = sk.has(d.gskip); if (on) sk.delete(d.gskip); else sk.add(d.gskip); M().growSkip = [...sk];
      growFlash = { k: d.gskip, on, t: performance.now() }; PP.app.commit(); return; }
    if (d.done) { if (m.done[d.done]) delete m.done[d.done]; else m.done[d.done] = ++doneSeq; PP.app.commit(); return; }
    if (d.go) {
      const [c, r] = d.go.split(',').map(Number);
      ui.sel = ui.sel && ui.sel.c === c && ui.sel.r === r ? null : { c, r };
      if (ui.sel && ui.step === 3 && S().ui && S().ui.barMin) { S().ui.barMin = false; PP.app.commit(); return; } // v51: see onTap
      PP.app.refresh(); return;
    }
    const a = d.a;
    if (d.rad) {
      const [c, r, rad] = d.rad.split(',').map(Number), sc = selAt(c, r);
      if (sc) { sc.rad = rad; delete sc.grow; m.touched = true; ui.alt = 0; PP.app.commit(); requestAnimationFrame(fitRegion); }
      return;
    }
    if (d.erad) {
      const [c, r, rad] = d.erad.split(',').map(Number), en = enemyAt(c, r);
      if (en) { en.rad = rad; m.touched = true; ui.alt = 0; PP.app.commit(); }
      return;
    }
    if (d.unen) {
      const [c, r] = d.unen.split(',').map(Number);
      m.enemies = m.enemies.filter(e => !(e.c === c && e.r === r)); unEnemy(c, r);
      for (const k in m.edits) if (m.edits[k] === 'e:' + key(c, r)) delete m.edits[k]; remDrop(m, 'e:' + key(c, r));
      m.touched = true; ui.alt = 0; PP.app.commit(); toast(cityLabel(c, r) + ': not an enemy city any more'); return;
    }
    if (d.unsel) {
      const [c, r] = d.unsel.split(',').map(Number);
      unselectCity(c, r); dropCity(c, r);
      if (!selCities().length) ui.borders = false;
      PP.app.commit(); return;
    }
    if (a === 'borders') { ui.borders = !ui.borders; PP.app.refresh(); if (ui.borders) requestAnimationFrame(fitRegion); return; }
    if (a === 'resetBorders') { m.edits = {}; ui.alt = 0; PP.app.commit(); toast('Borders reset to 3×3 / 5×5'); return; }
    if (a === 'allMarked') {
      let n = 0, skip = 0;
      for (const q of preMarked()) { if (selectCity(q.c, q.r, 1)) n++; else skip++; }
      PP.app.commit(); requestAnimationFrame(fitRegion);
      toast(n ? plural(n, 'city', 'cities') + ' selected' + (skip ? ` · ${skip} too close to another one` : '') + ' – tap a city to change or remove it' : 'Nothing to add', 3000); return;
    }
    if (a === 'addKnown') {
      let n = 0;
      for (const q of knownOwn()) if (selectCity(q.c, q.r)) n++;
      PP.app.commit(); requestAnimationFrame(fitRegion);
      toast(n ? plural(n, 'city', 'cities') + ' added' : 'Nothing added'); return;
    }
    if (a === 'techMenu') { ui.techMenu = !ui.techMenu; PP.app.refresh(); return; }
    if (a === 'techAgain') { stopTech(); ui.techMenu = true; PP.app.refresh(); return; }
    if (a === 'tech') { ui.techMenu = false; startTech(); PP.app.refresh(); return; }
    if (a === 'barShow') { S().ui.barMin = false; PP.app.commit(); return; }
    if (a === 'tips') { PP.app.tips(['', 'cities', 'here', 'plan'][ui.step] || 'plan'); return; }
    if (d.elys) { M().elyStrat = d.elys; PP.board.redraw(); PP.app.commit(); return; }
    if (a === 'roi') { ui.roi = !ui.roi; PP.board.redraw(); PP.app.refresh(); return; }
    // v53 lock tiles
    if (d.lk) { const [c, r] = d.lk.split(',').map(Number); lockStart(); lockToggle(c, r, true); return; }
    if (a === 'lockMode') { if (ui.lockMode) lockEnd(); else lockStart(); PP.board.redraw(); PP.app.refresh(); return; }
    if (a === 'lockAll') { const p = lockPlan(); if (!p) return; (p.tiles || []).forEach(t => { if (!ui.lockDraft[key(t.c, t.r)]) ui.lockDraft[key(t.c, t.r)] = lockItemsAt(p, t.c, t.r); }); lockCommit(); PP.board.redraw(); PP.app.refresh(); return; }
    if (a === 'lockNone') { ui.lockDraft = {}; lockCommit(); PP.board.redraw(); PP.app.refresh(); return; }
    if (a === 'fadeBuilt') { ui.fadeBuilt = !ui.fadeBuilt; PP.board.redraw(); PP.app.refresh(); return; }
    if (a === 'savePlan') { const p = curPlanRaw(planResult()); if (p) { const tw = savedTwin(p), n = tw ? null : savePlan(p); PP.app.commit(); toast(n ? '📌 Saved: ' + n : '📌 Already saved as ' + tw.name); } return; }
    if (d.fold) { const u = S().ui || (S().ui = {}); u.folds = Object.assign({}, u.folds, { [d.fold]: !(u.folds && u.folds[d.fold] === true) }); delete u.fold; PP.app.commit(); return; }
    if (a === 'chkStart') { ui.chkSkip = new Set(); chkGo(); return; }
    if (a === 'growthMenu') { ui.growMenu = !ui.growMenu; PP.app.refresh(); PP.board.redraw(); return; }
    if (a === 'growQuick') { M().growQuick = M().growQuick !== true; PP.app.commit(); return; }
    if (a === 'growExact') { M().growQuick = false; growthAuto = true; PP.app.commit(); return; }
    if (a === 'growthAgain') { stopGrowth(); ui.growMenu = true; PP.app.refresh(); PP.board.redraw(); return; }
    if (a === 'growth') { ui.growMenu = false; }
    if (a === 'growth') { const r = planResult(); if (r && r.best) { startGrowth(r); PP.app.refresh(); } return; }
    if (a === 'growthAll') { delete M().growUndo; M().cities.forEach(sc => { sc.rad = 1; delete sc.grow; }); stopGrowth(); growthAuto = true; ui.growMenu = false; M().touched = true; ui.alt = 0; PP.app.commit(); return; }
    if (a === 'growthApplyTry') {
      const g = growthNow(); if (!g || !g.custom) return;
      // v49: your own choice – in the order of the check where it had one (the first one gets the tiles between), else together
      const keys = [...g.custom], free = keys.length < 2 || orderFree(keys);
      const ordKeys = (g.order || []).map(o => o.key).filter(k => g.custom.has(k)).concat(keys.filter(k => !(g.order || []).some(o => o.key === k)));
      M().cities.forEach(sc => { const k = key(sc.c, sc.r), i = ordKeys.indexOf(k); if (g.cities.some(c => c.key === k)) { if (i >= 0) { sc.rad = 1; sc.grow = free ? 1 : i + 1; } else if (sc.grow) { sc.rad = 1; delete sc.grow; } } });
      M().touched = true; ui.alt = 0; PP.app.commit(); toast(plural(keys.length, 'city', 'cities') + ' now planned with 5×5 (your choice)'); return;
    }
    if (a === 'growthApply') {
      const g = growthNow(); if (!g) return;
      // v47: in the best order – the city that grows first gets the tiles between growing cities
      const ord = g.order && g.order.length ? g.order.map(o => o.key) : (g.cities || []).filter(c => c.take).map(c => c.key);
      // v49: order doesn't matter → all grow "at the same time" (1) – no numbers shown in ①
      const free = g.order && g.order.length && g.order[0].free;
      M().growUndo = M().cities.map(sc => ({ k: key(sc.c, sc.r), rad: sc.rad, grow: sc.grow == null ? null : sc.grow }));
      M().cities.forEach(sc => { const i = ord.indexOf(key(sc.c, sc.r)); if (i >= 0) { sc.rad = 1; sc.grow = free ? 1 : i + 1; } }); // v52 (A7): planned, today still 3×3
      M().touched = true; ui.alt = 0; PP.app.commit(); toast(plural(ord.length, 'city', 'cities') + ' now planned with 5×5'); return;
    }
    if (a === 'growthUndo') {
      const u = M().growUndo; if (!u) return;
      const by = new Map(u.map(x => [x.k, x]));
      M().cities.forEach(sc => { const x = by.get(key(sc.c, sc.r)); if (!x) return; sc.rad = x.rad; if (x.grow == null) delete sc.grow; else sc.grow = x.grow; });
      delete M().growUndo; M().touched = true; ui.alt = 0; PP.app.commit(); toast('Back to the cities as before'); return;
    }
    if (a === 'proveMore') { const r = planResult(); if (r && r.best) { startProof(r, cacheSig, COST_MORE_SECS); PP.app.refresh(); } return; }
    if (a === 'clearTiles') {
      for (const x of areaCells()) if (x.terrain !== 'city') delete S().tiles[key(x.c, x.r)];
      toast('Marks cleared (cities stay)'); PP.app.commit(); return;
    }

    if (a === 'clearDone') { m.done = {}; PP.app.commit(); return; }
    if (a === 'toPlan') {
      const p = curPlanRaw(planResult()); if (!p) return;
      addToPlan(p); const o = p.steps.filter(s => !isDone(s)), oc = o.reduce((v, s) => v + (s.cost || 0), 0);
      PP.app.commit(); toast('Added ' + plural(o.length, 'step', 'steps') + ' to the cost plan: ' + oc + ' ★ – it follows the plan from now on'); return;
    }
    if (a === 'fromPlan') {
      const p = curPlan(planResult()); if (!p) return;
      build().placements = placements().filter(q => q.src !== 'market'); M().costLinked = false;
      PP.app.commit(); toast('Removed from the cost plan'); return;
    }
  }

  // ------------------------------------------------------------------ canvas
  const scr = (x, y) => PP.board.toScreen(x, y);
  function diamondPath(ctx, c, r, shrink) {
    const p = PP.board.tileToScreen(c, r), k = shrink || 1;
    const pts = PP.grid.corners(c, r).map(q => scr(q.x, q.y));
    ctx.beginPath();
    pts.forEach((q, i) => { const x = p.x + (q.x - p.x) * k, y = p.y + (q.y - p.y) * k; if (i) ctx.lineTo(x, y); else ctx.moveTo(x, y); });
    ctx.closePath();
  }
  function emoji(ctx, s, x, y, size, alpha) {
    ctx.save();
    if (alpha != null) ctx.globalAlpha = alpha;
    ctx.font = `${Math.round(size)}px ${EMOJI_FONT}`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillStyle = '#fff';
    ctx.fillText(s, x, y + size * 0.06);
    ctx.restore();
  }
  function drawIcon(ctx, id, x, y, size, alpha) {
    if (hasIcon(id) && PP.icons.draw) {
      ctx.save();
      if (alpha != null) ctx.globalAlpha = alpha;
      let ok = true;
      try { PP.icons.draw(ctx, iconName(id), x, y, size); } catch (e) { ok = false; }
      ctx.restore();
      if (ok) return;
    }
    emoji(ctx, ICON[id] || '▪️', x, y, size * 0.86, alpha);
  }
  // Lagoon look: the dark marker discs become navy glass with a soft aqua glow
  const GLASS = PP.look === 'lagoon', DARKF = /^rgba\((10,14,30|25,30,55),/;
  function disc(ctx, x, y, rad, fill, stroke, lw, dash) {
    ctx.beginPath(); ctx.arc(x, y, rad, 0, Math.PI * 2);
    if (fill && GLASS && DARKF.test(fill)) {
      ctx.save(); ctx.shadowColor = PP.poster ? 'rgba(10,25,49,.35)' : 'rgba(143,205,238,.65)'; ctx.shadowBlur = Math.max(4, rad * (PP.poster ? 0.3 : 0.6));
      ctx.fillStyle = PP.poster ? 'rgba(10,25,49,.86)' : 'rgba(20,50,74,.74)'; ctx.fill(); ctx.restore();
      ctx.beginPath(); ctx.arc(x, y, rad, 0, Math.PI * 2);
    } else if (fill) { ctx.fillStyle = fill; ctx.fill(); }
    if (stroke) { ctx.lineWidth = lw || 1.5; ctx.strokeStyle = stroke; if (dash) ctx.setLineDash(dash); ctx.stroke(); ctx.setLineDash([]); }
  }
  function numBadge(ctx, n, x, y, rad, bg, fg) {
    const s = String(n);
    ctx.font = `800 ${Math.round(rad * 1.2)}px system-ui,sans-serif`;
    const w = Math.max(rad * 2, ctx.measureText(s).width + rad * 0.9);
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(x - w / 2, y - rad, w, rad * 2, rad); else ctx.arc(x, y, rad, 0, Math.PI * 2);
    ctx.fillStyle = bg || '#ffd166'; ctx.fill(); ctx.lineWidth = 1.5; ctx.strokeStyle = 'rgba(0,0,0,.7)'; ctx.stroke();
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillStyle = fg || '#1b1300'; ctx.fillText(s, x, y + rad * 0.08);
  }
  function hexA(hex, a) { const n = parseInt(hex.slice(1), 16); return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${a})`; }
  const EDGES = [[0, 1, 0, -1], [1, 2, 1, 0], [2, 3, 0, 1], [3, 0, -1, 0]];
  // per-city tint + outline (solid where the area ends, dashed between two cities)
  function drawTerritory(ctx, A, faint) {
    for (const [k, own] of A.owner) {
      const [c, r] = k.split(',').map(Number), col = cityCol(own);
      if (!faint) { diamondPath(ctx, c, r, 1); ctx.fillStyle = hexA(col, ui.step === 1 ? 0.2 : 0.08); ctx.fill(); }
      const pts = PP.grid.corners(c, r).map(q => scr(q.x, q.y));
      for (const [a, b, dc, dr] of EDGES) {
        const o = A.ownerOf(c + dc, r + dr);
        if (o === own) continue;
        ctx.beginPath(); ctx.moveTo(pts[a].x, pts[a].y); ctx.lineTo(pts[b].x, pts[b].y);
        if (o < 0) {
          ctx.lineWidth = 4; ctx.strokeStyle = 'rgba(0,0,0,.55)'; ctx.stroke();
          ctx.lineWidth = 2.2; ctx.strokeStyle = hexA(col, faint ? 0.7 : 1); ctx.stroke();
        } else {
          ctx.lineWidth = 2; ctx.strokeStyle = hexA(col, faint ? 0.55 : 0.9); ctx.setLineDash([6, 4]); ctx.stroke(); ctx.setLineDash([]);
        }
      }
    }
  }
  const TER_FILL = { monument: 'rgba(255,209,102,.35)', cloud: 'rgba(225,230,245,.55)', space: 'rgba(0,0,0,.55)', field: 'rgba(155,211,90,.22)', forest: 'rgba(30,120,50,.42)', mountain: 'rgba(150,150,160,.45)', water: 'rgba(20,60,140,.6)' };
  function drawUnder(ctx) {
    const A = area();
    if (!A.n) return;
    const sz = PP.board.size();
    ctx.save();
    // dim everything outside the territories (screen rect clockwise, tiles counter-clockwise → holes with 'nonzero')
    ctx.beginPath(); ctx.moveTo(0, 0); ctx.lineTo(0, sz.h); ctx.lineTo(sz.w, sz.h); ctx.lineTo(sz.w, 0); ctx.closePath();
    const ringK = ui.step === 2 ? [...ringInfo().keys.keys()] : [];
    for (const k of [...A.owner.keys()].concat(ringK)) {
      const [c, r] = k.split(',').map(Number), pts = PP.grid.corners(c, r).map(q => scr(q.x, q.y));
      const cw = (pts[1].x - pts[0].x) * (pts[2].y - pts[0].y) - (pts[1].y - pts[0].y) * (pts[2].x - pts[0].x) > 0;
      const ord = cw ? [0, 3, 2, 1] : [0, 1, 2, 3];
      ord.forEach((q, i) => (i ? ctx.lineTo(pts[q].x, pts[q].y) : ctx.moveTo(pts[q].x, pts[q].y))); ctx.closePath();
    }
    ctx.fillStyle = GLASS ? (ui.step === 1 ? 'rgba(20,50,74,.3)' : 'rgba(20,50,74,.4)') : ui.step === 1 ? 'rgba(6,9,22,.42)' : 'rgba(6,9,22,.55)'; ctx.fill('nonzero'); // Lagoon: a lighter navy veil
    if (ui.step === 1 && ui.borders) {
      const ek = editCityK(A), eci = A.cities.find(x => key(x.c, x.r) === ek);
      if (eci) {
        const col = cityCol(eci.k), seen = new Set();
        for (const [k, o] of A.owner) if (o === eci.k) { const [c, r] = k.split(',').map(Number); diamondPath(ctx, c, r, 0.96); ctx.fillStyle = hexA(col, 0.32); ctx.fill(); }
        // tiles it can take: inside its radius or next to its territory, not its own
        const tryAdd = (c, r) => { const k = key(c, r); if (seen.has(k) || A.ownerOf(c, r) === eci.k || isCityAt(c, r)) return; seen.add(k);
          diamondPath(ctx, c, r, 0.82); ctx.lineWidth = 2; ctx.strokeStyle = hexA(col, 0.9); ctx.setLineDash([4, 4]); ctx.stroke(); ctx.setLineDash([]); };
        for (let dr = -eci.rad; dr <= eci.rad; dr++) for (let dc = -eci.rad; dc <= eci.rad; dc++) tryAdd(eci.c + dc, eci.r + dr);
        for (const [k, o] of A.owner) if (o === eci.k) { const [c, r] = k.split(',').map(Number); NB.forEach(([dc, dr]) => tryAdd(c + dc, r + dr)); }
      }
      for (const k of Object.keys(M().edits)) {
        if (!(M().edits[k] === 0 || remOf(M().edits[k]).indexOf(ui.editCity) >= 0) || !A.base.has(k)) continue;
        const [c, r] = k.split(',').map(Number);
        diamondPath(ctx, c, r, 0.86); ctx.lineWidth = 1.5; ctx.strokeStyle = 'rgba(255,120,120,.85)'; ctx.setLineDash([4, 4]); ctx.stroke(); ctx.setLineDash([]);
      }
    }
    if (ui.step === 1) {
      // v49: tiles a city only gets with its PLANNED Border Growth: dashed light-green like the ring in ② (not owned yet)
      for (const k of A.ring) {
        const [c, r] = k.split(',').map(Number);
        diamondPath(ctx, c, r, 1); ctx.fillStyle = 'rgba(6,9,22,.3)'; ctx.fill();
        diamondPath(ctx, c, r, 0.9); ctx.lineWidth = 1.6; ctx.strokeStyle = RING_COL; ctx.setLineDash([5, 4]); ctx.stroke(); ctx.setLineDash([]);
      }
    }
    if (ui.step === 2) {
      // Space (outside the map) inside a radius: black, thin grey edge – never part of a territory
      for (const k of spaceKeys()) {
        const [c, r] = k.split(',').map(Number);
        diamondPath(ctx, c, r, 0.94); ctx.fillStyle = 'rgba(0,0,0,.6)'; ctx.fill();
        ctx.lineWidth = 1; ctx.strokeStyle = 'rgba(200,200,220,.35)'; ctx.setLineDash([2, 3]); ctx.stroke(); ctx.setLineDash([]);
      }
      // the Border Growth ring: a bit darker than the territory, dashed light-green edge
      for (const x of ringCells()) {
        diamondPath(ctx, x.c, x.r, 1); ctx.fillStyle = 'rgba(6,9,22,.3)'; ctx.fill();
        diamondPath(ctx, x.c, x.r, 0.9);
        if (x.stored || (x.auto && !x.unsure)) { ctx.globalAlpha = x.stored ? 0.8 : 0.45; ctx.fillStyle = TER_FILL[x.monument ? 'monument' : x.cloud ? 'cloud' : x.terrain] || TER_FILL.water; ctx.fill(); ctx.globalAlpha = 1; }
        ctx.lineWidth = 1.6; ctx.strokeStyle = x.unsure && !x.stored ? 'rgba(255,183,3,.9)' : RING_COL; ctx.setLineDash([5, 4]); ctx.stroke(); ctx.setLineDash([]);
      }
      for (const x of areaCells(A)) {
        if (x.terrain === 'city') continue;
        diamondPath(ctx, x.c, x.r, 0.94);
        if (!x.stored) {
          if (x.auto && !x.unsure) { ctx.globalAlpha = 0.6; ctx.fillStyle = TER_FILL[x.monument ? 'monument' : x.cloud ? 'cloud' : x.terrain] || TER_FILL.water; ctx.fill(); ctx.globalAlpha = 1; }
          ctx.lineWidth = x.unsure ? 1.8 : 1.2; ctx.strokeStyle = x.unsure ? 'rgba(255,183,3,.9)' : 'rgba(255,255,255,.45)';
          ctx.setLineDash([3, 3]); ctx.stroke(); ctx.setLineDash([]); continue;
        }
        ctx.fillStyle = TER_FILL[x.monument ? 'monument' : x.cloud ? 'cloud' : x.terrain] || TER_FILL.water; ctx.fill();
        ctx.lineWidth = 1.4; ctx.strokeStyle = 'rgba(255,255,255,.55)'; ctx.stroke();
      }
      // v50 tiles marked as enemy territory: red, with a red edge (not part of any territory)
      for (const k of M().enemyT) {
        const [c, r] = k.split(',').map(Number); diamondPath(ctx, c, r, 0.94);
        ctx.fillStyle = 'rgba(239,71,111,.32)'; ctx.fill(); ctx.lineWidth = 1.6; ctx.strokeStyle = 'rgba(239,71,111,.9)'; ctx.stroke();
      }
    }
    // v49: in ① the borders of today – tiles of a planned Border Growth only get the dashed ring above
    if (ui.step === 1 && A.ring.size) {
      const own = new Map([...A.owner].filter(([k]) => !A.ring.has(k)));
      drawTerritory(ctx, Object.assign({}, A, { owner: own, ownerOf: (c, r) => { const v = own.get(key(c, r)); return v === undefined ? -1 : v; } }), false);
    } else drawTerritory(ctx, A, ui.step === 3);
    if (ui.step === 3) {
      const p = curPlan(planResult());
      if (p && !onlyOn(p)) {
        for (const m of p.markets) { diamondPath(ctx, m.c, m.r, 0.98); ctx.fillStyle = hexA(pCol(p, m.city), 0.45); ctx.fill(); }
        for (const w of p.workshops) { const o = A.ownerOf(w.c, w.r); diamondPath(ctx, w.c, w.r, 0.92); ctx.globalAlpha = 0.3; ctx.fillStyle = o >= 0 ? cityCol(o) : pCol(p, w.city || 0); ctx.fill(); ctx.globalAlpha = 1; }
      }
    }
    ctx.restore();
  }
  // v31: the Border Growth verdict right below each city's name – drawn last, so nothing of the plan covers it
  function drawGrowBadges(ctx, D, u, big, small) {
    if (!(ui.step === 3 || ui.step === 1)) return;
    if (!D || !D.pill || !growthNow()) return;
    const T = area(), fs = small ? clamp(u * 0.17, 9, 11) : clamp(u * 0.2, 9, 13);
    T.cities.forEach(ci => {
      const gi = ci.rad === 1 ? growVerdict(key(ci.c, ci.r)) : null; if (!gi) return;
      const q = PP.board.tileToScreen(ci.c, ci.r), R = big * (small ? 0.42 : 0.66);
      const so = gi.take ? ((growthNow().order || []).find(o => o.key === key(ci.c, ci.r) && o.gain != null)) : null;
      const gt = gi.take ? '🌱 Grow · +' + (so ? so.gain : gi.gain) + ' ★/turn' : '👥 Pop. Growth', gy = q.y + R + fs * 0.8 + fs * 1.5, gf = fs * 0.95;
      D.pill(ctx, q.x, gy, gt, gi.take ? 'rgba(31,138,76,.97)' : 'rgba(70,76,100,.95)', gf);
      ctx.save(); ctx.font = `bold ${gf}px system-ui,sans-serif`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillStyle = gi.take ? '#eafff0' : '#d6dbea'; ctx.fillText(gt, q.x, gy + 1); ctx.restore();
    });
  }
  function drawCities(ctx, D, u, big, small) {
    const T = area();
    const fs = small ? clamp(u * 0.17, 9, 11) : clamp(u * 0.2, 9, 13);
    T.cities.forEach((ci, k) => {
      const q = PP.board.tileToScreen(ci.c, ci.r), R = big * (small ? 0.42 : 0.66);
      disc(ctx, q.x, q.y, R, 'rgba(10,14,30,.75)', cityCol(k), small ? 2 : 2.4);
      drawIcon(ctx, 'city', q.x, q.y, R * 1.45);
      const name = cityName(ci, k) + (ui.step === 1 ? ' · ' + (ci.seq ? '3×3 → 🌱 5×5' : ci.rad === 2 ? '5×5' : '3×3') : ''), y = q.y + R + fs * 0.8;
      if (D && D.pill) {
        D.pill(ctx, q.x, y, name, hexA(cityCol(k), 0.9), fs);
        ctx.save(); ctx.font = `bold ${fs}px system-ui,sans-serif`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillStyle = '#0b0f1f'; ctx.fillText(name, q.x, y + 1); ctx.restore();
        // v29: Border Growth worth it for this city?
      }
    });
  }
  function drawOver(ctx, D) {
    const t = PP.board.tileScreenSize(), u = clamp(t.h, 14, 90);
    const sz = PP.board.size(), vis = q => q.x > -60 && q.y > -60 && q.x < sz.w + 60 && q.y < sz.h + 60;
    const big = clamp(u * 0.5, 11, 34);
    if (ui.step === 1 || !selCities().length) {
      ctx.save();
      // known cities that are not selected: dashed ring = tap target
      const seen = new Set();
      // v49 enemy cities: their territory red, the city with a red ring and "Enemy"
      if (ui.step === 1 || ui.step === 2) {
        for (const k of enemyTiles()) { const [c, r] = k.split(',').map(Number); diamondPath(ctx, c, r, 0.96); ctx.fillStyle = 'rgba(239,71,111,.16)'; ctx.fill(); }
        for (const e of liveEnemies()) {
          const q = PP.board.tileToScreen(e.c, e.r); if (!vis(q)) continue; seen.add(key(e.c, e.r));
          const R = clamp(u * 0.42, 10, 28), fs = clamp(u * 0.17, 9, 11);
          disc(ctx, q.x, q.y, R, 'rgba(60,10,20,.8)', '#ef476f', 3); drawIcon(ctx, 'city', q.x, q.y, R * 1.3, 0.85);
          if (D && D.pill) { const t = enemyName(e) + ' · ' + (e.rad === 2 ? '5×5' : '3×3'), y = q.y + R + fs * 0.8; D.pill(ctx, q.x, y, t, 'rgba(239,71,111,.92)', fs); ctx.save(); ctx.font = `bold ${fs}px system-ui,sans-serif`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillStyle = '#fff'; ctx.fillText(t, q.x, y + 1); ctx.restore(); }
        }
      }
      const ring = (c, r, me) => {
        const k = key(c, r); if (seen.has(k) || selAt(c, r) && isCityAt(c, r)) return; seen.add(k);
        const q = PP.board.tileToScreen(c, r); if (!vis(q)) return;
        const R = clamp(u * 0.42, 10, 28);
        disc(ctx, q.x, q.y, R, me ? 'rgba(76,201,240,.22)' : 'rgba(255,255,255,.12)', 'rgba(0,0,0,.6)', 4);
        disc(ctx, q.x, q.y, R, null, me ? 'rgba(76,201,240,.95)' : 'rgba(255,255,255,.9)', 2, [5, 4]);
      };
      S().cities.forEach(ci => { if (ci && isCityAt(ci.c, ci.r)) ring(ci.c, ci.r, ci.side === 'me'); });
      // a detected plate right next to a selected city is the same city (detection one tile off) – no second ring
      const sc = selCities();
      detectedList().forEach(d => { if (!sc.some(q => Math.max(Math.abs(q.c - d.c), Math.abs(q.r - d.r)) === 1)) ring(d.c, d.r, sideOf(detColor(d)) === 'me'); });
      drawCities(ctx, D, u, big);
      drawGrowBadges(ctx, D, u, big);
      drawGrowSkip(ctx, D, big);
      ctx.restore();
      return;
    }
    ctx.save();
    if (ui.step === 2) {
      for (const k of spaceKeys()) {
        const [c, r] = k.split(',').map(Number), q = PP.board.tileToScreen(c, r);
        if (vis(q)) drawIcon(ctx, 'space', q.x, q.y, big * 0.5, 0.6);
      }
      for (const x of areaCells().concat(ringCells())) {
        if (x.terrain === 'city') continue;
        if (!x.stored) {
          const q = PP.board.tileToScreen(x.c, x.r); if (!vis(q)) continue;
          // v52 (tester C4): what the detection thinks is on the tile, as small round badges like Fruit / Metal – terrain
          // (not for Empty), building, resources – so a glance over the map shows the guesses; unsure: a small ? in front
          const items = [];
          // v54 (user): a building replaces the terrain badge (no Forest next to a Lumber Hut, no Mountain next to a Mine)
          if (x.terrain !== 'field' && !x.bld) items.push(x.cloud ? 'cloud' : x.terrain);
          if (x.bld) items.push(x.bld);
          (x.res || []).forEach(rs => { if (!(rs === 'crop' && x.bld === 'farm') && !(rs === 'ore' && x.bld === 'mine')) items.push(rs); });
          if (x.unsure && !items.length) items.push('field'); // unsure about an Empty tile: show the guess too
          const n = items.length, R = big * 0.3, gap = R * 2.15, x0 = q.x - (n - 1) * gap / 2 + (x.unsure ? R * 0.6 : 0);
          items.forEach((it, k) => {
            const bx = x0 + k * gap, by = q.y + big * 0.05;
            disc(ctx, bx, by, R, 'rgba(10,14,30,.72)', x.unsure ? 'rgba(255,183,3,.9)' : 'rgba(255,255,255,.6)', 1.1, x.unsure ? null : [3, 2]);
            drawIcon(ctx, it, bx, by, R * 1.55, 0.95);
          });
          if (x.unsure) {
            const ux = n ? x0 - gap * 0.85 : q.x, ur = n ? R * 0.85 : big * 0.42;
            disc(ctx, ux, q.y + big * 0.05, ur, 'rgba(40,28,0,.85)', '#ffb703', 1.5);
            ctx.save(); ctx.font = `bold ${Math.round(ur * 1.35)}px system-ui,sans-serif`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
            ctx.fillStyle = '#ffd166'; ctx.fillText('?', ux, q.y + big * 0.05 + 1); ctx.restore();
          }
          continue;
        }
        const q = PP.board.tileToScreen(x.c, x.r); if (!vis(q)) continue;
        if (x.bld) {
          const R = big * 0.62, U = UNIQUE.indexOf(x.bld) >= 0;
          disc(ctx, q.x, q.y, R, U ? 'rgba(40,30,5,.78)' : 'rgba(10,14,30,.65)', U ? '#ffd166' : 'rgba(255,255,255,.8)', 1.5);
          drawIcon(ctx, x.bld, q.x, q.y, big * 0.95);
        } else if (x.terrain !== 'field') drawIcon(ctx, x.monument ? 'monument' : x.cloud ? 'cloud' : x.terrain, q.x, q.y, big * 0.8, 0.95);
        x.res.forEach((rs, i) => {
          if ((rs === 'crop' && x.bld === 'farm') || (rs === 'ore' && x.bld === 'mine')) return;
          const rx = q.x + big * (0.55 + i * 0.5), ry = q.y + big * 0.32;
          disc(ctx, rx, ry, big * 0.3, 'rgba(10,14,30,.75)', 'rgba(255,255,255,.7)', 1);
          drawIcon(ctx, rs, rx, ry, big * 0.48);
        });
      }
      // v52 ruins (marked or detected): a small 🏛️ badge top right
      if (ui.step === 2) for (const x of areaCells().concat(ringCells())) {
        if (!x.ruin) continue;
        const q = PP.board.tileToScreen(x.c, x.r); if (!vis(q)) continue;
        const R = clamp(big * 0.36, 7, 12), bx = q.x + big * 0.62, by = q.y - big * 0.42;
        disc(ctx, bx, by, R, 'rgba(255,255,255,.94)', '#6b7280', 1.3);
        ctx.save(); ctx.font = `${Math.round(R * 1.3)}px ${EMOJI_FONT}`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText('🏛️', bx, by + 1); ctx.restore();
      }
      // v50 unit marks: a small figure on the tile (top left, so the terrain / resource icons stay readable)
      if (ui.step === 2) for (const k of M().unitT) {
        const [c, r] = k.split(',').map(Number), q = PP.board.tileToScreen(c, r); if (!vis(q)) continue;
        const R = clamp(big * 0.42, 7, 13), x = q.x - big * 0.75, y = q.y - big * 0.35;
        disc(ctx, x, y, R, 'rgba(10,14,30,.8)', '#4cc9f0', 1.5); drawIcon(ctx, 'unit', x, y, R * 1.4);
      }
      drawCities(ctx, D, u, big);
    } else {
      const res = planResult(), p = curPlan(res);
      drawCities(ctx, D, u, big, true);
      if (p) drawPlan(ctx, D, p, u, big);
      // the tile the ✓ Built button acts on: v50 a slim white dashed outline (was a green glow – green is also the colour of
      // the built marks, players found it confusing); none while the step bar is hidden
      const t = p && !(S().ui && S().ui.barMin) ? actTarget(p) : null;
      if (t && !t.none) {
        ctx.save(); diamondPath(ctx, t.c, t.r, 1.04);
        ctx.lineWidth = clamp(u * 0.035, 1.5, 2.5); ctx.strokeStyle = 'rgba(255,255,255,.9)'; ctx.setLineDash([clamp(u * 0.09, 4, 7), clamp(u * 0.06, 3, 5)]);
        ctx.stroke(); ctx.restore();
      }
      drawGrowBadges(ctx, D, u, big, true);
      // v53 locked tiles: a small lock top left (while locking also an amber frame)
      for (const k of Object.keys(lockShown())) {
        const [c, r] = k.split(',').map(Number), q = PP.board.tileToScreen(c, r); if (!vis(q)) continue;
        if (ui.lockMode) { ctx.save(); diamondPath(ctx, c, r, 0.94); ctx.fillStyle = 'rgba(255,183,3,.16)'; ctx.fill(); ctx.lineWidth = 2.5; ctx.strokeStyle = '#ffb703'; ctx.stroke(); ctx.restore(); }
        const R = clamp(big * 0.4, 7, 13), bx = q.x - big * 0.7, by = q.y - big * 0.45;
        disc(ctx, bx, by, R, 'rgba(255,255,255,.95)', '#b7791f', 1.4);
        ctx.save(); ctx.font = `${Math.round(R * 1.2)}px ${EMOJI_FONT}`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText('🔒', bx, by + 1); ctx.restore();
      }
    }
    if (ui.step === 2) drawBuiltInStep2(ctx, u, big);
    if (ui.step === 2 && ui.chk) {
      // v49: the tile being checked – thick glowing frame and an arrow above it, impossible to miss
      const q = PP.board.tileToScreen(ui.chk.c, ui.chk.r), tsz = PP.board.tileScreenSize(), ah = clamp(tsz.h * 0.5, 14, 34);
      ctx.save(); diamondPath(ctx, ui.chk.c, ui.chk.r, 1.04);
      ctx.shadowColor = '#4cc9f0'; ctx.shadowBlur = 16; ctx.lineWidth = 6; ctx.strokeStyle = '#4cc9f0'; ctx.stroke();
      ctx.shadowBlur = 0; ctx.lineWidth = 2; ctx.strokeStyle = '#fff'; ctx.stroke();
      const ay = q.y - tsz.h * 0.62; ctx.beginPath(); ctx.moveTo(q.x, ay); ctx.lineTo(q.x - ah * 0.55, ay - ah); ctx.lineTo(q.x + ah * 0.55, ay - ah); ctx.closePath();
      ctx.fillStyle = '#4cc9f0'; ctx.fill(); ctx.lineWidth = 2; ctx.strokeStyle = '#0b0f1f'; ctx.stroke(); ctx.restore();
      // v52 (user): what it should be, right under the tile
      const cx = cellAt(ui.chk.c, ui.chk.r), tx = cx.stored ? cellText(cx) : ui.chk.edit ? 'What is it?' : cellText(cx) + '?';
      ctx.save(); const fs = clamp(tsz.h * 0.3, 12, 17); ctx.font = `700 ${fs}px system-ui,sans-serif`;
      const tw = ctx.measureText(tx).width + fs * 1.4, th = fs * 1.75, ly = q.y + tsz.h * 0.56 + 6;
      ctx.beginPath(); if (ctx.roundRect) ctx.roundRect(q.x - tw / 2, ly, tw, th, th / 2); else ctx.rect(q.x - tw / 2, ly, tw, th);
      ctx.shadowColor = 'rgba(0,0,0,.35)'; ctx.shadowBlur = 8; ctx.fillStyle = '#0b1a33'; ctx.fill(); ctx.shadowBlur = 0;
      ctx.lineWidth = 2; ctx.strokeStyle = '#4cc9f0'; ctx.stroke();
      ctx.fillStyle = '#fff'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(tx, q.x, ly + th / 2 + 1); ctx.restore();
    }
    if (ui.step === 2 && ui.hl) for (const k of ui.hl) {
      const [c, r] = k.split(',').map(Number), out = ui.hlOut && ui.hlOut.has(k), xx = cellAt(c, r);
      if (xx && xx.stored) continue;
      ctx.save(); diamondPath(ctx, c, r, 1);
      if (out) {
        ctx.fillStyle = 'rgba(229,72,77,.22)'; ctx.fill(); ctx.lineWidth = 3.5; ctx.setLineDash([6, 4]); ctx.strokeStyle = '#e5484d'; ctx.stroke(); ctx.setLineDash([]);
        const q = PP.board.tileToScreen(c, r), R = clamp(big * 0.36, 8, 13), bx = q.x + big * 0.62, by = q.y - big * 0.42;
        disc(ctx, bx, by, R, '#e5484d', '#fff', 1.6);
        ctx.lineWidth = 2.2; ctx.strokeStyle = '#fff'; ctx.lineCap = 'round'; ctx.beginPath(); ctx.moveTo(bx - R * 0.4, by - R * 0.4); ctx.lineTo(bx + R * 0.4, by + R * 0.4); ctx.moveTo(bx + R * 0.4, by - R * 0.4); ctx.lineTo(bx - R * 0.4, by + R * 0.4); ctx.stroke();
      } else { ctx.lineWidth = 3.5; ctx.strokeStyle = '#ffb703'; ctx.stroke(); }
      ctx.restore();
    }
    if (ui.sel && !(ui.step === 3 && actOnSel())) { diamondPath(ctx, ui.sel.c, ui.sel.r, 1); ctx.lineWidth = 2.5; ctx.strokeStyle = '#fff'; ctx.setLineDash([4, 3]); ctx.stroke(); ctx.setLineDash([]); }
    drawGrowSkip(ctx, D, big);
    ctx.restore();
  }
  // v54 (user): while the Border Growth menu is open, a city taken out of "Which cities may grow?" is greyed out on
  // the map (its territory veiled, the city crossed out) – and flashes briefly when it is switched
  let growFlash = null; // { k: 'c,r', on: bool, t: ms }
  function drawGrowSkip(ctx, D, big) {
    if (!ui.growMenu) { growFlash = null; return; }
    const A = area(), skip = growSkip(), now = performance.now();
    const fl = growFlash && now - growFlash.t < 900 ? growFlash : null;
    A.cities.forEach(ci => {
      const ck = key(ci.c, ci.r), off = skip.has(ck), flash = fl && fl.k === ck;
      if (!off && !flash) return;
      const tiles = [...A.owner].filter(([, o]) => o === ci.k).map(([k]) => k.split(',').map(Number));
      ctx.save();
      if (off) {
        for (const [c, r] of tiles) { diamondPath(ctx, c, r, 0.98); ctx.fillStyle = 'rgba(32,38,52,.55)'; ctx.fill(); }
        const q = PP.board.tileToScreen(ci.c, ci.r), R = clamp(big * 0.5, 10, 24);
        disc(ctx, q.x, q.y - big * 0.9, R * 0.62, '#5b6472', '#fff', 1.6);
        ctx.lineWidth = 2.2; ctx.strokeStyle = '#fff'; ctx.lineCap = 'round'; ctx.beginPath();
        const bx = q.x, by = q.y - big * 0.9, d = R * 0.26;
        ctx.moveTo(bx - d, by - d); ctx.lineTo(bx + d, by + d); ctx.moveTo(bx + d, by - d); ctx.lineTo(bx - d, by + d); ctx.stroke();
        if (D && D.pill) { const fs = clamp(big * 0.36, 9, 12), y = q.y - big * 0.9 - R * 0.62 - fs * 0.9, t = 'no Border Growth';
          D.pill(ctx, q.x, y, t, 'rgba(91,100,114,.95)', fs); ctx.font = `bold ${fs}px system-ui,sans-serif`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillStyle = '#fff'; ctx.fillText(t, q.x, y + 1); }
      }
      if (flash) {
        const a = 1 - (now - fl.t) / 900, pulse = 0.5 + 0.5 * Math.sin((now - fl.t) / 900 * Math.PI * 3);
        for (const [c, r] of tiles) { diamondPath(ctx, c, r, 0.98); ctx.fillStyle = fl.on ? `rgba(123,211,137,${0.35 * a * pulse})` : `rgba(255,255,255,${0.4 * a * pulse})`; ctx.fill();
          ctx.lineWidth = 3; ctx.strokeStyle = fl.on ? `rgba(31,214,95,${a})` : `rgba(255,255,255,${a})`; ctx.stroke(); }
      }
      ctx.restore();
    });
    if (fl) requestAnimationFrame(() => PP.board.redraw());
  }
  // v32: steps that remove a forest (cut down / burn) – the "only forests" view at the start of a turn
  const forestSteps = p => (p ? p.steps.filter(s => s.item === 'clear' || s.item === 'burn') : []);
  // v49 "show only …" views of the plan: forests to cut down, buildings to destroy, forests to grow, Border Growth
  const ONLY = {
    forest: { ic: '🪓', on: 'Cut down forests', unit: ['forest', 'forests'], items: ['clear', 'burn'] },
    destroy: { ic: '💥', on: 'Buildings to destroy', unit: ['building', 'buildings'], items: ['destroy'] },
    plant: { ic: '🌲', on: 'Forests to grow', unit: ['forest', 'forests'], items: ['plant'] },
    grow: { ic: '🌱', on: 'Border Growth', unit: ['city', 'cities'], items: [] },
  };
  // v49 tiles the plan uses (steps, buildings, counted producers) that are unmarked and unsure in the detection
  function planUnsure(p) {
    const out = new Set(), chk = (c, r) => { const x = cellAt(c, r); if (!x.stored && x.unsure) out.add(key(c, r)); };
    p.tiles.forEach(t => chk(t.c, t.r));
    p.buildings.forEach(b => chk(b.c, b.r));
    p.workshops.forEach(w => w.producers.forEach(q => chk(q.c, q.r)));
    return out;
  }
  const onlySteps = (p, f) => (p && ONLY[f] ? p.steps.filter(s => ONLY[f].items.indexOf(s.item) >= 0) : []);
  // cities with planned Border Growth (sc.grow = order) → [{ ci, k, no }]
  const growCities = () => { const A = area(); return A.cities.filter(ci => ci.seq).map(ci => ({ ci, k: ci.k, no: selAt(ci.c, ci.r).grow })).sort((a, b) => a.no - b.no); };
  // v53 (user): Border Growth is no "Show only" choice any more – it is always drawn on the plan
  const onlyAvail = p => Object.keys(ONLY).filter(f => f !== 'grow' && onlySteps(p, f).length > 0);
  const onlyOn = p => (ui.only && onlyAvail(p).indexOf(ui.only) >= 0 ? ui.only : null);
  function drawForest(ctx, D, p, u, big, f) {
    const rad = clamp(u * 0.15, 6.5, 11), byTile = new Map();
    onlySteps(p, f || 'forest').forEach(s => { const k = key(s.c, s.r); if (!byTile.has(k)) byTile.set(k, []); byTile.get(k).push(s); });
    const later = [];
    for (const [, st] of byTile) {
      const s0 = st[0], q = PP.board.tileToScreen(s0.c, s0.r), col = pCol(p, s0.city), done = st.every(isDone), R = big * 0.62;
      diamondPath(ctx, s0.c, s0.r, 0.94);
      if (done) { ctx.fillStyle = BUILT_FILL; ctx.fill(); ctx.lineWidth = clamp(u * 0.07, 2.5, 5); ctx.strokeStyle = BUILT_COL; ctx.stroke(); }
      else { ctx.fillStyle = hexA(col, 0.3); ctx.fill(); ctx.lineWidth = clamp(u * 0.08, 3, 5.5); ctx.strokeStyle = col; ctx.stroke(); }
      disc(ctx, q.x, q.y, R, done ? BUILT_DARK : 'rgba(10,14,30,.85)', done ? BUILT_COL : col, 2.5);
      const gl = f === 'destroy' ? '💥' : f === 'plant' ? '🌲' : st.some(x => x.item === 'burn') && !st.some(x => x.item === 'clear') ? '🔥' : '🪓';
      emoji(ctx, gl, q.x, q.y, big * 0.75, done ? 0.55 : 1);
      later.push(() => numBadge(ctx, done ? '✓' : st.map(x => x.no).join('·'), q.x - R * 0.8, q.y - R * 0.9, rad * (done ? 1.2 : 1), done ? BUILT_COL : col, done ? '#fff' : '#0b0f1f'));
    }
    later.forEach(f => f());
  }
  // v49: what you ticked as built in ③ also shows in ② (building + green ✓) – only shown, not stored as a mark: a mark
  // would change the input of the plan and it could come out different while you are building it
  function drawBuiltInStep2(ctx, u, big) {
    const p = cache && cache.best; if (!p) return;
    const rad = clamp(u * 0.15, 6.5, 11), later = [];
    for (const t of p.tiles) {
      if (!t.item || !t.steps.length || !t.steps.every(isDone)) continue;
      const x = cellAt(t.c, t.r); if (x.stored && x.bld === t.item) continue;
      const q = PP.board.tileToScreen(t.c, t.r), R = big * 0.55;
      diamondPath(ctx, t.c, t.r, 0.92); ctx.lineWidth = clamp(u * 0.05, 2, 3.5); ctx.strokeStyle = BUILT_COL; ctx.stroke();
      disc(ctx, q.x, q.y, R, BUILT_DARK, BUILT_COL, 2.2);
      drawIcon(ctx, t.item, q.x, q.y, big * 0.82, 1);
      later.push(() => numBadge(ctx, '✓', q.x - R * 0.8, q.y - R * 0.9, rad, BUILT_COL, '#fff'));
    }
    later.forEach(f => f());
  }
  // v49 "only Border Growth": the growing cities with their order number, the tiles they get dashed
  function drawGrowOnly(ctx, D, u, big) {
    const A = area(), gc = growCities(), G = growGroups(gc.map(g => key(g.ci.c, g.ci.r))), rad = clamp(u * 0.17, 7, 12);
    for (const k of A.ring) {
      const [c, r] = k.split(',').map(Number), o = A.owner.get(k);
      diamondPath(ctx, c, r, 0.94); ctx.fillStyle = hexA(cityCol(o), 0.22); ctx.fill();
      diamondPath(ctx, c, r, 0.86); ctx.lineWidth = 2; ctx.strokeStyle = RING_COL; ctx.setLineDash([5, 4]); ctx.stroke(); ctx.setLineDash([]);
    }
    // v52 (D3): the contested tiles – two growing cities could take them, the order decides
    for (const k of G.tiles) {
      const [c, r] = k.split(',').map(Number);
      diamondPath(ctx, c, r, 0.8); ctx.fillStyle = 'rgba(255,159,67,.28)'; ctx.fill(); ctx.lineWidth = 3; ctx.strokeStyle = '#ff9f43'; ctx.stroke();
    }
    for (const g of gc) {
      // the city tile with a strong green edge, a 🌱 badge (and its place in the order) – the city name stays readable
      const q = PP.board.tileToScreen(g.ci.c, g.ci.r), R = big * 0.42;
      diamondPath(ctx, g.ci.c, g.ci.r, 0.96); ctx.lineWidth = clamp(u * 0.07, 2.5, 5); ctx.strokeStyle = RING_COL; ctx.stroke();
      disc(ctx, q.x + R * 1.1, q.y - R * 1.0, rad * 1.15, 'rgba(10,14,30,.9)', RING_COL, 2);
      emoji(ctx, '🌱', q.x + R * 1.1, q.y - R * 1.0, rad * 1.4, 1);
      const gi = G.of.get(key(g.ci.c, g.ci.r)); // only cities whose order matters get a number (inside their group)
      if (gi) numBadge(ctx, (G.groups.length > 1 ? String.fromCharCode(65 + gi.grp) : '') + gi.n, q.x - R * 1.1, q.y - R * 1.0, rad, cityCol(g.k), '#0b0f1f');
    }
  }
  const ACT_GLYPH = { destroy: '💥', fruit: '🍒', plant: '🌱', clear: '🪓', burn: '🔥' };
  // v29: a tapped Market of the plan → { set of 'c,r' (Market, its workshops, their producers), market }
  function focusOf(p) {
    if (!p || !ui.sel) return null;
    const m = p.markets.find(q => q.c === ui.sel.c && q.r === ui.sel.r);
    if (!m) {
      // v33: a tapped city → everything of its territory that the plan builds or uses lights up
      const A = area(), k = A.cities.findIndex(ci => ci.c === ui.sel.c && ci.r === ui.sel.r);
      if (k < 0) return null;
      const F = new Set([key(ui.sel.c, ui.sel.r)]), mine = (c, r) => A.ownerOf(c, r) === k;
      p.tiles.forEach(t => { if (mine(t.c, t.r)) F.add(key(t.c, t.r)); });
      p.buildings.forEach(b => { if (mine(b.c, b.r)) F.add(key(b.c, b.r)); });
      p.workshops.forEach(w => { if (mine(w.c, w.r)) { F.add(key(w.c, w.r)); w.producers.forEach(pr => { if (mine(pr.c, pr.r)) F.add(key(pr.c, pr.r)); }); } });
      p.markets.forEach(q => { if (mine(q.c, q.r)) F.add(key(q.c, q.r)); });
      return { F, m: null, city: k };
    }
    const F = new Set([key(m.c, m.r)]);
    for (const f of m.feeders) {
      F.add(key(f.c, f.r));
      const w = p.workshops.find(q => q.c === f.c && q.r === f.r);
      if (w) w.producers.forEach(pr => F.add(key(pr.c, pr.r)));
    }
    return { F, m };
  }
  // tile marked as built: fill + diagonal hatching (dir 1 = ///, built in the plan; −1 = \\\, there before) + outline
  function hatchTile(ctx, c, r, q, u, pre) {
    ctx.save(); diamondPath(ctx, c, r, 0.94); ctx.fillStyle = pre ? PRE_FILL : BUILT_FILL; ctx.fill(); ctx.clip();
    const hw = u * 1.2, step = Math.max(5, u * 0.14), d0 = pre ? -1 : 1;
    ctx.beginPath(); for (let d = -hw; d <= hw; d += step) { ctx.moveTo(q.x + d - hw * d0, q.y + hw); ctx.lineTo(q.x + d + hw * d0, q.y - hw); }
    ctx.lineWidth = Math.max(1.2, u * 0.03); ctx.strokeStyle = pre ? 'rgba(255,255,255,.14)' : 'rgba(255,255,255,.28)'; ctx.stroke(); ctx.restore();
    diamondPath(ctx, c, r, 0.94); ctx.lineWidth = pre ? clamp(u * 0.05, 2, 3.5) : clamp(u * 0.08, 3, 5.5); ctx.strokeStyle = pre ? PRE_COL : BUILT_COL; ctx.stroke();
    if (!pre) { diamondPath(ctx, c, r, 0.86); ctx.lineWidth = 1.5; ctx.strokeStyle = 'rgba(255,255,255,.8)'; ctx.stroke(); }
  }
  // v52 (tester E2): view filters – only change how the plan looks, never the plan. Fade what is built (ticked or there
  // before) · only some building types · with the Border Growth filter only the growing cities' buildings (those always)
  function planTypes(p) {
    const at = new Map();
    for (const w of p.workshops || []) for (const pr of w.producers) at.set(key(pr.c, pr.r), pr.item);
    for (const b of p.buildings || []) at.set(key(b.c, b.r), b.item);
    for (const t of p.tiles || []) if (t.item) at.set(key(t.c, t.r), t.item);
    return at;
  }
  function visFilter(p, TA, growOn) {
    const ty = ui.types && ui.types.size ? ui.types : null, fade = !!ui.fadeBuilt;
    if (growOn) { const gk = new Set(growCities().map(g => g.k)); return (c, r) => (gk.has(TA.ownerOf(c, r)) ? 1 : 0.16); }
    if (ui.lumberOK && M().opts.elyrion) return () => 0.16; // Lumber Hut spots: the plan only faint underneath
    if (!ty && !fade) return () => 1;
    const at = planTypes(p), steps = new Map((p.tiles || []).map(t => [key(t.c, t.r), t]));
    return (c, r) => {
      const k = key(c, r), t = steps.get(k);
      if (ty && !ty.has(at.get(k))) return 0.16;
      if (fade && at.has(k) && (!t || t.steps.every(isDone))) return 0.3;
      return 1;
    };
  }
  const nmPl = k => ({ lumber: 'Lumber Huts', sawmill: 'Sawmills', farm: 'Farms', windmill: 'Windmills', mine: 'Mines', forge: 'Forges', market: 'Markets' })[k] || nm(k) + 's';
  // ------------------------------------------------------------------ v53 lock tiles (player idea)
  // "Build part of the plan, then add Forges without the whole plan changing": tiles you lock keep exactly the steps the
  // plan has there now; a new plan (other switches, Border Growth …) changes only the other tiles. While you tap, the
  // taps go to ui.lockDraft and count at once (see lockCommit).
  const lockItemsAt = (p, c, r) => { const tp = (p.tiles || []).find(t => t.c === c && t.r === r); return tp ? tp.steps.map(s => s.item) : []; };
  // v134: no Done any more – every tap counts at once: the draft shows it right away and goes into the saved locks after
  // a short pause (quick taps → one new plan), or at once when lock mode is left. ui.lockBase = the last finished plan,
  // so a tap while the new plan is being worked out still locks what you see.
  let lockTimer = 0;
  function lockCommit() {
    clearTimeout(lockTimer); lockTimer = 0;
    if (!ui.lockDraft) return;
    if (JSON.stringify(lockNow()) !== JSON.stringify(ui.lockDraft)) { M().lock = JSON.parse(JSON.stringify(ui.lockDraft)); ui.alt = 0; PP.app.commit(); }
  }
  const lockSoon = () => { clearTimeout(lockTimer); lockTimer = setTimeout(lockCommit, 700); };
  const lockPlan = () => { const p = curPlan(planResult()); if (p) ui.lockBase = p; return p || ui.lockBase || null; };
  function lockStart() { if (ui.lockMode) return; ui.lockMode = true; ui.lockDraft = JSON.parse(JSON.stringify(lockNow())); ui.lockBase = curPlan(planResult()); ui.sel = null; ui.only = null; ui.roi = false;
    if (PP.drawer && PP.drawer.yieldMap) PP.drawer.yieldMap(); requestAnimationFrame(fitPlan); } // phone: the map is where you tap
  function lockEnd() {
    if (!ui.lockMode) return;
    lockCommit(); ui.lockMode = false; ui.lockDraft = null; ui.lockBase = null;
  }
  function lockToggle(c, r, on) {
    const k = key(c, r), L = ui.lockDraft;
    if (isCityAt(c, r)) { toast('Cities stay as they are anyway – tap the tiles around them'); return; }
    if (!inArea(c, r)) { toast('Outside the cities’ territories'); return; }
    if (L[k] && on !== true) { delete L[k]; toast('🔓 Tile unlocked', 1000); }
    else if (!L[k]) {
      const p = lockPlan(); if (!p) { toast('Wait until the plan is ready'); return; }
      const it = lockItemsAt(p, c, r); L[k] = it;
      toast('🔒 Tile' + (it.length ? ' locked: ' + it.map(nm).join(' → ') : ' locked: stays as it is'), 1400);
    }
    lockSoon(); PP.board.redraw(); PP.app.refresh();
  }
  const lockShown = () => (ui.lockMode ? ui.lockDraft || {} : lockNow());
  function lockHtml() {
    const n = Object.keys(ui.lockDraft || {}).length;
    return `<div class="mk-lock"><b>🔒 Lock tiles</b> – tap the tiles that must stay as planned (e.g. what you are already building). ` +
      `Every tap counts at once; new plans keep them exactly and change only the rest. <small>${plural(n, 'tile', 'tiles')} locked</small>` +
      `<div class="mk-lock-b"><button class="mk-btn sm" data-a="lockAll">Lock the whole plan</button>${n ? '<button class="mk-btn sm" data-a="lockNone">Unlock all</button>' : ''}` +
      `<button class="mk-btn sm" data-a="lockMode">Close</button></div></div>`;
  }
  function visHtml(p, of) {
    if (of && of !== 'grow') return '';
    if (of === 'grow') return '<p class="mk-vis-n">The buildings of the growing cities stay visible.</p>';
    if (ui.roi) return '<div class="mk-vis"><button class="mk-vb on" data-a="roi" aria-pressed="true">🗺️ ROI map</button></div>' + roiHtml(p);
    const nL = Object.keys(lockNow()).length;
    return '<div class="mk-vis"><button class="mk-vb" data-a="roi" aria-pressed="false">🗺️ ROI map</button><button class="mk-vb' + (ui.fadeBuilt ? ' on' : '') + '" data-a="fadeBuilt" aria-pressed="' + !!ui.fadeBuilt + '">Fade what\'s built</button>' +
      '<button class="mk-vb' + (nL ? ' on' : '') + '" data-a="lockMode" aria-pressed="false">🔒 Lock tiles' + (nL ? ' (' + nL + ')' : '') + '</button></div>';
  }
  // v52 (tester E3): ROI map – for every tile of the territories what building there would bring, measured against
  // the finished plan: a tile the plan builds on → what the plan loses without it; any other tile → the best building
  // that could go there (Farm / Mine / Lumber Hut, or a Market / workshop moved there) → extra ★/turn per ★.
  // { map: key → { item, d (★/turn), cost, turns, plan } | { none: true } }
  function roiIncome(F) {
    let t = 0;
    for (const [k, b] of F) {
      if (b !== 'market') continue;
      const [c, r] = k.split(',').map(Number); let raw = 0;
      for (const [dc, dr] of NB) { const W = F.get(key(c + dc, r + dr)); if (!PROD[W]) continue; for (const [ec, er] of NB) if ((ec || er) && F.get(key(c + dc + ec, r + dr + er)) === PROD[W]) raw++; }
      t += Math.min(CAP, raw);
    }
    return t;
  }
  function roiMap(p) {
    const ok = JSON.stringify(M().opts || {}) + '|' + planSig();
    if (p._roi && p._roi.ok === ok) return p._roi;
    const P = prepare(optCells(areaCells()), M().opts), C = P.C, real = st => st.reduce((v, q) => v + (C[q] || 0), 0);
    const F = new Map(); (p.final || []).forEach(f => F.set(key(f.c, f.r), f.bld));
    const base = roiIncome(F), tiles = new Map((p.tiles || []).map(t => [key(t.c, t.r), t])), out = new Map();
    const tryF = (k, fn) => { const G = new Map(F); fn(G); return roiIncome(G) - base; };
    P.cells.forEach((x, i) => {
      if (!P.canAct[i]) return;
      const k = key(x.c, x.r), t = tiles.get(k), cur = F.get(k);
      if (t && t.item) {
        const d = base - roiIncome((G => { const f = fromOf(t); if (f) G.set(k, f); else G.delete(k); return G; })(new Map(F)));
        const cost = t.steps.reduce((v, q) => v + (q.cost || 0), 0);
        out.set(k, { item: t.item, d, cost, plan: true, turns: d > 0 ? Math.ceil(cost / d) : null }); return;
      }
      if (cur && !P.dOK[i]) return; // something stands there that may not be destroyed
      let best = null;
      const take = (item, d, cost) => { if (d > 0 && cost > 0 && (!best || d / cost > best.d / best.cost)) best = { item, d, cost }; };
      for (const X of PRODS) { const pp = P.pProd[i][X]; if (pp && cur !== X) take(X, tryF(k, G => G.set(k, X)), real(pp.steps) + (cur ? C.destroy || 0 : 0)); }
      const fp = P.pField[i];
      if (fp) for (const U of UNIQUE) {
        if (cur === U || P.o[U] === false) continue;
        const d = tryF(k, G => { for (const [q, b] of [...G]) if (b === U) { const j = P.idx.get(q); if (j != null && P.owner[j] === P.owner[i]) G.delete(q); } G.set(k, U); });
        take(U, d, (C[U] || 0) + real(fp.steps) + (cur ? C.destroy || 0 : 0));
      }
      out.set(k, best ? Object.assign(best, { turns: Math.ceil(best.cost / best.d) }) : { none: true });
    });
    p._roi = { ok, map: out };
    return p._roi;
  }
  // v52 (tester E6): Elyrion – a Sanctuary (5 ★, one per city, on any land tile) earns 1 ★/turn per wild animal on the
  // tiles around it inside your territory; an empty forest next to it gets an animal every 3 turns (at most 8). Planned
  // after the Markets: per city the free tile with the most empty forests around it (forests the plan keeps empty).
  const SANCT_COST = 5;
  function sanctPlan(p) {
    const ok = JSON.stringify(M().opts || {}) + '|' + planSig();
    if (p._sa && p._sa.ok === ok) return p._sa;
    const TA = area(), F = new Map(); (p.final || []).forEach(f => F.set(key(f.c, f.r), f.bld));
    const free = (c, r) => { const x = cellAt(c, r); return TA.ownerOf(c, r) >= 0 && !F.has(key(c, r)) && !x.bld && x.terrain !== 'city'; };
    const emptyForest = (c, r) => free(c, r) && cellAt(c, r).terrain === 'forest';
    const list = [], SR = sanctReserve();
    if (SR) SR.by.forEach(b => { const spots = b.spots.filter(([a, c2]) => emptyForest(a, c2)); list.push({ c: b.c, r: b.r, k: b.k, spots, inc: Math.min(CAP, spots.length), kept: true }); });
    TA.cities.forEach((ci, k) => {
      if (list.some(q => q.k === k)) return;
      let best = null;
      for (const [kk, o] of TA.owner) {
        if (o !== k) continue;
        const [c, r] = kk.split(',').map(Number), x = cellAt(c, r);
        if (!free(c, r) || ['field', 'forest', 'mountain'].indexOf(x.terrain) < 0) continue;
        const spots = NB.map(([dc, dr]) => [c + dc, r + dr]).filter(([a, b]) => emptyForest(a, b) && !list.some(s => s.c === a && s.r === b));
        // the Sanctuary itself on a forest takes that forest – a mountain / field tile is better at the same count
        const sc = Math.min(CAP, spots.length) * 10 + (x.terrain === 'mountain' ? 2 : x.terrain === 'field' ? 1 : 0);
        if (!best || sc > best.sc) best = { c, r, k, sc, spots, inc: Math.min(CAP, spots.length) };
      }
      if (best && best.inc > 0) list.push(best);
    });
    const near = new Set(); list.forEach(s => s.spots.forEach(([a, b]) => near.add(key(a, b))));
    // forests where a Lumber Hut costs no Sanctuary anything: empty, in the territory, next to no planned Sanctuary
    const lumberOK = [];
    for (const [kk] of TA.owner) { const [c, r] = kk.split(',').map(Number); if (emptyForest(c, r) && !near.has(kk) && !list.some(s => s.c === c && s.r === r)) lumberOK.push([c, r]); }
    p._sa = { ok, list, inc: list.reduce((v, s) => v + s.inc, 0), cost: list.length * SANCT_COST, near, lumberOK };
    return p._sa;
  }
  function drawSanct(ctx, D, p, u, big, dim) {
    const SA = sanctPlan(p), fs = clamp(u * 0.2, 9, 13), pill = (x, y, t, bg, s) => { if (D && D.pill) D.pill(ctx, x, y, t, bg, s); };
    if (ui.lumberOK) for (const [c, r] of SA.lumberOK) {
      const q = PP.board.tileToScreen(c, r);
      diamondPath(ctx, c, r, 0.86); ctx.lineWidth = clamp(u * 0.05, 2, 3.5); ctx.strokeStyle = '#a3e635'; ctx.setLineDash([5, 3]); ctx.stroke(); ctx.setLineDash([]);
      drawIcon(ctx, 'lumber', q.x, q.y, big * 0.5, 0.9);
    }
    for (const s of SA.list) {
      if (dim(s.c, s.r) < 1 && !ui.lumberOK) continue;
      for (const [a, b] of s.spots) { const q = PP.board.tileToScreen(a, b); emoji(ctx, '🦌', q.x, q.y, big * 0.45, 0.85); }
      const q = PP.board.tileToScreen(s.c, s.r), R = big * 0.62;
      diamondPath(ctx, s.c, s.r, 0.94); ctx.lineWidth = clamp(u * 0.07, 2.5, 5); ctx.strokeStyle = '#ff0099'; ctx.stroke();
      disc(ctx, q.x, q.y, R, 'rgba(25,30,55,.88)', '#ff0099', 2.5);
      emoji(ctx, '🦄', q.x, q.y, big * 0.7, 1);
      pill(q.x, q.y + R + fs * 0.7, 'Sanctuary +' + s.inc + ' ★/turn', 'rgba(170,0,110,.95)', fs);
    }
  }
  // v52 (user): Elyrion can build Markets (Trade is only replaced for Polaris and Cymanti) – but is it worth it? Compared:
  // A) the Market plan + its Sanctuaries, B) only Sanctuaries, every city on its best tile with all forests left for
  // animals (no Lumber Huts, no Markets, no Trade). Costs include the techs you don't have yet. Sanctuaries fill up
  // slowly (one animal every 3 turns), so the yardstick is the ★ you have gained after ELY_H turns.
  const ELY_H = 20;
  const sanctAt = (n, t) => Math.min(n, Math.floor(t / 3));
  function needTechs(items) {
    const have = ownedTechs(), list = [];
    if (M().opts.elyrion) have.add('hunting'); // Elyrion starts with Forest Magic, which takes Hunting's place
    for (const id of items) for (const t of techPath(id, have)) if (list.indexOf(t) < 0) list.push(t);
    return { list, cost: list.length ? techCost(list, have) : 0 };
  }
  function elyStrats(p) {
    const ok = JSON.stringify(M().opts || {}) + '|' + planSig() + '|' + [...ownedTechs()].join();
    if (p._es && p._es.ok === ok) return p._es;
    const TA = area('plan'), land = (a, b) => TA.ownerOf(a, b) >= 0 && cellAt(a, b).terrain === 'forest' && !cellAt(a, b).bld;
    // B: only Sanctuaries
    const blocked = new Set(), only = [];
    TA.cities.forEach((ci, k) => { const b = sanctBest(TA, new Map(), k, land, blocked); if (b) { only.push(b); blocked.add(key(b.c, b.r)); b.spots.forEach(([a, c]) => blocked.add(key(a, c))); } });
    const SA = sanctPlan(p);
    const earn = (fix, sl, cost) => { let v = -cost; for (let t = 1; t <= ELY_H; t++) v += fix + sl.reduce((a, s) => a + sanctAt(s.inc, t), 0); return v; };
    const itemsA = new Set(['trade', 'forestry']); p.steps.forEach(st => { const t = (ITEM(st.item) || {}).tech; if (t) itemsA.add(t); });
    const tA = needTechs([...itemsA]), tB = needTechs(['forestry']);
    const A = { inc: p.income + SA.inc, mk: p.income, sa: SA.inc, cost: p.cost + SA.cost, tech: tA, n: SA.list.length, forests: SA.list.reduce((a, s) => a + s.spots.length, 0) };
    A.after = earn(p.income, SA.list, A.cost + tA.cost);
    const B = { inc: only.reduce((a, s) => a + s.inc, 0), cost: only.length * SANCT_COST, tech: tB, n: only.length, list: only };
    B.after = earn(0, only, B.cost + tB.cost);
    p._es = { ok, A, B, best: B.after >= A.after ? 'B' : 'A' };
    return p._es;
  }
  const elyShow = p => { const m = M(); if (!m.opts.elyrion || !p) return 'A'; const c = m.elyStrat; return c === 'A' || c === 'B' ? c : elyStrats(p).best; };
  function elyHtml(p) {
    const E = elyStrats(p), cur = elyShow(p), tn = t => (!t.list.length ? '' : t.list.length <= 3 ? ` + ${t.cost} ★ tech (${t.list.map(id => esc(PP.TECH && PP.TECH[id] ? PP.TECH[id].name : id)).join(', ')})` : ` + ${t.cost} ★ for ${t.list.length} techs`);
    const card = (id, title, a, lines) => `<button class="ely-c ${cur === id ? 'on' : ''}" data-elys="${id}" aria-pressed="${cur === id}"><b>${title}${E.best === id ? ' <i>better</i>' : ''}</b>` +
      `<span class="ely-n">${a.inc} ★/turn</span>${lines}<span>after ${ELY_H} turns: <b>${a.after >= 0 ? '+' : ''}${a.after} ★</b></span></button>`;
    return '<div class="ely"><div class="ely-h">🦄 Elyrion: Markets or only Sanctuaries?</div><div class="ely-r">' +
      card('A', 'Markets + Sanctuaries', E.A, `<span>${E.A.mk} Markets + ${E.A.sa} from ${plural(E.A.n, 'Sanctuary', 'Sanctuaries')}</span><span>cost ${E.A.cost} ★${tn(E.A.tech)}</span>`) +
      card('B', 'Only Sanctuaries', E.B, `<span>${plural(E.B.n, 'Sanctuary', 'Sanctuaries')}, no Lumber Huts – forests stay free</span><span>cost ${E.B.cost} ★${tn(E.B.tech)}</span>`) +
      `</div><small>Sanctuaries fill up slowly: one animal every 3 turns. “After ${ELY_H} turns” = ★ earned minus everything spent (as if all were built at once – the bigger plan really takes longer). Techs: what you haven't ticked in Costs. Tap a card to show it on the map.</small></div>`;
  }
  function drawSanctOnly(ctx, D, p, u, big) {
    const E = elyStrats(p), fs = clamp(u * 0.2, 9, 13);
    for (const s of E.B.list) {
      for (const [a, b] of s.spots) { const q = PP.board.tileToScreen(a, b); diamondPath(ctx, a, b, 0.86); ctx.lineWidth = 2; ctx.strokeStyle = 'rgba(255,0,153,.55)'; ctx.setLineDash([4, 3]); ctx.stroke(); ctx.setLineDash([]); emoji(ctx, '🦌', q.x, q.y, big * 0.45, 0.9); }
      const q = PP.board.tileToScreen(s.c, s.r), R = big * 0.62;
      diamondPath(ctx, s.c, s.r, 0.94); ctx.lineWidth = clamp(u * 0.07, 2.5, 5); ctx.strokeStyle = '#ff0099'; ctx.stroke();
      disc(ctx, q.x, q.y, R, 'rgba(25,30,55,.88)', '#ff0099', 2.5);
      emoji(ctx, '🦄', q.x, q.y, big * 0.7, 1);
      if (D && D.pill) D.pill(ctx, q.x, q.y + R + fs * 0.7, 'Sanctuary +' + s.inc + ' ★/turn', 'rgba(170,0,110,.95)', fs);
    }
  }
  const ROI_COLS = [[2, '#16a34a'], [4, '#65a30d'], [6, '#ca8a04'], [10, '#ea580c'], [Infinity, '#dc2626']];
  const roiCol = e => (e.none || !e.turns ? '#991b1b' : ROI_COLS.find(([n]) => e.turns <= n)[1]);
  function drawRoi(ctx, p, u, big) {
    const R = roiMap(p), fs = clamp(u * 0.22, 9, 14);
    for (const [k, e] of R.map) {
      const [c, r] = k.split(',').map(Number), q = PP.board.tileToScreen(c, r), sel = ui.sel && ui.sel.c === c && ui.sel.r === r;
      diamondPath(ctx, c, r, 0.94); ctx.fillStyle = hexA(roiCol(e), e.none ? 0.28 : 0.6); ctx.fill();
      if (e.plan) { ctx.lineWidth = clamp(u * 0.05, 2, 3.5); ctx.strokeStyle = 'rgba(255,255,255,.9)'; ctx.stroke(); }
      if (sel) { diamondPath(ctx, c, r, 1); ctx.lineWidth = clamp(u * 0.08, 3, 5.5); ctx.strokeStyle = '#fff'; ctx.stroke(); }
      if (e.none || u < 16) continue;
      drawIcon(ctx, e.item, q.x, q.y - fs * 0.45, big * 0.5, e.plan ? 1 : 0.75);
      ctx.save(); ctx.font = `700 ${fs}px system-ui, sans-serif`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.lineWidth = 3; ctx.strokeStyle = 'rgba(0,0,0,.75)'; const tx = e.turns + 't'; ctx.strokeText(tx, q.x, q.y + fs * 0.7); ctx.fillStyle = '#fff'; ctx.fillText(tx, q.x, q.y + fs * 0.7); ctx.restore();
    }
  }
  function roiHtml(p) {
    const lg = ROI_COLS.map(([n, c], i) => `<span style="background:${c}">${n === Infinity ? '>' + ROI_COLS[i - 1][0] : '≤' + n}</span>`).join('');
    let h = `<div class="mk-roi"><div class="mk-roi-lg">${lg}<span style="background:#991b1b;opacity:.6">no gain</span></div><small>Number = turns until the building pays for itself (what the plan would lose without it). White frame: the plan builds there. Dark red: nothing built there would add ★ to this plan. Tap a tile for details.</small>`;
    const e = ui.sel ? roiMap(p).map.get(key(ui.sel.c, ui.sel.r)) : null;
    if (e) h += `<div class="mk-roi-t">${e.none ? '<b>Nothing here adds ★</b> to this plan' : `${iconHtml(e.item, 18)} <b>${esc(nm(e.item))}</b> ${e.plan ? '(in the plan) brings' : 'would bring'} <b>+${e.d} ★/turn</b> for <b>${e.cost} ★</b> → pays back in <b>${plural(e.turns, 'turn', 'turns')}</b>`}</div>`;
    return h + '</div>';
  }
  function drawPlan(ctx, D, p, u, big) {
    if (elyShow(p) === 'B') { drawSanctOnly(ctx, D, p, u, big); return; } // v52: Elyrion, only Sanctuaries
    if (ui.roi) { drawRoi(ctx, p, u, big); return; }
    const of = onlyOn(p), growOn = of === 'grow';
    // v52 (E2): Border Growth filter – the growth overlay and on top the buildings of the growing cities (always visible)
    if (growOn) drawGrowOnly(ctx, D, u, big);
    else if (of) { drawForest(ctx, D, p, u, big, of); return; }
    else if (growCities().length) drawGrowOnly(ctx, D, u, big); // v53: the planned Border Growth is part of the plan view
    const PC = growOn ? null : cmpPair(planResult()), CMP = PC ? planCompare(PC.shown, PC.other) : null;
    const cmpOut = (c, r) => { if (!CMP || !ui.cmp || ui.cmp === 'all') return false; const e = CMP.cat.get(key(c, r)); return ui.cmp === 'same' ? !(e && e.c === 'same') : !(e && e.c !== 'same'); };
    const TA = area(), VF = visFilter(p, TA, growOn);
    const foc = focusOf(p), dim = (c, r) => (foc && !foc.F.has(key(c, r)) ? 0.16 : cmpOut(c, r) ? 0.2 : VF(c, r));
    // v32: every building marker in the colour of the city whose territory it is in
    const colAt = (c, r, fb) => { const o = TA.ownerOf(c, r); return o >= 0 ? cityCol(o) : pCol(p, fb >= 0 ? fb : 0); };
    // workshop → counted producers (thin, dashed, workshop colour)
    for (const w of p.workshops) {
      const wp = PP.board.tileToScreen(w.c, w.r);
      for (const pr of w.producers) {
        const q = PP.board.tileToScreen(pr.c, pr.r);
        ctx.beginPath(); ctx.moveTo(wp.x, wp.y); ctx.lineTo(q.x, q.y);
        const on = foc && foc.F.has(key(w.c, w.r));
        ctx.lineWidth = clamp(u * (on ? 0.07 : 0.04), 1.2, on ? 4 : 2.4); ctx.strokeStyle = colAt(w.c, w.r, w.city); ctx.globalAlpha = foc ? (on ? 1 : 0.12) : 0.85 * Math.min(dim(w.c, w.r), dim(pr.c, pr.r)); ctx.setLineDash([4, 3]); ctx.stroke(); ctx.setLineDash([]);
        ctx.globalAlpha = 1;
      }
    }
    // Market → workshops (thick, city colour)
    for (const m of p.markets) {
      const mp = PP.board.tileToScreen(m.c, m.r);
      ctx.globalAlpha = foc && (foc.m ? foc.m !== m : !foc.F.has(key(m.c, m.r))) ? 0.15 : foc ? 1 : dim(m.c, m.r);
      for (const w of m.feeders) {
        const wp = PP.board.tileToScreen(w.c, w.r);
        ctx.beginPath(); ctx.moveTo(mp.x, mp.y); ctx.lineTo(wp.x, wp.y);
        ctx.lineWidth = clamp(u * 0.16, 3, 9); ctx.strokeStyle = 'rgba(0,0,0,.6)'; ctx.stroke();
        ctx.lineWidth = clamp(u * 0.1, 2, 6); ctx.strokeStyle = pCol(p, m.city); ctx.stroke();
      }
    }
    ctx.globalAlpha = 1;
    const pill = (x, y, txt, bg, s) => { if (D && D.pill) D.pill(ctx, x, y, txt, bg, s); };
    const fs = clamp(u * 0.2, 9, 13), rad = clamp(u * 0.15, 6.5, 11);
    // producers that are used (existing or new)
    const prodSeen = new Set();
    for (const w of p.workshops) for (const pr of w.producers) {
      const k = key(pr.c, pr.r); if (prodSeen.has(k)) continue; prodSeen.add(k);
      if (p.tiles.some(t => t.c === pr.c && t.r === pr.r)) continue;
      const q = PP.board.tileToScreen(pr.c, pr.r);
      ctx.globalAlpha = dim(pr.c, pr.r);
      // v49: a producer without steps is already there → marked as built (paler, hatched the other way)
      hatchTile(ctx, pr.c, pr.r, q, u, true);
      disc(ctx, q.x, q.y, big * 0.42, PRE_DARK, PRE_COL, 1.8);
      drawIcon(ctx, pr.item, q.x, q.y, big * 0.62, ctx.globalAlpha);
      ctx.globalAlpha = 1;
    }
    for (const m of p.markets) { ctx.globalAlpha = dim(m.c, m.r); diamondPath(ctx, m.c, m.r, 0.98); ctx.lineWidth = 3; ctx.strokeStyle = pCol(p, m.city); ctx.stroke(); ctx.globalAlpha = 1; }
    // tiles with steps: final building (or 💥 if only destroyed); existing buildings that count: ✓
    const bAt = new Map(p.buildings.map(b => [key(b.c, b.r), b]));
    const later = [], pills = [];
    for (const t of p.tiles) {
      const q = PP.board.tileToScreen(t.c, t.r), col = pCol(p, t.city), b = bAt.get(key(t.c, t.r)), a = dim(t.c, t.r);
      const R = big * (b ? 0.7 : 0.5), allDone = t.steps.every(isDone);
      ctx.globalAlpha = a;
      // built: the whole tile green with a strong outline, emerald fill + white /// hatching + white inner edge
      if (allDone) hatchTile(ctx, t.c, t.r, q, u, false);
      disc(ctx, q.x, q.y, R, allDone ? BUILT_DARK : 'rgba(25,30,55,.88)', allDone ? BUILT_COL : col, allDone ? 3 : 2.2, allDone ? null : [4, 2]);
      if (t.item) drawIcon(ctx, t.item, q.x, q.y, big * (b ? 1.0 : 0.72), a); else emoji(ctx, '💥', q.x, q.y, big * 0.6, a);
      ctx.globalAlpha = 1;
      const open = t.steps.filter(s => !isDone(s)), nos = open.map(s => s.no);
      if (a < 1) continue;
      // built (ticked) steps: green ✓ instead of the step numbers
      if (allDone) { later.push(() => numBadge(ctx, '✓', q.x - R * 0.8, q.y - R * 0.9, rad * 1.25, BUILT_COL, '#fff')); continue; }
      later.push(() => numBadge(ctx, nos.length > 2 ? nos[0] + '–' + nos[nos.length - 1] : nos.join('·'), q.x - R * 0.8, q.y - R * 0.9, rad, col, '#0b0f1f'));
      const gl = open.map(s => ACT_GLYPH[s.item]).filter(Boolean);
      if (gl.length) later.push(() => {
        const gs = clamp(u * 0.18, 9, 13), tx = gl.join('');
        ctx.save(); ctx.font = `${gs}px ${EMOJI_FONT}`;
        const wdt = ctx.measureText(tx).width + 6, gx = q.x + R * 0.95, gy = q.y - R * 0.55;
        ctx.beginPath(); if (ctx.roundRect) ctx.roundRect(gx - wdt / 2, gy - gs * 0.62, wdt, gs * 1.24, gs * 0.5); else ctx.rect(gx - wdt / 2, gy - gs * 0.62, wdt, gs * 1.24);
        ctx.fillStyle = 'rgba(0,0,0,.75)'; ctx.fill();
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillStyle = '#fff'; ctx.fillText(tx, gx, gy + 1);
        ctx.restore();
      });
    }
    for (const b of p.buildings) {
      const q = PP.board.tileToScreen(b.c, b.r), R = big * 0.7, a = dim(b.c, b.r);
      if (!b.isNew) {
        // v49: there before the plan → marked as built (paler green, hatched \\\), the city colour stays on the ring
        ctx.globalAlpha = a;
        hatchTile(ctx, b.c, b.r, q, u, true);
        disc(ctx, q.x, q.y, R, PRE_DARK, colAt(b.c, b.r, b.city), 2.2);
        drawIcon(ctx, b.item, q.x, q.y, big * 1.0, a);
        ctx.globalAlpha = 1;
        if (a === 1) later.push(() => numBadge(ctx, '✓', q.x - R * 0.8, q.y - R * 0.9, rad * 1.1, PRE_COL, '#fff'));
      }
      if (a < 1) continue;
      // v52 (tester): "3/6" = what it earns with what is built now / what the plan brings it to (not x/8)
      if (b.item === 'market') pills.push(() => (gDone.has(key(b.c, b.r)) ? pill(q.x, q.y + R + fs * 0.7, '✓ ' + b.income + ' ★/turn · done', 'rgba(22,130,60,.97)', fs)
        : pill(q.x, q.y + R + fs * 0.7, (nowInc(p, b) < b.income ? nowInc(p, b) + '/' : '') + b.income + ' ★/turn', 'rgba(150,100,0,.97)', fs)));
      // v54 (tester): "Lv 2/4" = level with what is built now / the level the plan brings it to
      else pills.push(() => { const nl = nowLvl(p, b); pill(q.x, q.y + R + fs * 0.55, 'Lv' + (nl < b.level ? nl + '/' : '') + b.level, 'rgba(6,120,90,.95)', fs * 0.92); });
    }
    // v52 (E4): a finished Market group – every tile of it gets a golden glowing frame
    const DG = doneGroups(p), gDone = new Set(DG.map(g => key(g.b.c, g.b.r)));
    for (const g of DG) for (const k of g.keys) {
      const [c, r] = k.split(',').map(Number); if (dim(c, r) < 1) continue;
      ctx.save(); diamondPath(ctx, c, r, 0.9); ctx.shadowColor = GRP_DONE; ctx.shadowBlur = clamp(u * 0.25, 6, 16);
      ctx.lineWidth = clamp(u * 0.07, 2.5, 4.5); ctx.strokeStyle = GRP_DONE; ctx.stroke(); ctx.restore();
    }
    // the focused Market and everything that feeds it: glowing outlines on top
    if (foc) {
      ctx.save();
      // v52 (tester): a tapped city – its whole border glows in the city colour too, not only what the plan builds
      if (foc.city != null) {
        const A = area(), col = cityCol(foc.city);
        ctx.shadowColor = col; ctx.shadowBlur = clamp(u * 0.3, 6, 16); ctx.lineCap = 'round';
        for (const [k, own] of A.owner) {
          if (own !== foc.city) continue;
          const [c, r] = k.split(',').map(Number), pts = PP.grid.corners(c, r).map(q => scr(q.x, q.y));
          for (const [a, b, dc, dr] of EDGES) {
            if (A.ownerOf(c + dc, r + dr) === own) continue;
            ctx.beginPath(); ctx.moveTo(pts[a].x, pts[a].y); ctx.lineTo(pts[b].x, pts[b].y);
            ctx.lineWidth = 6; ctx.strokeStyle = 'rgba(0,0,0,.6)'; ctx.stroke();
            ctx.lineWidth = 3.5; ctx.strokeStyle = col; ctx.stroke();
          }
        }
        ctx.shadowBlur = 0;
      }
      for (const k of foc.F) {
        const [c, r] = k.split(',').map(Number), isM = foc.m ? c === foc.m.c && r === foc.m.r : c === ui.sel.c && r === ui.sel.r;
        diamondPath(ctx, c, r, isM ? 1.02 : 0.96);
        ctx.shadowColor = isM ? '#ffd166' : '#fff'; ctx.shadowBlur = clamp(u * 0.3, 6, 16);
        ctx.lineWidth = isM ? 3.5 : 2.2; ctx.strokeStyle = isM ? '#ffd166' : 'rgba(255,255,255,.95)'; ctx.stroke();
      }
      ctx.restore();
    }
    // v49: viewing a saved plan – tiles where it builds something else than the current plan: pink dashed frame
    // v52 (E1): comparison colours – green same, pink other building, blue only in this plan, grey dashed (with a faint
    // icon of what the current plan builds there) only in the current plan
    if (CMP) for (const [k, e] of CMP.cat) {
      const [c, r] = k.split(',').map(Number);
      if (cmpOut(c, r)) continue;
      diamondPath(ctx, c, r, 1.0); ctx.lineWidth = clamp(u * 0.07, 2.5, 4.5); ctx.strokeStyle = CMP_COL[e.c];
      if (e.c === 'gone') ctx.setLineDash([6, 4]); ctx.stroke(); ctx.setLineDash([]);
      if (e.c === 'gone') { const q = PP.board.tileToScreen(c, r); drawIcon(ctx, e.y, q.x, q.y, big * 0.8, 0.35); }
    }
    if (M().opts.elyrion && !growOn) drawSanct(ctx, D, p, u, big, dim); // v52 (E6)
    // v49: a ? on tiles the plan uses although the detection is unsure about them
    for (const k of planUnsure(p)) {
      const [c, r] = k.split(',').map(Number), q = PP.board.tileToScreen(c, r);
      if (dim(c, r) < 1) continue;
      later.push(() => numBadge(ctx, '?', q.x + big * 0.62, q.y - big * 0.55, rad * 0.95, '#ffb703', '#0b0f1f'));
    }
    later.forEach(f => f());
    pills.forEach(f => f());
  }

  if (PP.modes && PP.modes.register) PP.modes.register('market', Object.assign(mode, { sheetHold: true, sheetSizes: [1, 2] }));
  PP.market.ui = ui;
  PP.market.cityNeighbour = (c, r) => { try { return cityNeighbour(c, r); } catch (e) { return null; } };
  PP.market.plan = () => planResult();
  PP.market.growth = () => growthNow(); // tests: the Border Growth check (cities, verdicts, base)
  PP.market.cellAt = cellAt;
  PP.market.territoryOfArea = () => terr();
  PP.market.area = () => area();
  PP.market.orderFree = keys => orderFree(keys);
  PP.market.tapCity = (c, r) => { tapCity(c, r); PP.app.commit(); };
  PP.market.selectCity = (c, r, rad) => { const x = selectCity(c, r, rad); PP.app.commit(); return x; };
  PP.market.unselectCity = (c, r) => { unselectCity(c, r); PP.app.commit(); };
  PP.market.editBorder = (c, r, want) => { const x = editBorder(c, r, want == null ? null : want); PP.app.commit(); return x; };
  PP.market.setBorders = on => { ui.borders = !!on; PP.app.refresh(); };
  PP.market.setStep = s => { ui.step = s; ui.only = null; PP.app.refresh(); };
  PP.market.setBrush = b => { ui.brush = b; PP.app.refresh(); };
  PP.market.paint = (c, r, id, on) => { applyBrush(c, r, id, on !== false); PP.app.commit(); };
  PP.market.setOpts = o => { Object.assign(M().opts, o); PP.app.commit(); };
  PP.market.fitPlan = () => fitPlan();
  PP.market.ely = () => ({ dec: elyDec && { sig: elyDec.sig.length, by: elyDec.res && elyDec.res.by.map(b => b.c + "/" + b.r + ":" + b.inc) }, free: elyFreeSig().length, cur: planSig().length }); // tests
  PP.market.roi = () => { const p = curPlan(planResult()); return p ? [...roiMap(p).map].map(([k, e]) => Object.assign({ k }, e)) : null; }; // tests
  PP.market.setGrow = (c, r, n) => { const sc = M().cities.find(x => x.c === c && x.r === r); if (!sc) return false; sc.rad = 1; if (n) sc.grow = n; else delete sc.grow; M().touched = true; PP.app.commit(); return true; }; // tests
})((typeof window !== 'undefined' ? window : globalThis).PP);
