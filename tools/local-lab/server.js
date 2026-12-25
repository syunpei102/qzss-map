// ローカル検証ラボ．本番と同じ server.js と public/ を手元で起動し，
// 合成データを選んで流す．127.0.0.1だけで待ち受け，本番へは送信しない．
// LAB_PUBLIC_ORIGIN(https://…)を渡すと公開用になる．操作画面を/lab，地図を/に置き，
// 1つのアドレスで動かす．通報を送り込む窓口は外から届かない．
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { cases, materialize } = require('./cases');
const { ttlMsForReport } = require('../../public/report-ttl');

const root = path.resolve(__dirname, '../..');
const port = Number(process.env.LAB_PORT || 18100);
const appPort = Number(process.env.LAB_APP_PORT || 18101);
const stateDir = process.env.LAB_STATE_DIR || path.join(os.tmpdir(), 'qzss-local-lab');
const PRODUCTION = 'https://eq.shum10.com';
const app = `http://127.0.0.1:${appPort}`;
const publicOrigin = process.env.LAB_PUBLIC_ORIGIN ? new URL(process.env.LAB_PUBLIC_ORIGIN).origin : null;
const origin = publicOrigin || `http://127.0.0.1:${port}`;
const BANNER = '<div style="position:fixed;z-index:2147483647;top:0;left:50%;transform:translateX(-50%);padding:2px 14px;border-radius:0 0 8px 8px;background:#7a4fd1;color:#fff;font:700 13px/1.6 sans-serif;pointer-events:none;white-space:nowrap">テスト画面：実際の災害情報ではありません</div>';
const token = crypto.randomBytes(24).toString('hex');
// 本番の初期設定(起動時に本番の /config を読めれば，その値を使う)
const settings = { training: false, lalertEnabled: true, weatherEnabled: false, volcanoEnabled: false };
let productionSettings = { ...settings };

