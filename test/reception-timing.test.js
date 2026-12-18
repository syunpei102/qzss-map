'use strict';
const { test } = require('node:test'), a = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto'), { fork } = require('node:child_process');
const T = require('../ops/reception-timing');

const JST = s => Date.parse(s + '+09:00');
// 2026-12-18 北海道東方沖の地震で，監視が実際に記録した最初の受信(サーバー処理時間込み)．
const ours = [
  ['2026-12-18T21:55:38.337', 84.248, { type: 'QzssDcReportJmaEarthquakeEarlyWarning', disaster_category: '緊急地震速報', information_type: '発表', report_time: '2026-12-18T12:55:00', disaster_category_no: 1 }],
  ['2026-12-18T21:59:14.130', 1.088, { type: 'QzssDcReportJmaHypocenter', disaster_category: '震源', information_type: '発表', report_time: '2026-12-18T12:58:00', disaster_category_no: 2 }],
  ['2026-12-18T22:00:38.037', 3.151, { type: 'QzssDcReportJmaSeismicIntensity', disaster_category: '震度', information_type: '発表', report_time: '2026-12-18T12:59:00', disaster_category_no: 3 }],
  ['2026-12-18T22:04:17.989', 3.611, { type: 'QzssDcReportJmaNorthwestPacificTsunami', disaster_category: '北西太平洋津波', information_type: '発表', report_time: '2026-12-18T13:03:00', disaster_category_no: 6 }],
  ['2026-12-18T22:04:50.428', 0.735, { type: 'QzssDcReportJmaHypocenter', disaster_category: '震源', information_type: '発表', report_time: '2026-12-18T13:03:00', disaster_category_no: 2 }],
];
const rows = ours.map(([at, server, report], i) => ({ at: JST(at), source: 'oracle', key: 'k' + i,
  report: { ...report, client_timestamps: { schema_version: 2, receiver_decode_ms: 3, server_processing_ms: server } } }));
const tweet = (id, text) => ({ id_str: id, text, user: { screen_name: 'DisasterRept_QZ' } });
const tweets = [
  tweet('2133910013982953514', '災危通報(震度)(発表)\n18日 21時55分ころ、地震がありました。\n発表時刻：2026年12月18日21時59分'),
  tweet('2133911118192300066', '災危通報(震源)(発表)\n18日 21時54分ころ、地震がありました。\n発表時刻：2026年12月18日22時3分'),
  tweet('2133911120163553699', '災危通報(北西太平洋津波)(発表)\n北西太平洋津波情報を発表しました。\n発表時刻：2026年12月18日22時3分'),
  tweet('2133912699130220836', '災危通報(震源)(発表)\n18日 21時55分ころ、地震がありました。\n発表時刻：2026年12月18日22時10分'),
];

test('post IDs carry the X post time to the millisecond', () => {
  a.equal(new Date(T.snowflakeTime('2133910013982953514') + 9 * 3600000).toISOString(), '2026-12-18T21:59:28.121Z');
  a.equal(T.snowflakeTime('not-an-id'), null);
});

test('post text gives the category and JST issue minute', () => {
  a.deepEqual(T.parsePostText(tweets[1].text), { category: '震源', informationType: '発表', reportTime: '2026-12-18T22:03' });
  a.equal(T.normalizePost({ ...tweets[0], user: { screen_name: 'someone_else' } }), null);
});

test('only URLs of the comparison account are accepted', () => {
  a.deepEqual(T.extractPostIds('https://x.com/DisasterRept_QZ/status/2133910013982953514?s=20\nhttps://x.com/other/status/2133911118192300066\n2133911120163553699'),
    ['2133910013982953514', '2133911120163553699']);
});

test('first receptions are matched to X posts by category and issue minute', () => {
  const receptions = T.firstReceptions([...rows, { ...rows[2], at: rows[2].at + 30000 }, { at: 1, source: 'oracle', key: 'hb', report: { type: 'Heartbeat' } }]);
  a.equal(receptions.length, 5, 'repeats and heartbeats are not first receptions');
  const { rows: matched, unmatchedPosts } = T.match(receptions, tweets.map(T.normalizePost));
  const diff = Object.fromEntries(matched.filter(r => r.post).map(r => [r.summary.disaster_category + r.reportTime.slice(11), Math.round(r.differenceMs / 100) / 10]));
  a.deepEqual(diff, { '震度21:59': 69.9, '北西太平洋津波22:03': 26.1, '震源22:03': 59 });
  a.deepEqual(unmatchedPosts.map(p => p.reportTime), ['2026-12-18T22:10'], 'the 22:10 update never reached the map');
  const summary = T.summarize(matched);
  a.equal(summary.differenceMs.median, matched.find(r => r.summary.disaster_category === '震源' && r.post).differenceMs);
  a.equal(summary.slotAlignment.share, 1, 'all type-43 arrivals sit in one 1.5 s window of the 4 s slot');
});

