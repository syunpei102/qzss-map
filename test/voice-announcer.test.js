'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventStore } = require('../public/display-events.js');
const EewDisplay = require('../public/eew-display.js');
const Voice = require('../public/voice-announcer.js');

const DIR = path.join(__dirname, '../public/voice/nemo-4');
const manifest = JSON.parse(fs.readFileSync(path.join(DIR, 'manifest.json')));
const clips = new Map(Object.entries(manifest.clips));

const QUAKE = { report_classification_no: 1, information_type_no: 0, occurrence_time_of_earthquake: '2026-12-25 10:00:00',
  seismic_epicenter: '宮城県沖', seismic_epicenter_raw: 287, depth_of_hypocenter: '40km', depth_of_hypocenter_raw: 40, magnitude: '7.2', magnitude_raw: 72 };
const eew = extra => ({ ...QUAKE, disaster_category_no: 1, eew_forecast_regions: ['宮城', '岩手'],
  seismic_intensity_lower_limit_raw: 7, seismic_intensity_upper_limit_raw: 7, ...extra });
const hypocenter = extra => ({ ...QUAKE, disaster_category_no: 2, ...extra });
const intensity = (values, extra) => ({ report_classification_no: 1, information_type_no: 0, disaster_category_no: 3,
  occurrence_time_of_earthquake: QUAKE.occurrence_time_of_earthquake, seismic_intensities: values, prefectures: ['岩手県', '宮城県', '福島県', '青森県'].slice(0, values.length), ...extra });
const tsunami = (names, code, height, extra) => ({ report_classification_no: 1, information_type_no: 0, disaster_category_no: 5,
  tsunami_warning_code_raw: code, tsunami_warning_code: { 3: '津波警報', 4: '大津波警報', 2: '警報解除' }[code],
  tsunami_forecast_regions: names, tsunami_forecast_regions_raw: names.map(n => 100 + n.length * 7 + n.charCodeAt(0) % 97),
  tsunami_heights: names.map(() => height), ...extra });

// 仮の時計で，再生に1部品1秒かかるものとして動かす．
function lab({ enable = true, secondsPerClip = 1, readDisplayed = false, ready = true } = {}) {
  let now = 1_800_000_000_000, seq = 0;
  const timers = new Map(), said = [];
  const setTimer = (fn, ms) => { const id = ++seq; timers.set(id, { at: now + Math.max(0, ms), fn }); return id; };
  const clearTimer = id => timers.delete(id);
  const player = {
    allowed: ready, ready() { return this.allowed; }, unlock() {}, has: key => clips.has(key),
    heard() { return Math.floor((now - this.startedAt) / 1000 / secondsPerClip); },
    play(keys) { this.startedAt = now; const entry = { keys, done: false }; said.push(entry);
      return new Promise(resolve => { this.resolve = resolve; this.timer = setTimer(() => { entry.done = true; resolve(true); }, keys.length * secondsPerClip * 1000); }); },
    stop() { clearTimer(this.timer); this.resolve?.(false); },
  };
  let announcer;
  const store = new EventStore({ now: () => now, setTimer, clearTimer, onChange: change => announcer?.changed(change) });
  announcer = new Voice.Announcer({ getEvents: () => store.events.values(), player, eewDisplay: EewDisplay, readDisplayed, now: () => now, setTimer, clearTimer, log() {} });
  if (enable) announcer.enable();
  return { store, announcer, said, allow() { player.allowed = true; announcer.schedule(0); }, keys: () => said.map(entry => entry.keys),
    receive: report => store.receive(report),
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        await new Promise(setImmediate);
        const next = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        timers.delete(next[0]); now = Math.max(now, next[1].at); next[1].fn();
      }
      now = end; await new Promise(setImmediate);
    } };
}

