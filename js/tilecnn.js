// Polytopia Planner – tile detector v2 (Dec 2026): a small neural network (MobileNetV3-small, multi-task)
// that looks at each tile of the screenshot. Trained (PyTorch, outside this repo) on the labelled tiles of the
// training screenshots + the user contributions (5-fold check by screenshot: land terrain 97 % right vs 88 % for the
// random forests in js/tilemodel.js). Runs fully in the browser (ONNX Runtime Web, vendor/onnxruntime), no upload.
// All tiles of a screenshot + grid are classified once, in the background (the app shows "Recognising tiles…").
// PP.tilecnn.lookup(P, g, sig) → Map("c,r" → { ter: Float32Array(8), res: Float32Array(5), bld: Float32Array(10) })
//   | null (not ready yet – the run is started, onDone is called when it is finished) | false (not available)
window.PP = window.PP || {};
(function (PP) {
  'use strict';
  const TER = ['field', 'forest', 'mountain', 'water', 'city', 'village', 'cloud', 'edge'];
  const RES = ['fruit', 'crop', 'metal', 'animal', 'fish'];
  const BLD = ['none', 'lumber', 'farm', 'mine', 'sawmill', 'windmill', 'forge', 'market', 'monument', 'ruin'];
  const R = 128, S = 112, BATCH = 32, SCALE = 0.91;
  const base = (document.currentScript && document.currentScript.src || '').replace(/js\/tilecnn\.js.*$/, '');
  let session = null, loading = null, failed = false, job = null, done = { sig: '', src: null, map: null };
  const listeners = new Set();

  function loadScript(src) {
    return new Promise((ok, no) => { const s = document.createElement('script'); s.src = src; s.onload = ok; s.onerror = no; document.head.appendChild(s); });
  }
  function init() {
    if (loading) return loading;
    const t0 = performance.now();
    loading = (async () => {
      if (!window.ort) await loadScript(base + 'vendor/onnxruntime/ort.wasm.min.js');
      const ort = window.ort;
      // .mjs renamed to .mjs.js: the server sends .js as JavaScript (module scripts are refused with any other type)
      ort.env.wasm.wasmPaths = { mjs: base + 'vendor/onnxruntime/ort-wasm-simd-threaded.mjs.js', wasm: base + 'vendor/onnxruntime/ort-wasm-simd-threaded.wasm' };
      ort.env.wasm.proxy = true;                     // inference in a web worker – the page stays smooth
      ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 1) : 1;
      session = await ort.InferenceSession.create(base + 'js/tilecnn.onnx?v=4', { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
      PP.tilecnn.stats.loadMs = Math.round(performance.now() - t0);
      return session;
    })().catch(e => { console.warn('tilecnn: not available', e); failed = true; session = null; notify(); });
    return loading;
  }

  // tile crop like crops2.py: box (x − .75w, y − 1.15w, x + .75w, y + .35w) rounded, black outside the picture,
  // resized to 128 px; then the centre 91 % resampled to 112 px (like prep() in train3.py, bilinear, align_corners off)
  let cv = null, cx = null;
  const MAP = new Float32Array(S * 2); // source coordinate of each output pixel (same for x and y)
  for (let i = 0; i < S; i++) MAP[i] = ((SCALE * ((2 * i + 1) / S - 1) + 1) * R - 1) / 2;
  function cropInto(img, x, y, w, out, o) {
    if (!cv) { cv = document.createElement('canvas'); cv.width = R; cv.height = R; cx = cv.getContext('2d', { willReadFrequently: true }); }
    const x0 = Math.round(x - .75 * w), y0 = Math.round(y - 1.15 * w), x1 = Math.round(x + .75 * w), y1 = Math.round(y + .35 * w);
    cx.imageSmoothingEnabled = true; cx.imageSmoothingQuality = 'high';
    cx.fillStyle = '#000'; cx.fillRect(0, 0, R, R);
    const W = img.naturalWidth, H = img.naturalHeight, sx = R / (x1 - x0), sy = R / (y1 - y0);
    const a0 = Math.max(0, x0), b0 = Math.max(0, y0), a1 = Math.min(W, x1), b1 = Math.min(H, y1);
    if (a1 > a0 && b1 > b0) cx.drawImage(img, a0, b0, a1 - a0, b1 - b0, (a0 - x0) * sx, (b0 - y0) * sy, (a1 - a0) * sx, (b1 - b0) * sy);
    const d = cx.getImageData(0, 0, R, R).data, PL = S * S;
    for (let j = 0; j < S; j++) {
      const fy = MAP[j], y_0 = Math.floor(fy), wy = fy - y_0, ya = Math.max(0, Math.min(R - 1, y_0)), yb = Math.max(0, Math.min(R - 1, y_0 + 1));
      for (let i = 0; i < S; i++) {
        const fx = MAP[i], x_0 = Math.floor(fx), wx = fx - x_0, xa = Math.max(0, Math.min(R - 1, x_0)), xb = Math.max(0, Math.min(R - 1, x_0 + 1));
        const p00 = (ya * R + xa) * 4, p01 = (ya * R + xb) * 4, p10 = (yb * R + xa) * 4, p11 = (yb * R + xb) * 4, q = o + j * S + i;
        for (let ch = 0; ch < 3; ch++) {
          const v = (d[p00 + ch] * (1 - wx) + d[p01 + ch] * wx) * (1 - wy) + (d[p10 + ch] * (1 - wx) + d[p11 + ch] * wx) * wy;
          out[q + ch * PL] = v / 255;
        }
      }
    }
  }

  // every grid tile whose centre lies on the screenshot
  function gridTiles(P, g) {
    const det = g.ux * g.vy - g.uy * g.vx; if (!det) return [];
    const inv = (x, y) => { x -= g.ox; y -= g.oy; return [(x * g.vy - y * g.vx) / det, (y * g.ux - x * g.uy) / det]; };
    const cs = [[0, 0], [P.w, 0], [0, P.h], [P.w, P.h]].map(p => inv(p[0], p[1]));
    const c0 = Math.floor(Math.min(...cs.map(q => q[0]))), c1 = Math.ceil(Math.max(...cs.map(q => q[0])));
    const r0 = Math.floor(Math.min(...cs.map(q => q[1]))), r1 = Math.ceil(Math.max(...cs.map(q => q[1])));
    const out = [];
    for (let c = c0; c <= c1; c++) for (let r = r0; r <= r1; r++) {
      const x = g.ox + c * g.ux + r * g.vx, y = g.oy + c * g.uy + r * g.vy;
      if (x >= 0 && y >= 0 && x < P.w && y < P.h) out.push({ c, r, x, y });
    }
    return out.length > 4000 ? [] : out; // a grid that small is not a real grid
  }

  // a short break for the page between batches (setTimeout is slowed to 1 s in background tabs, a MessageChannel is not)
  const yieldNow = () => new Promise(ok => { const ch = new MessageChannel(); ch.port1.onmessage = () => ok(); ch.port2.postMessage(0); });
  // a tile whose whole crop is black space (≥ 98 % of 13 × 13 samples dark or off the picture) needs no network: on
  // 10,760 labelled tiles no visible tile is that dark (the few labelled ones lie off the screenshot); ~28 % of all tiles
  function blackSpace(P, x, y, w) {
    const d = P.data; let dark = 0;
    for (let j = 0; j < 13; j++) for (let i = 0; i < 13; i++) {
      const px = Math.round(x - .75 * w + 1.5 * w * (i + .5) / 13), py = Math.round(y - 1.15 * w + 1.5 * w * (j + .5) / 13);
      if (px < 0 || py < 0 || px >= P.w || py >= P.h) { dark++; continue; }
      const o = (py * P.w + px) * 4; if (d[o] < 40 && d[o + 1] < 40 && d[o + 2] < 40) dark++;
    }
    return dark >= 166;
  }
  const SPACE = { ter: Float32Array.from([0, 0, 0, 0, 0, 0, 0, 1]), res: new Float32Array(5), bld: Float32Array.from([1, 0, 0, 0, 0, 0, 0, 0, 0, 0]), space: true };
  async function run(P, g, sig) {
    const my = { sig, src: P.src }; job = my;
    const t0 = performance.now();
    await init(); if (!session || job !== my) return;
    const all = gridTiles(P, g), w = Math.hypot(g.ux - g.vx, g.uy - g.vy), map = new Map();
    const tiles = all.filter(t => { if (!P.data || !blackSpace(P, t.x, t.y, w)) return true; map.set(t.c + ',' + t.r, SPACE); return false; });
    const ort = window.ort, PL = 3 * S * S;
    for (let k = 0; k < tiles.length; k += BATCH) {
      if (job !== my) return;                        // a newer screenshot / grid came in
      const part = tiles.slice(k, k + BATCH), buf = new Float32Array(part.length * PL);
      const ta = performance.now(); part.forEach((t, j) => cropInto(P.src, t.x, t.y, w, buf, j * PL));
      const tb = performance.now(); const o = await session.run({ x: new ort.Tensor('float32', buf, [part.length, 3, S, S]) });
      PP.tilecnn.stats.cropMs = (PP.tilecnn.stats.cropMs || 0) + tb - ta; PP.tilecnn.stats.netMs = (PP.tilecnn.stats.netMs || 0) + performance.now() - tb;
      part.forEach((t, j) => map.set(t.c + ',' + t.r, {
        ter: o.ter.data.slice(j * 8, j * 8 + 8), res: o.res.data.slice(j * 5, j * 5 + 5), bld: o.bld.data.slice(j * 10, j * 10 + 10)
      }));
      await yieldNow();                              // keep the page responsive
    }
    if (job !== my) return;
    job = null; done = { sig, src: P.src, map };
    PP.tilecnn.stats.tiles = all.length; PP.tilecnn.stats.net = tiles.length; PP.tilecnn.stats.runMs = Math.round(performance.now() - t0);
    notify();
  }
  const notify = () => listeners.forEach(f => { try { f(); } catch (e) { console.warn(e); } });

  function lookup(P, g, sig) {
    if (failed || !PP.tilecnn.enabled) return false;
    if (done.sig === sig && done.src === P.src) return done.map;
    if (!job || job.sig !== sig || job.src !== P.src) {
      run(P, g, sig).catch(e => { console.warn('tilecnn run failed', e); job = null; failed = true; notify(); });
      setTimeout(notify, 0);                         // the app shows "Recognising tiles…" now
    }
    return null;
  }

  // the results for the board as it is now (PP.state.grid + the screenshot) – same contract as lookup()
  function current() {
    const g = PP.state && PP.state.grid, P = PP.state && PP.state.board === 'image' && PP.board && PP.board.pixels ? PP.board.pixels() : null;
    if (!g || !P) return false;
    return lookup(P, g, [P.w, P.h, g.ox, g.oy, g.ux, g.uy, g.vx, g.vy].map(v => (+v).toFixed(2)).join(','));
  }

  PP.tilecnn = {
    TER, RES, BLD, lookup, current, init, stats: {},
    onDone(f) { listeners.add(f); },
    get busy() { return !!job; },
    get failed() { return failed; },
    // ?cnn=0 in the address turns it off (compare with the old model)
    enabled: !/[?&]cnn=0\b/.test(location.search)
  };
})(window.PP);