let child = null;
let run = null; // 進行中の投入．resetで中止する
let history = [];
let lock = Promise.resolve();
const serialize = task => (lock = lock.catch(() => {}).then(task));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function start() {
  fs.mkdirSync(stateDir, { recursive: true });
  // 手元のシェルの認証情報(Discordや通知鍵)を引き継がない
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, TZ: 'Asia/Tokyo', HOST: '127.0.0.1',
    PORT: String(appPort), LOCAL_STATE_ONLY: 'true', QZSS_REVIEW_MODE: 'true', QZSS_LOCAL_STATE_DIR: stateDir,
    INGEST_TOKEN: token };
  child = spawn(process.execPath, ['server.js'], { cwd: root, env, stdio: ['ignore', 'ignore', 'pipe'] });
  child.stderr.on('data', data => { if (!String(data).includes('VAPID')) process.stderr.write(data); });
  const started = child;
  for (let i = 0; i < 100; i++) {
    if (started.exitCode !== null) throw Error(`地図サーバーを起動できません．ポート${appPort}を確認してください．`);
    try { if ((await fetch(`${app}/config`)).ok) return; } catch { /* 起動待ち */ }
    await sleep(100);
  }
  throw Error('地図サーバーの起動がタイムアウトしました．');
}
async function stop() {
  if (!child || child.exitCode !== null) return;
  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  await exited;
}
async function post(route, body, headers = {}) {
  const res = await fetch(app + route, { method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  if (!res.ok) throw Error(`${route} が失敗しました(${res.status})`);
}
async function applySettings(changes) {
  for (const [key, value] of Object.entries(changes)) {
    if (!(key in settings) || typeof value !== 'boolean') continue;
    if (key === 'training') await post('/local-sync/training-broadcasts', { enabled: value });
    else if (key === 'lalertEnabled') await post('/local-sync/lalert', { enabled: value });
    else await post(`/local-sync/${key}`, { enabled: value });
    settings[key] = value;
  }
}
// 通報・TTL・受付履歴・津波の版をすべて消して，本番の初期設定で起動し直す
async function reset() {
  if (run) run.cancelled = true;
  run = null;
  history = [];
  await post('/local-sync/reset-reports', {}).catch(() => {}); // 開いている地図の表示を消す
  await sleep(200);
  await stop();
  fs.rmSync(stateDir, { recursive: true, force: true });
  await start();
  Object.assign(settings, { training: false, lalertEnabled: true, weatherEnabled: false, volcanoEnabled: false });
  await applySettings(productionSettings);
}
// 保存した受信時刻を過去にずらして再起動し，本番と同じTTL判定を通す
async function advance(minutes) {
  const ms = minutes * 60000;
  await sleep(300);
  await stop();
  const shift = (file, fields) => {
    const target = path.join(stateDir, file);
    if (!fs.existsSync(target)) return;
    const data = JSON.parse(fs.readFileSync(target));
    const walk = value => {
      if (!value || typeof value !== 'object') return;
      for (const [key, child_] of Object.entries(value)) {
        if (fields.includes(key) && typeof child_ === 'number') value[key] = child_ - ms;
        else walk(child_);
      }
    };
    walk(data);
    fs.writeFileSync(target, JSON.stringify(data));
  };
  shift('active_reports.json', ['receivedAt', 'lastReceivedAt', 'firstReceivedAt']);
  shift('earthquake_first_receipts.json', ['at']);
  await start();
}

async function send(current, ids, gapSec) {
  const base = Date.now();
  const timeline = [];
  ids.forEach((id, caseIndex) => {
    const entry = cases.find(c => c.id === id);
    let previous = 0;
    entry.steps.forEach((step, stepIndex) => {
      previous = step.delayMs;
      timeline.push({ at: caseIndex * gapSec * 1000 + previous, entry, caseIndex, stepIndex, report: step.report });
    });
  });
  timeline.sort((a, b) => a.at - b.at);
  current.total = timeline.length;
  for (const item of timeline) {
    const wait = base + item.at - Date.now();
    if (wait > 0) await sleep(wait);
    if (current.cancelled) return;
    const report = materialize(item.report, { base, now: Date.now(), caseIndex: item.caseIndex,
      step: item.stepIndex, id: item.entry.id });
    await post('/ingest', report, { 'X-Api-Key': token });
    current.done += 1;
    history.unshift({ time: new Date().toLocaleTimeString('ja-JP'), name: item.entry.name,
      step: item.stepIndex + 1, steps: item.entry.steps.length });
    history = history.slice(0, 50);
  }
}
function launch(ids, gapSec) {
  const known = ids.filter(id => cases.some(c => c.id === id));
  if (!known.length) throw Error('テストデータを選んでください．');
  const needed = new Set(known.flatMap(id => cases.find(c => c.id === id).requires));
  if (run) run.cancelled = true;
  const current = { done: 0, total: 0, cancelled: false, error: null, finished: false };
  run = current;
  return applySettings(Object.fromEntries([...needed].map(key => [key, true]))).then(() => {
    send(current, known, gapSec).catch(error => { current.error = error.message; })
      .finally(() => { current.finished = true; });
  });
}

function activeReports() {
  try {
    const now = Date.now();
    return JSON.parse(fs.readFileSync(path.join(stateDir, 'active_reports.json'))).map(({ report, receivedAt }) => ({
      type: report.a4_hazard_type || report.disaster_category || report.type,
      area: report.ex1_target_area_ja || report.seismic_epicenter || report.volcano_name
        || report.ex9_target_area_list_ja?.join('・') || report.tsunami_forecast_regions?.join('・') || '',
      remainingSec: Math.round((receivedAt + ttlMsForReport(report) - now) / 1000),
    })).filter(entry => entry.remainingSec > 0);
  } catch { return []; }
}
async function productionCheck() {
  const get = async route => (await fetch(PRODUCTION + route, { signal: AbortSignal.timeout(8000) })).text();
  const local = file => fs.readFileSync(path.join(root, 'public', file), 'utf8');
  const version = fs.readFileSync(path.join(root, 'VERSION'), 'utf8').trim();
  try {
    const files = ['app-version.js', 'main.js', 'native-map.js', 'index.html', 'style.css', 'report-ttl.js'];
    const remote = await Promise.all(files.map(f => get(`/${f}`)));
    const different = files.filter((f, i) => remote[i] !== local(f));
    return { local: version, production: remote[0].match(/"([^"]+)"/)?.[1] || '?', different };
  } catch { return { local: version, production: null, different: [] }; }
}

// 公開用：地図の画面とデータの読み出しだけを，内側の地図サーバーへ渡す．
function proxy(req, res) {
  const pathname = new URL(req.url, origin).pathname;
  if (req.method === 'POST' && pathname === '/client-timing') { req.resume(); res.writeHead(204); return res.end(); }
  if (!['GET', 'HEAD'].includes(req.method) || /^\/(admin|device-admin|local-sync|monitoring|ingest)(\/|$)/.test(pathname)) {
    req.resume(); res.writeHead(403); return res.end();
  }
  const page = pathname === '/' || pathname === '/index.html';
  const headers = { ...req.headers, host: `127.0.0.1:${appPort}` };
  if (page) for (const key of ['accept-encoding', 'if-none-match', 'if-modified-since']) delete headers[key];
  const upstream = http.request({ host: '127.0.0.1', port: appPort, path: req.url, method: req.method, headers }, reply => {
    const out = { ...reply.headers, 'x-robots-tag': 'noindex, nofollow' };
    if (!page || req.method === 'HEAD') { res.writeHead(reply.statusCode, out); return reply.pipe(res); }
    const chunks = [];
    reply.on('data', chunk => chunks.push(chunk)).on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8').replace('</body>', BANNER + '</body>');
      for (const key of ['content-length', 'transfer-encoding', 'etag', 'last-modified']) delete out[key];
      res.writeHead(reply.statusCode, { ...out, 'content-length': Buffer.byteLength(body), 'cache-control': 'no-store' });
      res.end(body);
    });
  });
  upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
  res.on('close', () => upstream.destroy());
  upstream.end();
}
function upgrade(req, socket, head) {
  socket.on('error', () => {});
  if (!publicOrigin || req.headers.host !== new URL(origin).host || req.headers.origin !== origin) return socket.destroy();
  const upstream = http.request({ host: '127.0.0.1', port: appPort, path: '/', headers: { ...req.headers, host: `127.0.0.1:${appPort}` } });
  upstream.on('upgrade', (reply, inner, first) => {
    const lines = Object.entries(reply.headers).map(([key, value]) => `${key}: ${value}`);
    socket.write(`HTTP/1.1 101 Switching Protocols\r\n${lines.join('\r\n')}\r\n\r\n`);
    if (first.length) socket.write(first);
    if (head.length) inner.write(head);
    inner.on('error', () => socket.destroy()).on('close', () => socket.destroy());
    socket.on('close', () => inner.destroy());
    inner.pipe(socket).pipe(inner);
  });
  upstream.on('response', () => socket.destroy()).on('error', () => socket.destroy());
  upstream.end();
}