test('最初の緊急地震速報は地域・震源・規模・深さ・予想震度を読む', async () => {
  const t = lab(); t.receive(eew()); await t.advance(20000);
  assert.deepEqual(t.keys(), [['chime', 'eew', 'area:宮城', 'caution:岩手', 'epicenter:宮城県沖', 'magnitude:7.2', 'depth:40', 'predicted:5強']]);
});

test('震源と震度が変わったら「情報が更新されました」の後に変わった項目だけを読む', async () => {
  const t = lab(); t.receive(eew()); await t.advance(20000);
  t.receive(eew({ seismic_epicenter: '福島県沖', seismic_epicenter_raw: 289, seismic_intensity_lower_limit_raw: 9, seismic_intensity_upper_limit_raw: 9 }));
  await t.advance(20000);
  assert.deepEqual(t.keys()[1], ['chime', 'updated', 'epicenter:福島県沖', 'predicted:6強']);
  t.receive(eew({ seismic_epicenter: '福島県沖', seismic_epicenter_raw: 289, seismic_intensity_lower_limit_raw: 9, seismic_intensity_upper_limit_raw: 9,
    eew_forecast_regions: ['宮城', '岩手', '福島'] }));
  await t.advance(20000);
  assert.deepEqual(t.keys()[2], ['chime', 'updated', 'caution:福島']);
});

test('緊急地震速報から震源・震度へ進んでも，新しい項目だけを読む', async () => {
  const t = lab(); t.receive(eew()); await t.advance(20000);
  t.receive(hypocenter({ magnitude: '7.4', magnitude_raw: 74 })); await t.advance(20000);
  assert.deepEqual(t.keys()[1], ['chime', 'updated', 'magnitude:7.4']);
  t.receive(intensity(['5弱', '6強'])); await t.advance(20000);
  assert.deepEqual(t.keys()[2], ['chime', 'updated', 'intensity:6強', 'at:6強', 'area:宮城県', 'at:5弱', 'area:岩手県']);
  assert.equal(t.said.length, 3);
});

test('各地の震度は強い順に読み，続報では震度が変わった県だけを読む', async () => {
  const t = lab(); t.receive(intensity(['5弱', '5強', '5弱', '4未満'], { report_time: '10:02' })); await t.advance(30000);
  assert.deepEqual(t.keys()[0], ['chime', 'quake', 'intensity:5強', 'at:5強', 'area:宮城県', 'at:5弱', 'area:岩手県', 'area:福島県']);
  t.receive(intensity(['5弱', '6弱', '5弱', '4'], { report_time: '10:05' })); await t.advance(30000);
  assert.deepEqual(t.keys()[1], ['chime', 'updated', 'intensity:6弱', 'at:6弱', 'area:宮城県', 'at:4', 'area:青森県']);
  t.receive(intensity(['5弱', '6弱', '5弱', '4'], { report_time: '10:05' })); await t.advance(30000);
  assert.equal(t.said.length, 2);
});

test('同じ発表が県を分けて届いても，まとめて1回で読み，最大震度を下げない', async () => {
  const t = lab(); const first = intensity(['6弱'], { report_time: '10:02', prefectures: ['宮城県'] }), second = intensity(['4'], { report_time: '10:02', prefectures: ['東京都'] });
  t.receive(first); await t.advance(400); t.receive(second); await t.advance(30000);
  for (let i = 0; i < 3; i++) { t.receive(first); await t.advance(3000); t.receive(second); await t.advance(3000); }
  assert.deepEqual(t.keys(), [['chime', 'quake', 'intensity:6弱', 'at:6弱', 'area:宮城県', 'at:4', 'area:東京都']]);
});

test('同じ内容の再受信と再接続では読み直さない', async () => {
  const t = lab(); t.receive(hypocenter()); await t.advance(20000);
  for (let i = 0; i < 5; i++) { t.receive(hypocenter()); await t.advance(5000); }
  t.store.clear(); t.receive({ ...hypocenter(), replay_age_ms: 45000 }); await t.advance(20000);
  assert.equal(t.said.length, 1);
  assert.equal(t.keys()[0][1], 'quake');
});

