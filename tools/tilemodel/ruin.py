# ruin detector: template matching (NCC) on gray / saturation / gradient, sampled like js/ruinmodel.js
import json, numpy as np, collections, pickle, os, sys
from PIL import Image
PS, SUB = 32, 2
SH = [(dx, dy) for dy in (-.08, -.04, 0, .04, .08) for dx in (-.08, -.04, 0, .04, .08)]
def patch(A, x, y, w):  # A: (H, W, 3) uint8 → (PS, PS, 3) float 0..1, point samples averaged SUBxSUB
    n = PS * SUB; u = (np.arange(n) + .5) / n
    X = np.clip(np.trunc(x - .42 * w + u * .84 * w), 0, A.shape[1] - 1).astype(int)
    Y = np.clip(np.trunc(y - .62 * w + u * .84 * w), 0, A.shape[0] - 1).astype(int)
    p = A[Y[:, None], X[None, :]].astype(np.float32) / 255
    return p.reshape(PS, SUB, PS, SUB, 3).mean((1, 3))
def chans(p):
    r, g, b = p[..., 0], p[..., 1], p[..., 2]
    gray = .3 * r + .59 * g + .11 * b
    mx, mn = p.max(-1), p.min(-1); sat = (mx - mn) / (mx + 1e-3)
    gx = np.zeros_like(gray); gy = np.zeros_like(gray)
    gx[:, 1:-1] = gray[:, 2:] - gray[:, :-2]; gy[1:-1, :] = gray[2:, :] - gray[:-2, :]
    return np.stack([gray, sat, np.hypot(gx, gy)])
def ncc(a, t):
    a = a - a.mean((-2, -1), keepdims=True); t = t - t.mean((-2, -1), keepdims=True)
    return (a * t).sum((-2, -1)) / (np.sqrt((a * a).sum((-2, -1)) * (t * t).sum((-2, -1))) + 1e-6)
def all_patches(A, x, y, w): return np.stack([chans(patch(A, x + dx * w, y + dy * w, w)) for dx, dy in SH])
def score(PP, t):  # PP: (shifts, 3, PS, PS) → best mean NCC over shifts
    return ncc(PP, t[None]).mean(1).max()
if __name__ == '__main__':
    os.chdir(os.environ.get('PP_WORK', '.'))
    cache = os.environ.get('PP_OUT', '/tmp') + '/pp2.pkl'
    if os.path.exists(cache): P, Y, IMG, TER = pickle.load(open(cache, 'rb'))
    else:
        ds = [t for t in json.load(open('dataset_v7.json')) if not set(t['label'].split('+')) & {'ui', 'skip'}]
        by = collections.defaultdict(list)
        for t in ds: by[t['img']].append(t)
        P, Y, IMG, TER = [], [], [], []
        for path, ts in by.items():
            A = np.asarray(Image.open(path).convert('RGB'))
            for t in ts: P.append(all_patches(A, t['x'], t['y'], t['w']).astype(np.float16)); Y.append('ruin' in t['label'].split('+')); IMG.append(path); TER.append(t['label'].split('+')[0])
        P, Y, IMG, TER = np.stack(P), np.array(Y), np.array(IMG), np.array(TER)
        pickle.dump((P, Y, IMG, TER), open(cache, 'wb'))
    P = P.astype(np.float32); c0 = SH.index((0, 0)); land = TER != 'outside'
    def loio(pos):
        S = np.zeros(len(Y))
        for im in set(IMG):
            te = IMG == im; t = P[pos & ~te, c0].mean(0)
            S[te] = ncc(P[te], t[None, None]).mean(2).max(1)
        return S
    S1 = loio(Y)
    Y2 = Y | ((S1 >= .47) & land)  # unlabelled ruins found in the first round (checked by eye: top 40 all ruins)
    S2 = loio(Y2)
    np.save(os.environ.get('PP_OUT', '/tmp') + '/S2.npy', S2); np.save(os.environ.get('PP_OUT', '/tmp') + '/Y2.npy', Y2)
    print('labelled', Y.sum(), 'pseudo', Y2.sum())
    for th in (.36, .38, .40, .42, .44, .46, .50):
        h = (S2 >= th) & land
        print(f'th {th}: labelled ruins {(h & Y).sum()}/{Y.sum()}  pseudo {(h & Y2).sum()}/{Y2.sum()}  other tiles {(h & ~Y2).sum()}')
    T = P[Y2, c0].mean(0)
    json.dump({'ps': PS, 'sub': SUB, 'shifts': SH, 'n': int(Y2.sum()), 'tmpl': [np.round(T[c].ravel(), 4).tolist() for c in range(3)]}, open(os.environ.get('PP_OUT', '/tmp') + '/tmpl.json', 'w'))
