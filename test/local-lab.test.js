const { test } = require('node:test');
const assert = require('node:assert/strict');
const { cases, materialize } = require('../tools/local-lab/cases');
const ReportTtl = require('../public/report-ttl');

test('テストデータは100件以上で，本番と同じTTLが適用される', () => {
  assert.ok(cases.length >= 100);
  assert.equal(new Set(cases.map(c => c.id)).size, cases.length);
  for (const [caseIndex, entry] of cases.entries()) {
    for (const [step, { report }] of entry.steps.entries()) {
      const sent = materialize(report, { base: Date.now(), now: Date.now(), caseIndex, step, id: entry.id });
      assert.equal(sent.is_test_data, undefined, entry.name);
      assert.notEqual(ReportTtl.ttlMsForReport(sent), ReportTtl.TTL.TEST_DATA, entry.name);
      assert.ok(sent.raw.startsWith('local-lab:'));
      assert.ok(!('_quake' in sent) && !('_onset' in sent));
      assert.ok(!(sent.tsunami_forecast_regions || []).includes(undefined), entry.name);
    }
  }
});

test('公開用のテスト操作画面は，操作画面からの投入だけを受け付け，地図に「テスト画面」と出す', async () => {
  const { spawn } = require('node:child_process'), http = require('node:http'), net = require('node:net'), os = require('node:os'), fs = require('node:fs'), path = require('node:path');
  const WebSocket = require('ws');
  const freePort = () => new Promise(resolve => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
  const [port, appPort] = [await freePort(), await freePort()], origin = 'https://lab.invalid', headers = { host: 'lab.invalid' };
  const state = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'qzss-lab-')), 'state');
  const child = spawn(process.execPath, ['tools/local-lab/server.js'], { cwd: path.join(__dirname, '..'),
    env: { ...process.env, LAB_PORT: String(port), LAB_APP_PORT: String(appPort), LAB_STATE_DIR: state, LAB_PUBLIC_ORIGIN: origin }, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = ''; child.stdout.on('data', d => output += d); child.stderr.on('data', d => output += d);
  const request = (url, method = 'GET', extra = {}, body) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, path: url, method, headers: { ...headers, ...extra } }, res => { let text = ''; res.on('data', d => text += d).on('end', () => resolve({ status: res.statusCode, text })); });
    r.on('error', reject); r.end(body);
  });
  const open = from => new WebSocket(`ws://127.0.0.1:${port}/`, { origin: from, headers });
  try {
    for (let i = 0; i < 200 && !output.includes('テスト操作画面'); i++) await new Promise(r => setTimeout(r, 100));
    assert.match(output, /https:\/\/lab\.invalid\/lab/);
    const consolePage = await request('/lab'); assert.equal(consolePage.status, 200);
    assert.match(consolePage.text, /BASE = '\/lab'/); assert.doesNotMatch(consolePage.text, /__\w+__/);
    assert.match((await request('/?web-preview=1')).text, /実際の災害情報ではありません/);
    assert.equal((await request('/main.js')).status, 200);
    assert.equal(JSON.parse((await request('/lab/api/cases')).text).length, cases.length);
    assert.equal((await request('/lab', 'GET', { host: 'evil.invalid' })).status, 403);
    const json = { 'content-type': 'application/json' }, body = JSON.stringify({ ids: [cases[0].id] });
    for (const url of ['/ingest', '/local-sync/reset-reports', '/client-timing/x', '/reception-live']) assert.equal((await request(url, 'POST', { ...json, origin }, '{}')).status, 403, url);
    assert.equal((await request('/device-admin')).status, 403);
    assert.equal((await request('/lab/api/send', 'POST', { ...json, origin: 'https://evil.invalid' }, body)).status, 403);
    await assert.rejects(new Promise((resolve, reject) => { const ws = open('https://evil.invalid'); ws.on('open', resolve).on('error', reject); }));
    const ws = open(origin); await new Promise((resolve, reject) => ws.on('open', resolve).on('error', reject));
    const received = new Promise(resolve => ws.on('message', data => { const r = JSON.parse(data); if (String(r.raw).startsWith('local-lab:')) resolve(r); }));
    assert.equal((await request('/lab/api/send', 'POST', { ...json, origin }, body)).status, 200);
    assert.ok((await received).type); ws.close();
  } finally { child.kill('SIGTERM'); await new Promise(r => child.once('exit', r)); fs.rmSync(path.dirname(state), { recursive: true, force: true }); }
});