test('読み上げ中に更新が来たら中断し，新しい内容と，まだ伝えていない項目を読む', async () => {
  const t = lab(); t.receive(eew()); await t.advance(5500); // 注意音・速報・地域2つ・震源まで聞き終えたところ
  t.receive(eew({ magnitude: '7.5' })); await t.advance(200);
  assert.equal(t.said[0].done, false);
  assert.deepEqual(t.keys()[1], ['updated', 'magnitude:7.5', 'depth:40', 'predicted:5強']);
  await t.advance(20000);
  assert.equal(t.said.length, 2); assert.equal(t.said[1].done, true);
});

test('警戒の呼びかけの前に中断したら，更新後も地域から読み直す', async () => {
  const t = lab(); t.receive(eew()); await t.advance(2500);
  t.receive(eew({ eew_forecast_regions: ['宮城', '岩手', '福島'] })); await t.advance(20000);
  assert.deepEqual(t.keys()[1], ['updated', 'area:宮城', 'area:岩手', 'caution:福島', 'epicenter:宮城県沖', 'magnitude:7.2', 'depth:40', 'predicted:5強']);
});

test('同じ内容の再受信や，ほかの地震の続報では中断しない', async () => {
  const t = lab(); t.receive(hypocenter({ occurrence_time_of_earthquake: '2026-12-25 09:00:00' })); await t.advance(10000);
  t.receive(eew()); await t.advance(2000);
  t.receive(eew()); t.receive(hypocenter({ occurrence_time_of_earthquake: '2026-12-25 09:00:00', magnitude: '6.0' })); await t.advance(30000);
  assert.equal(t.said[1].done, true);
  assert.deepEqual(t.keys()[2], ['chime', 'updated', 'magnitude:6.0']);
});

test('津波の読み上げ中に予報区が増えたら，中断して全体を読む', async () => {
  const t = lab(); t.receive(tsunami(['岩手県'], 3, '3m')); await t.advance(4000);
  t.receive(tsunami(['宮城県'], 4, '10m')); await t.advance(30000);
  assert.equal(t.said[0].done, false);
  assert.deepEqual(t.keys()[1], ['updated', 'tsunami-major', 'target', 'area:宮城県', 'height:10m', 'tsunami-warning', 'target', 'area:岩手県', 'height:3m', 'tsunami-evacuate']);
  assert.equal(t.said.length, 2);
});

test('各地の震度を読んでいる途中の更新では，聞き終えた県を繰り返さない', async () => {
  const t = lab(); t.receive(intensity(['5弱', '6弱', '5弱'], { report_time: '10:02' })); await t.advance(1500 + 3500 + 100);
  t.receive(intensity(['5弱', '6弱', '5強'], { report_time: '10:03' })); await t.advance(30000);
  assert.deepEqual(t.keys()[1], ['updated', 'at:5強', 'area:福島県', 'at:5弱', 'area:岩手県']);
});

test('仮定震源要素の規模と深さは読まない', async () => {
  const t = lab(); t.receive(eew({ magnitude: '1.0', magnitude_raw: 10, depth_of_hypocenter: '10km', depth_of_hypocenter_raw: 10 }));
  await t.advance(20000);
  assert.ok(!t.keys()[0].some(key => /^(magnitude|depth)/.test(key)));
});

