const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { NativeMap } = require('../public/native-map.js');
const source = fs.readFileSync(require.resolve('../public/main.js'), 'utf8');
function camera() {
  const box = [138, 35, 141, 37];
  const context = { JAPAN_MAINLAND_OVERVIEW_BOUNDS: [129, 31, 146, 45.5],
    JAPAN_VICINITY_BOUNDS: [100, 15, 170, 55],
    prefectureFeaturesById: new Map([[13, { geometry: box }]]), tsunamiFeaturesByCode: new Map([[1, { geometry: box }]]),
    mainLandBounds: x => x, geometryBounds: x => x, isMobileLayout: () => false,
    nearestCoastPoint: () => ({ point: [140, 35] }),
    unionBounds: boxes => [Math.min(...boxes.map(x => x[0])), Math.min(...boxes.map(x => x[1])),
      Math.max(...boxes.map(x => x[2])), Math.max(...boxes.map(x => x[3]))] };
  const distant = source.indexOf('function isDistantHypocenter(');
  vm.runInNewContext(source.slice(distant, source.indexOf('function clampBoundsToJapanVicinity(', distant)), context);
  const start = source.indexOf('function earthquakeDisplayBounds(');
  vm.runInNewContext(source.slice(start, source.indexOf('// 最新の地震・津波1件', start)), context);
  return r => JSON.parse(JSON.stringify(context.earthquakeDisplayBounds(r)));
}
const event = (lon, lat, category = 1) => ({ disasterCategoryNo: category,
  geo: { hypocenter: { lon, lat }, prefectures: [{ id: 13 }], tsunami: [] } });
test('EEW includes a distant deep-earthquake origin and the entire warning region', () => {
  assert.deepEqual(camera()(event(140, 27.5)), [138, 27.5, 141, 37]);
  assert.deepEqual(camera()(event(150.84, 46.48)), [138, 35, 150.84, 46.48]);
});
test('EEW uses the same geometry for training and includes Japan-vicinity boundary origins', () => {
  for (const [lon, lat] of [[100, 15], [170, 55]]) {
    const r = { ...event(lon, lat), isTraining: true };
    assert.deepEqual(camera()(r), [Math.min(138, lon), Math.min(35, lat), Math.max(141, lon), Math.max(37, lat)]);
  }
});
test('distant origins fit alongside the entire affected region', () => {
  assert.deepEqual(camera()(event(180, 40)), [138, 35, 180, 40]);
  assert.deepEqual(camera()(event(140, 60)), [138, 35, 141, 60]);
});

test('an overseas origin without affected areas fits with mainland Japan', () => {
  const r = event(-72, -33, 2);
  r.geo.prefectures = [];
  assert.deepEqual(camera()(r), [-72, -33, 146, 45.5]);
});
test('missing coordinates fit warning regions and origin-only reports still include the coast', () => {
  const r = event(140, 27.5); r.geo.hypocenter = null;
  assert.deepEqual(camera()(r), [138, 35, 141, 37]);
  const originOnly = event(140, 27.5); originOnly.geo.prefectures = [];
  assert.deepEqual(camera()(originOnly), [140, 27.5, 140, 35]);
});

test('EEW merged into an earlier hypocenter report still includes its origin', () => {
  const r = event(140, 27.5, 2);
  r.earthquakeFill = { phase: 'eew', cameraBounds: [138, 35, 141, 37] };
  assert.deepEqual(camera()(r), [138, 27.5, 141, 37]);
  r.earthquakeFill.phase = 'observed';
  assert.deepEqual(camera()(r), [138, 27.5, 141, 37]);
});

test('tsunami coasts take priority over a far epicenter but keep a nearby one', () => {
  const tsunami = (lon, lat) => ({ disasterCategoryNo: 5,
    geo: { hypocenter: { lon, lat }, prefectures: [], tsunami: [{ code: 1 }] } });
  for (const [lon, lat] of [[-72, -36], [160, 52.9], [121.6, 23.8]]) {
    assert.deepEqual(camera()(tsunami(lon, lat)), [138, 35, 141, 37]);
  }
  assert.deepEqual(camera()(tsunami(143.5, 38.3)), [138, 35, 143.5, 38.3]);
});

test('overseas autofocus keeps the epicenter and Japan within mobile panel padding', () => {
  const map = Object.assign(Object.create(NativeMap.prototype), {
    width: 320, height: 640, minZoom: -2, maxZoom: 9,
    getContainer: () => ({ clientWidth: 320, clientHeight: 640 }),
    jumpTo(view) { Object.assign(this, view); },
  });
  const padding = { top: 176, right: 44, bottom: 44, left: 44 };
  const context = { map, getMapCameraPadding: () => padding };
  const start = source.indexOf('const JAPAN_VICINITY_BOUNDS');
  const end = source.indexOf('// 震源(✕)アイコン', start);
  vm.runInNewContext('let lastCameraFit;\n' + source.slice(start, end), context);
  const r = event(-72, -33, 2);
  r.geo.prefectures = [];
  context.flyToBounds(camera()(r), 24, null, false, context.isDistantHypocenter(r.geo.hypocenter));
  for (const coordinates of [[-72, -33], [129, 31], [146, 45.5]]) {
    const { x, y } = map.project(coordinates);
    assert(x >= padding.left && x <= map.width - padding.right);
    assert(y >= padding.top && y <= map.height - padding.bottom);
  }
});
