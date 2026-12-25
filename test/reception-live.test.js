const { test } = require('node:test'), assert = require('node:assert/strict');
const { fork, spawn } = require('node:child_process'), http = require('node:http'), net = require('node:net'), path = require('node:path'), fs = require('node:fs'), os = require('node:os');
const { ReceptionLive } = require('../reception-live');
const view = require('../ops/reception-live-view');
const beat = (sentAt, frames, extra = {}) => ({ type: 'ReceptionBeat', v: 1, sent_at: sentAt, frames, dropped: 0, ntp_synced: true, clock: { offset_ms: 0, rtt_ms: 40 }, ...extra });

test('遅れ・衛星ごとの受信割合・災危通報の記録を集計する', () => {
  let now = 1_800_000_000_000; const live = new ReceptionLive(() => now);
  for (let i = 0; i < 30; i++) {
    const frames = [[now - 300, 184, 51]];
    if (i % 2 === 0) frames.push([now - 300, 186, 43, i ? 'dup' : 'sent', '震源']);
    assert.ok(live.add(beat(now - 50, frames))); now += 1000;
  }
  const v = live.view();
  assert.equal(v.delay.medianMs, 300); assert.equal(v.last.waitMs, 250);
  assert.equal(v.satellites[0].ratio, 1); assert.ok(Math.abs(v.satellites[1].ratio - 0.5) < 0.05);
  assert.equal(v.messages.length, 15); assert.equal(v.messages.at(-1).result, 'sent'); assert.equal(v.messages[0].label, '震源');
  assert.equal(v.minutes.reduce((n, m) => n + m.count, 0), 45);
  now += 61000; assert.equal(live.view().delay, null); assert.equal(live.view().satellites.length, 0);
});

test('不正な記録は受け付けず，記録の量は一定以下に保つ', () => {
  let now = 1_800_000_000_000; const live = new ReceptionLive(() => now);
  for (const bad of [null, {}, beat(NaN, []), beat(now, [[now, 12, 43]]), beat(now, [[now, 184, 99]]), beat(now, [['x', 184, 43]]), beat(now, Array(301).fill([now, 184, 43]))]) assert.equal(live.add(bad), null);
  assert.equal(live.view().last, null);
  for (let i = 0; i < 90; i++) { live.add(beat(now, [[now, 184, 43, 'dup', 'x'.repeat(500)]])); now += 60000; }
  const v = live.view(); assert.equal(v.minutes.length, 60); assert.equal(v.messages.length, 40); assert.equal(v.messages[0].label.length, 40);
});

test('途切れ・電波なし・遅れありを区別し，時計のずれは遅れに数えない', () => {
  const data = { last: { arrivedAt: 100000, clock: { offsetMs: 0, rttMs: 40 } }, lastFrame: { arrivedAt: 100000 }, delay: { medianMs: 300 } };
  assert.equal(view.state(data, 101000)[1], '正常');
  assert.equal(view.state(data, 116001)[1], '途切れています');
  assert.equal(view.state({ ...data, lastFrame: { arrivedAt: 80000 } }, 101000)[1], '電波なし');
  assert.equal(view.state({ ...data, delay: { medianMs: 5000 } }, 101000)[1], '遅れあり');
  assert.equal(view.state({ ...data, delay: { medianMs: 5000 }, last: { arrivedAt: 100000, clock: { offsetMs: 4700, rttMs: 40 } } }, 101000)[1], '正常');
  assert.equal(view.state({ last: null }, 0)[1], 'データなし');
  assert.match(view.clockText({ offsetMs: 10, rttMs: 40 }), /ほぼ一致/);
  assert.match(view.clockText({ offsetMs: 1500, rttMs: 40 }), /1\.50秒遅れている/);
  assert.match(view.clockText({ offsetMs: -1500, rttMs: 40 }), /1\.50秒進んでいる/);
});

const freePort = () => new Promise(resolve => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const request = (url, options = {}) => new Promise((resolve, reject) => { const r = http.request(new URL(url), options, res => { let text = ''; res.on('data', d => text += d); res.on('end', () => resolve({ status: res.statusCode, text })); }); r.on('error', reject); r.end(options.body); });

test('受信機の認証がある記録だけを受け取り，監視の公開ページへ1秒1回以下で中継する', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qzss-live-')), port = await freePort(), cwd = path.join(__dirname, '..');
  const map = spawn(process.execPath, ['server.js'], { cwd, env: { ...process.env, PORT: String(port), LOCAL_STATE_ONLY: 'true', QZSS_LOCAL_STATE_DIR: root, INGEST_TOKEN: 'live-test' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = ''; map.stdout.on('data', d => logs += d); map.stderr.on('data', d => logs += d);
  let ops;
  try {
    for (let i = 0; i < 100 && !logs.includes('サーバー起動'); i++) await new Promise(r => setTimeout(r, 100));
    const url = `http://127.0.0.1:${port}/reception-live`, now = Date.now();
    const post = (key, body) => request(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Api-Key': key }, body: JSON.stringify(body) });
    assert.equal((await post('wrong', beat(now, []))).status, 401);
    assert.equal((await post('live-test', { type: 'x' })).status, 400);
    const before = logs.length, ok = await post('live-test', beat(now, [[now - 200, 184, 43, 'sent', '震源']]));
    assert.equal(ok.status, 200); assert.ok(Math.abs(JSON.parse(ok.text).t - Date.now()) < 5000);
    assert.equal(logs.length, before, '1秒ごとの記録をログに書かない');
    ops = fork(path.join(cwd, 'ops/server.js'), [], { env: { ...process.env, OPS_DATA: root, OPS_CAPTURE: 'false', OPS_PORT: '0', OPS_PASSWORD_SHA256: 'a'.repeat(64), OPS_PUBLIC_DIR: path.join(cwd, 'public'), OPS_RECEPTION_LIVE_URL: url }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    const opsPort = await new Promise(resolve => ops.once('message', m => resolve(m.port)));
    const get = (p, host) => request(`http://127.0.0.1:${opsPort}${p}`, { headers: { Host: host } });
    const seen = await get('/api/reception-live', 'status.shum10.com'); assert.equal(seen.status, 200);
    const data = JSON.parse(seen.text); assert.equal(data.messages[0].label, '震源'); assert.ok(data.lastFrame.delayMs >= 200);
    assert.doesNotMatch(seen.text, /live-test|qzss01/);
    assert.equal((await get('/reception-live-view.js', 'status.shum10.com')).status, 200);
    assert.equal((await get('/api/reception-live', 'replay.shum10.com')).status, 401);
    map.kill('SIGTERM'); await new Promise(r => map.once('exit', r)); await new Promise(r => setTimeout(r, 1000));
    assert.equal((await get('/api/reception-live', 'status.shum10.com')).status, 502);
  } finally { map.kill('SIGKILL'); ops?.kill('SIGKILL'); fs.rmSync(root, { recursive: true, force: true }); }
});