test('津波は予報区をまとめて読み，更新では変わった予報区だけを読む', async () => {
  const t = lab(); t.receive(tsunami(['岩手県', '宮城県'], 3, '3m')); await t.advance(300); t.receive(tsunami(['福島県'], 3, '3m'));
  await t.advance(30000);
  assert.deepEqual(t.keys(), [['chime', 'tsunami-warning', 'target', 'area:岩手県', 'area:宮城県', 'area:福島県', 'height:3m', 'tsunami-evacuate']]);
  t.receive(tsunami(['宮城県'], 4, '10m')); await t.advance(30000);
  assert.deepEqual(t.keys()[1], ['chime', 'updated', 'tsunami-major', 'target', 'area:宮城県', 'height:10m', 'tsunami-evacuate']);
  t.receive(tsunami(['宮城県'], 4, '10m超')); await t.advance(30000);
  assert.deepEqual(t.keys()[2], ['chime', 'updated', 'target', 'area:宮城県', 'height:10m超']);
  t.receive(tsunami(['岩手県', '福島県'], 2, null)); await t.advance(30000);
  assert.deepEqual(t.keys()[3], ['chime', 'tsunami-cancelled', 'target', 'area:岩手県', 'area:福島県']);
});

test('震央「未設定」や不明は読まず，元の値に戻っても更新として読まない', async () => {
  const t = lab(); t.receive(eew()); await t.advance(20000);
  t.receive(eew({ seismic_epicenter: '未設定(北西太平洋津波情報)', magnitude: '不明', depth_of_hypocenter: '不明' })); await t.advance(10000);
  t.receive(eew()); await t.advance(10000);
  assert.equal(t.said.length, 1);
});

test('同じ津波の電文が途切れず繰り返されても，待ち続けずに読む', async () => {
  const t = lab();
  for (let i = 0; i < 10; i++) { t.receive(tsunami(['岩手県'], 3, '3m')); await t.advance(1000); }
  assert.equal(t.said.length, 1);
});

test('テスト画面でやり直すと，同じ内容でももう一度読む', async () => {
  const t = lab(); t.receive(eew()); await t.advance(20000);
  t.store.clear(); t.announcer.reset(); t.receive(eew()); await t.advance(20000);
  assert.equal(t.said.length, 2); assert.deepEqual(t.keys()[0], t.keys()[1]);
});

test('別の津波は，前の津波と同じ内容でも読む', async () => {
  const t = lab(); t.receive(tsunami(['岩手県'], 3, '3m')); await t.advance(30000);
  await t.advance(5 * 3600000);
  t.receive(tsunami(['岩手県'], 3, '3m')); await t.advance(30000);
  assert.equal(t.said.length, 2); assert.deepEqual(t.keys()[0], t.keys()[1]);
});

test('緊急地震速報は津波の読み上げに割り込み，津波は後で読み直す', async () => {
  const t = lab(); t.receive(tsunami(['岩手県'], 3, '3m')); await t.advance(3000);
  assert.equal(t.said.length, 1); t.receive(eew()); await t.advance(200);
  assert.equal(t.said[0].done, false); assert.equal(t.keys()[1][1], 'eew');
  await t.advance(30000);
  assert.equal(t.keys()[2][1], 'tsunami-warning'); assert.equal(t.said[2].done, true);
});

test('取り消しは，読み上げた情報だけを伝える', async () => {
  const t = lab(); t.receive(eew()); await t.advance(20000);
  t.receive(eew({ information_type_no: 2 })); await t.advance(10000);
  assert.deepEqual(t.keys()[1], ['chime', 'eew-cancelled']);
  t.receive(eew({ occurrence_time_of_earthquake: '2026-12-25 11:00:00', information_type_no: 2 })); await t.advance(10000);
  assert.equal(t.said.length, 2);
});

test('訓練とテストは先に区分を伝える', async () => {
  const a = lab(); a.receive(eew({ report_classification_no: 7 })); await a.advance(20000);
  assert.deepEqual(a.keys()[0].slice(0, 3), ['chime', 'training', 'eew']);
  const b = lab(); b.receive(eew({ is_test_data: true })); await b.advance(20000);
  assert.deepEqual(b.keys()[0].slice(0, 3), ['chime', 'test', 'eew']);
});

