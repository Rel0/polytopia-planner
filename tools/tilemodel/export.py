#!/usr/bin/env python3
# Trains the tile models and writes js/tilemodel-data.js (PP.TILE_MODEL, v2):
#   terrain  field / forest / mountain / water / city (villages too) / cloud / outside
#   field    resource on a field: none / crop / fruit (v3: tile features + feat.crop_features)
#   mountain resource on a mountain: none / metal
# Data (screenshots + labels) is NOT in the repo – see README.md.
# usage: python3 tools/tilemodel/export.py <dataset.json> [out.js]
#   dataset.json: [{ "img": path, "w": tile width, "x": …, "y": …, "label": "field+crop+unit" }, …]
import sys, json, os, numpy as np
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from feat import all_features, crop_features
from PIL import Image
from sklearn.ensemble import RandomForestClassifier

TERR = {'field': 'field', 'forest': 'forest', 'mountain': 'mountain', 'water': 'water', 'city': 'city', 'village': 'city',
        'cloud': 'cloud', 'edge': 'outside', 'space': 'outside', 'outside': 'outside', 'farm': 'field'}

def load(items):
    cache, X, T, RES, CF, BLD = {}, [], [], [], [], []
    for it in items:
        parts = it['label'].split('+'); ter = TERR.get(parts[0])
        if not ter: continue
        if it['img'] not in cache: cache[it['img']] = np.asarray(Image.open(it['img']).convert('RGB')).astype(np.float32)
        X.append(all_features(cache[it['img']], it['x'], it['y'], it['w'])); T.append(ter)
        CF.append(crop_features(cache[it['img']].astype(np.uint8), it['x'], it['y'], it['w']) if ter == 'field' else [0.0] * 14)
        RES.append('crop' if 'crop' in parts else 'fruit' if 'fruit' in parts else 'metal' if 'metal' in parts or 'ore' in parts else 'none')
        BLD.append('farm' if 'farm' in parts[1:] else 'lumber' if 'lumber' in parts[1:] else 'mine' if 'mine' in parts[1:] else 'none')
    load.bld = np.array(BLD)
    return np.array(X), np.array(T), np.array(RES), np.array(CF)

def export(m):
    # compact: f = feature per node (-1 = leaf), t = threshold, r = right child (left child is always the next node),
    # v = class probabilities of the leaves in node order, in whole percent
    trees = []
    for e in m.estimators_:
        t = e.tree_; val = t.value[:, 0, :]; val = val / val.sum(1, keepdims=True)
        assert all(t.children_left[i] == i + 1 for i in range(t.node_count) if t.feature[i] >= 0)
        leaf = [i for i in range(t.node_count) if t.feature[i] < 0]
        trees.append({'f': [int(v) if v >= 0 else -1 for v in t.feature],
                      't': [float('%.4g' % v) if t.feature[i] >= 0 else 0 for i, v in enumerate(t.threshold)],
                      'r': [int(v) if t.feature[i] >= 0 else 0 for i, v in enumerate(t.children_right)],
                      'v': [int(round(p * 100)) for i in leaf for p in val[i]]})
    return {'classes': [str(c) for c in m.classes_], 'trees': trees}

def rf(n, depth): return RandomForestClassifier(n_estimators=n, max_depth=depth, min_samples_leaf=2, class_weight='balanced', random_state=0)

if __name__ == '__main__':
    items = json.load(open(sys.argv[1])); out = sys.argv[2] if len(sys.argv) > 2 else 'js/tilemodel-data.js'
    X, T, RES, CF = load(items)
    terrain = rf(100, 14).fit(X, T)
    # contributed screenshots (src 'contrib:…'): people mark the resources they care about, not every one, so a
    # contributed field / mountain without a mark is not a sure 'none' – only their resource marks are used there
    contrib = np.array([str(i.get('src', '')).startswith('contrib:') for i in items if TERR.get(i['label'].split('+')[0])])
    # v6 (Dec 2026): a contributed field marked empty IS used, with half weight – without them the fruit model fired on
    # empty dark-green fields, under units and name plates. On 70 new screenshots (7 folds): fruit at 0.5 195 of 313
    # found / 48 false alarms (v5 at 0.7: 156 / 69), crop at 0.55 112 of 188 / 15 (v5 at 0.6: 109 / 22)
    fm = (T == 'field') & np.isin(RES, ['none', 'crop', 'fruit'])
    field = RandomForestClassifier(n_estimators=100, max_depth=14, min_samples_leaf=2, class_weight='balanced', random_state=0).fit(
        np.hstack([X, CF])[fm], RES[fm], sample_weight=np.where(contrib[fm] & (RES[fm] == 'none'), 0.5, 1.0))
    mm = (T == 'mountain') & np.isin(RES, ['none', 'metal']) & ~(contrib & (RES == 'none')); mount = rf(40, 10).fit(X[mm], RES[mm])
    # v4 (Nov 2026): existing buildings – a Farm on a field (tile + crop features), a Lumber Hut in a forest. The app only
    # fills them in when the model is sure (BLD_SURE in js/tilemodel.js): leave-one-screenshot-out on 52 screenshots at
    # 0.5: farms 29 of 52 found (4 of 1201 fields wrong), lumber huts 31 of 52 (0 of 802 forests wrong). Mines: too few.
    B = load.bld
    ff = T == 'field'; farm = rf(150, 12).fit(np.hstack([X, CF])[ff], np.where(B[ff] == 'farm', 'farm', 'none'))
    fo = T == 'forest'; lumber = rf(150, 12).fit(X[fo], np.where(B[fo] == 'lumber', 'lumber', 'none'))
    data = {'version': 4, 'nFeat': int(X.shape[1]), 'fieldFeat': int(X.shape[1] + CF.shape[1]), 'terrain': export(terrain), 'field': export(field), 'mountain': export(mount),
            'farm': export(farm), 'lumber': export(lumber)}
    with open(out, 'w') as f:
        f.write('// Generated by tools/tilemodel/export.py – do not edit. Tile models v7 (random forests; ' +
                f'{len(T)} labelled tiles from {len(set(i["img"] for i in items))} screenshots).\n')
        f.write('window.PP = window.PP || {};\nPP.TILE_MODEL = ' + json.dumps(data, separators=(',', ':')) + ';\n')
    import collections
    print('wrote', out, os.path.getsize(out) // 1024, 'KB;', dict(collections.Counter(T)), 'field res', dict(collections.Counter(RES[fm])), 'mountain res', dict(collections.Counter(RES[mm])))