const server = http.createServer(async (req, res) => {
  const json = (status, value) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(value));
  };
  if (!publicOrigin && req.method === 'GET' && req.url === '/' && req.headers.host === `localhost:${port}`) {
    res.writeHead(302, { Location: `${origin}/` });
    return res.end();
  }
  if (req.headers.host !== new URL(origin).host) return json(403, { error: `${origin} で開いてください．` });
  if (publicOrigin) {
    if (req.url === '/lab/') { res.writeHead(302, { Location: '/lab' }); return res.end(); }
    if (req.url !== '/lab' && !req.url.startsWith('/lab/')) return proxy(req, res);
    req.url = req.url.slice(4) || '/';
  }
  try {
    if (req.method === 'GET') {
      if (req.url === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8')
          .replaceAll('__APP_URL__', publicOrigin || app).replaceAll('__BASE__', publicOrigin ? '/lab' : '')
          .replace('__NOTE__', publicOrigin ? 'テスト専用．本番には何も送りません．開いている人全員に同じ内容が流れます．' : 'ローカル専用．本番には何も送りません．')
          .replace('(ローカル)', publicOrigin ? '' : '(ローカル)'));
      }
      if (req.url === '/api/cases') {
        return json(200, cases.map(({ steps, ...entry }) => ({ ...entry, steps: steps.length,
          seconds: Math.round(Math.max(...steps.map(s => s.delayMs)) / 1000) })));
      }
      if (req.url === '/api/state') return json(200, { settings, run, history, active: activeReports() });
      if (req.url === '/api/production') return json(200, await productionCheck());
      return json(404, { error: 'not found' });
    }
    // 他サイトのページから操作されないよう，同じ画面からのJSONだけを受け付ける
    if (req.method !== 'POST' || req.headers.origin !== origin
      || !String(req.headers['content-type']).startsWith('application/json')) return json(403, { error: 'forbidden' });
    let body = '';
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 20000) throw Error('リクエストが大きすぎます．');
    }
    const value = JSON.parse(body || '{}');
    await serialize(async () => {
      if (req.url === '/api/send') return launch(value.ids || [], Math.min(60, Math.max(0, Number(value.gapSec) || 0)));
      if (req.url === '/api/reset') return reset();
      if (req.url === '/api/settings') return applySettings(value);
      if (req.url === '/api/advance') {
        const minutes = Number(value.minutes);
        if (!(minutes > 0 && minutes <= 2880)) throw Error('進める時間が不正です．');
        if (run && !run.finished) throw Error('投入が終わってから時間を進めてください．');
        return advance(minutes);
      }
      throw Error('not found');
    });
    return json(200, { ok: true });
  } catch (error) {
    return json(500, { error: error.message });
  }
});

async function main() {
  try {
    const config = await (await fetch(`${PRODUCTION}/config`, { signal: AbortSignal.timeout(8000) })).json();
    productionSettings = { training: !!config.showTrainingBroadcasts, lalertEnabled: !!config.lalertEnabled,
      weatherEnabled: !!config.weatherEnabled, volcanoEnabled: !!config.volcanoEnabled };
  } catch { console.warn('本番の設定を読めないため，既定値を使います．'); }
  await reset();
  server.on('upgrade', upgrade);
  server.listen(port, process.env.LAB_HOST || '127.0.0.1', () => console.log(`テスト操作画面: ${origin}/${publicOrigin ? 'lab' : ''}\n地図(公開Webと同じ表示): ${publicOrigin || app}/?web-preview=1&renderer=native`));
}
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => { server.close(); stop().finally(() => process.exit(0)); });
}
main().catch(error => { console.error(error.message); child?.kill('SIGTERM'); process.exitCode = 1; });