test('開く前から出ていた古い情報は読まない', async () => {
  const t = lab({ enable: false }); t.receive(hypocenter()); await t.advance(180000);
  t.announcer.enable(); await t.advance(10000);
  assert.equal(t.said.length, 0);
  t.receive(hypocenter({ magnitude: '7.5', magnitude_raw: 75 })); await t.advance(20000);
  assert.deepEqual(t.keys(), [['chime', 'updated', 'magnitude:7.5']]);
});

test('Jアラートは種別・対象・行動を読む', async () => {
  const t = lab();
  t.receive({ type: 'QzssDcxJAlert', a4_hazard_type: 'Missile attack', ex9_target_area_list_ja: ['北海道', '青森県'], a1_message_type: 'Alert',
    a11_japanese_library_ja: '直ちに命を守るための最善の行動を。' });
  await t.advance(30000);
  assert.deepEqual(t.keys()[0], ['chime', 'jalert', 'hazard:Missile attack', 'target', 'area:北海道', 'area:青森県', 'message:直ちに命を守るための最善の行動を。']);
});

test('音声の部品がすべてあり，震央・津波予報区・規模・深さ・震度を欠かさない', () => {
  for (const [key, file] of clips) assert.ok(fs.statSync(path.join(DIR, file)).size > 400, key);
  assert.equal(fs.readdirSync(DIR).filter(name => name.endsWith('.mp3')).length, new Set(clips.values()).size);
  const names = file => JSON.parse(fs.readFileSync(path.join(__dirname, '../public/data', file))).features.map(f => f.properties.name);
  for (const name of names('epicenter_regions.geojson')) assert.ok(clips.has('epicenter:' + name), name);
  for (const name of names('tsunami_regions.geojson')) assert.ok(clips.has('area:' + name), name);
  for (const name of names('prefectures.geojson')) assert.ok(clips.has('area:' + name), name);
  for (let km = 1; km <= 500; km++) {
    const [keys] = [Voice.snapshot({ kind: 'earthquake', phase: 'hypocenter', scope: 'live', report: hypocenter({ depth_of_hypocenter: km + 'km' }) }, EewDisplay)];
    assert.ok(clips.has(keys.depth), keys.depth);
  }
  for (let m = 10; m < 100; m++) assert.ok(clips.has('magnitude:' + (m / 10).toFixed(1)));
  for (const value of ['4未満', '4', '5弱', '5強', '6弱', '6強', '7']) assert.ok(clips.has('intensity:' + value) && clips.has('predicted:' + value) && clips.has('at:' + value));
  for (const key of ['updated', 'eew', 'quake', 'training', 'test', 'jalert']) assert.ok(clips.has(key), key);
});

test('キオスクでは読み込まず，公開サイトでは最初からONで切り替えボタンを置かない', () => {
  const main = fs.readFileSync(path.join(__dirname, '../public/main.js'), 'utf8');
  assert.match(main, /async function initVoiceAnnouncer\(\) \{\n  if \(isKioskDisplay\(\)\) return;/);
  const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
  assert.doesNotMatch(html, /voice-announcer\.js|voice_button/);
});

test('配信では大きめのバッファを使い，鳴り終わってすぐには止めない．サイトでは既定のまま', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const created = [];
  class FakeContext {
    constructor(options) { this.options = options; this.currentTime = 0; this.state = 'running'; this.outputLatency = 0.5; this.suspended = 0; created.push(this); }
    async resume() {} async suspend() { this.suspended++; }
    createBufferSource() { return { connect() {}, start() { queueMicrotask(() => this.onended?.()); }, stop() {} }; }
  }
  const original = globalThis.AudioContext; globalThis.AudioContext = FakeContext;
  t.after(() => { globalThis.AudioContext = original; });
  for (const suspendWhenIdle of [true, false]) {
    const player = new Voice.ClipPlayer({ suspendWhenIdle });
    player.clips = new Map(); player.load = async () => ({ duration: 1 });
    await player.open().catch(() => {});
    const context = created.at(-1);
    assert.equal(await player.play(['test']), true);
    assert.equal(context.suspended, 0);
    t.mock.timers.tick(900); assert.equal(context.suspended, 0);
    t.mock.timers.tick(200); assert.equal(context.suspended, suspendWhenIdle ? 1 : 0);
    assert.deepEqual(context.options, suspendWhenIdle ? { latencyHint: 0.2 } : undefined);
  }
});