test('the reception page is admin-only and stores X posts with CSRF protection', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qzss-reception-'));
  fs.mkdirSync(path.join(root, 'reports'));
  fs.writeFileSync(path.join(root, 'reports/2026-12-18.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  const child = fork(path.join(__dirname, '../ops/server.js'), [], { env: { ...process.env, OPS_DATA: root, OPS_CAPTURE: 'false', OPS_PORT: '0', OPS_USER: 'review',
    OPS_PASSWORD_SHA256: crypto.createHash('sha256').update('test-only').digest('hex'), OPS_PUBLIC_DIR: path.join(__dirname, '../public') }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  try {
    const port = await new Promise((resolve, reject) => { const t = setTimeout(() => reject(Error('timeout')), 10000); child.once('message', m => { clearTimeout(t); resolve(m.port); }); child.once('exit', () => reject(Error('server failed'))); });
    const base = 'http://127.0.0.1:' + port, auth = { Authorization: 'Basic ' + Buffer.from('review:test-only').toString('base64') };
    a.equal((await fetch(base + '/manage/reception')).status, 401);
    a.equal((await fetch(base + '/api/reception-timing?day=2026-12-18')).status, 401);
    a.equal((await fetch(base + '/manage/reception', { headers: auth })).status, 200);
    a.equal((await fetch(base + '/api/reception-timing?day=2026-02-31', { headers: auth })).status, 400);
    const data = await (await fetch(base + '/api/reception-timing?day=2026-12-18', { headers: auth })).json();
    a.equal(data.rows.length, 5);
    a.deepEqual(data.files, ['2026-12-18']);
    const post = body => fetch(base + '/api/reception-timing/x-posts', { method: 'POST', headers: { ...auth, 'content-type': 'application/json', origin: base, ...body.headers }, body: JSON.stringify({ text: 'x' }) });
    a.equal((await post({ headers: {} })).status, 403, 'missing CSRF token');
    a.equal((await post({ headers: { 'x-qzss-csrf': data.csrfToken, origin: 'https://evil.example' } })).status, 403);
    const ok = await (await post({ headers: { 'x-qzss-csrf': data.csrfToken } })).json();
    a.deepEqual(ok.results, [], 'no post URL in the text, so nothing is fetched');
  } finally { child.kill(); }
});

test('adding posts stores the fetched text once', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qzss-xposts-'));
  const store = new T.XPosts(root);
  let calls = 0;
  const fakeFetch = async url => { calls++; const id = new URL(url).searchParams.get('id'); return { ok: true, json: async () => tweets.find(t => t.id_str === id) }; };
  const first = await store.addFromText('https://x.com/DisasterRept_QZ/status/2133910013982953514', fakeFetch);
  a.deepEqual(first.map(r => r.status), ['added']);
  const again = await store.addFromText('https://twitter.com/DisasterRept_QZ/status/2133910013982953514', fakeFetch);
  a.deepEqual(again.map(r => r.status), ['exists']);
  a.equal(calls, 1);
  a.equal(new T.XPosts(root).forDay('2026-12-18').length, 1, 'persisted across restarts');
  const failed = await store.addFromText('2133911118192300066', async () => ({ ok: false, status: 429 }));
  a.deepEqual(failed, [{ id: '2133911118192300066', status: 'failed', reason: 'HTTP 429' }]);
});

test('the earlier latency stamp of the same message corrects old journal times', () => {
  const row = { at: JST('2026-12-18T21:57:16.360'), source: 'oracle', key: 'int', report: { type: 'QzssDcReportJmaSeismicIntensity', disaster_category: '震度', report_time: '2026-12-18T12:56:00',
    client_timestamps: { schema_version: 2, receiver_decode_ms: 3.042, server_processing_ms: 2.769 } } };
  const latency = [{ recordedAt: JST('2026-12-18T21:57:14.449'), receiverDecodeMs: 3.042, serverProcessingMs: 2.769, reportSummary: { type: 'QzssDcReportJmaSeismicIntensity' } },
    { recordedAt: JST('2026-12-18T21:57:13.000'), receiverDecodeMs: 9, serverProcessingMs: 2.769, reportSummary: { type: 'QzssDcReportJmaSeismicIntensity' } }];
  const [first] = T.firstReceptions([row], latency);
  a.equal(first.observedAt, JST('2026-12-18T21:57:14.449'));
  a.equal(T.firstReceptions([row])[0].observedAt, row.at);
});

test('the journal keeps the arrival time given by the WebSocket handler', async () => {
  const { Journal } = require('../ops/journal');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qzss-journal-at-'));
  const journal = new Journal(root, () => JST('2026-12-18T21:57:16.360'));
  journal.append('oracle', { type: 'QzssDcReportJmaSeismicIntensity' }, JST('2026-12-18T21:57:14.449'));
  await journal.pending;
  a.equal((await journal.rows('2026-12-18.jsonl'))[0].at, JST('2026-12-18T21:57:14.449'));
});