test('サイトでは，画面に触れて音が出せるようになったとき，表示中の震源・震度を1回だけ読む', async () => {
  const t = lab({ ready: false, readDisplayed: true }); t.receive(hypocenter()); await t.advance(420000);
  assert.deepEqual(t.keys(), []);
  t.allow(); await t.advance(20000);
  assert.deepEqual(t.keys(), [['chime', 'quake', 'epicenter:宮城県沖', 'magnitude:7.2', 'depth:40']]);
  t.receive(hypocenter()); t.allow(); await t.advance(20000);
  assert.equal(t.said.length, 1);
});

test('サイトでも，古い緊急地震速報は読まない．配信では古い震源も読まない', async () => {
  const site = lab({ ready: false, readDisplayed: true }); site.receive(eew()); await site.advance(130000);
  assert.ok([...site.store.events.values()].length, '速報がまだ表示中であること');
  site.allow(); await site.advance(20000); assert.deepEqual(site.keys(), []);
  const stream = lab({ ready: false }); stream.receive(hypocenter()); await stream.advance(420000);
  stream.allow(); await stream.advance(20000); assert.deepEqual(stream.keys(), []);
});

test('地震のお知らせ文を最後に読み，続報では変わった文だけを読む', async () => {
  const t = lab(), calm = 'この地震による津波の心配はありません。', watch = '今後の情報に注意してください。';
  t.receive(hypocenter({ notifications_on_disaster_prevention: [calm] })); await t.advance(30000);
  assert.deepEqual(t.keys()[0], ['chime', 'quake', 'epicenter:宮城県沖', 'magnitude:7.2', 'depth:40', 'notice:' + calm]);
  t.receive(intensity(['4'], { notifications_on_disaster_prevention: [calm] })); await t.advance(30000);
  assert.ok(!t.keys()[1].includes('notice:' + calm), '同じ文は読み直さない');
  t.receive(intensity(['4'], { notifications_on_disaster_prevention: [calm, watch] })); await t.advance(30000);
  assert.deepEqual(t.keys()[2], ['chime', 'updated', 'notice:' + watch]);
});

test('緊急地震速報では，警戒の呼びかけを二重に読まない．「なし」や未知の文は読まない', async () => {
  const t = lab(); t.receive(eew({ notifications_on_disaster_prevention: ['強い揺れに警戒してください。', 'なし', '未知の文'] })); await t.advance(30000);
  assert.deepEqual(t.keys(), [['chime', 'eew', 'area:宮城', 'caution:岩手', 'epicenter:宮城県沖', 'magnitude:7.2', 'depth:40', 'predicted:5強']]);
});

test('お知らせ文の途中で更新されたら，聞き終えていない文も読む', async () => {
  const t = lab(), a = 'この地震による津波の心配はありません。', b = '今後の情報に注意してください。';
  t.receive(hypocenter({ notifications_on_disaster_prevention: [a, b] }));
  for (let i = 0; i < 100 && !t.said.length; i++) await t.advance(100);
  assert.equal(t.keys()[0].length, 7);
  await t.advance(5200); // 更新は1.5秒待ってから割り込むので，b を読んでいる途中になる
  t.receive(hypocenter({ magnitude: '7.4', magnitude_raw: 74, notifications_on_disaster_prevention: [a, b] })); await t.advance(30000);
  assert.deepEqual(t.keys()[1], ['updated', 'magnitude:7.4', 'notice:' + b]);
});
