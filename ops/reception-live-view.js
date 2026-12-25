(function () {
'use strict';
const NAMES = { 184: 'みちびき2号機', 185: 'みちびき4号機', 186: 'みちびき初号機後継機', 189: 'みちびき3号機' };
const RESULTS = { sent: '地図へ送信', dup: '同じ内容の再送（省略）', skip: '地図の対象外', scope: '対象地域外', error: '読み取りエラー' };
const name = prn => NAMES[prn] || 'みちびき（PRN ' + prn + '）';
function seconds(ms) { return Number.isFinite(ms) ? (ms / 1000).toFixed(2) + '秒' : '—'; }
function clockText(clock) {
  if (!clock) return '計測中';
  const ms = Math.round(clock.offsetMs);
  if (Math.abs(ms) <= clock.rttMs / 2) return 'ほぼ一致（誤差±' + Math.ceil(clock.rttMs / 2) + 'ミリ秒）';
  return `ラズパイが${seconds(Math.abs(ms))}${ms > 0 ? '遅れている' : '進んでいる'}（誤差±${Math.ceil(clock.rttMs / 2)}ミリ秒）`;
}
// 状態は，届いていない → 電波を受けていない → 遅れている，の順に判定する．
function state(data, now) {
  if (!data?.last) return ['unknown', 'データなし', 'ラズパイからの記録がまだ届いていません．'];
  if (now - data.last.arrivedAt > 15000) return ['bad', '途切れています', 'ラズパイからの記録が15秒以上届いていません．'];
  if (!data.lastFrame || now - data.lastFrame.arrivedAt > 15000) return ['bad', '電波なし', 'ラズパイとはつながっていますが，衛星の電波を15秒以上受け取れていません．'];
  const real = data.delay ? data.delay.medianMs - (data.last.clock?.offsetMs || 0) : null;
  if (real > 3000) return ['unknown', '遅れあり', '受信から届くまでに3秒を超えています．'];
  return ['ok', '正常', '受信した電波の記録が，ほぼリアルタイムに届いています．'];
}
if (typeof module !== 'undefined' && module.exports) { module.exports = { seconds, clockText, state, name }; return; }

const $ = id => document.getElementById(id);
const el = (tag, text, cls) => { const n = document.createElement(tag); if (text !== undefined) n.textContent = text; if (cls) n.className = cls; return n; };
const format = new Intl.DateTimeFormat('ja-JP', { timeZone: 'Asia/Tokyo', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
const time = ms => Number.isFinite(ms) ? format.format(ms) + '.' + String(Math.floor(ms) % 1000).padStart(3, '0') : '—';
let data = null, mark = 0, failed = false, busy = false;
const now = () => data.at + performance.now() - mark;

function tick() {
  if (!data) return;
  const [cls, label, note] = failed ? ['unknown', '要確認', '最新の記録を取得できません．以下は最後に取得した記録です．'] : state(data, now());
  $('live-state').className = 'state ' + cls; $('live-state').textContent = label; $('live-note').textContent = note;
  $('live-now').textContent = time(now());
}
function table(id, rows, empty, columns) {
  $(id).replaceChildren(...(rows.length ? rows.map(cells => { const tr = el('tr'); tr.append(...cells.map(c => el('td', c))); return tr; })
    : [(() => { const tr = el('tr'), td = el('td', empty); td.colSpan = columns; tr.append(td); return tr; })()]));
}
function render() {
  const last = data.last, offset = last?.clock?.offsetMs, delay = data.delay, f = data.lastFrame;
  const rows = [
    ['ラズパイが受信した時刻（ラズパイの時計）', time(f?.rxAt)],
    ['管理サイトに届いた時刻（サーバーの時計）', time(f?.arrivedAt)],
    ['遅れ（2つの時刻の差）', seconds(f?.delayMs)],
    ['ラズパイの時計のずれ（推定）', clockText(last?.clock) + (last?.synced === false ? '・自動調整が未完了' : '')],
    ['時計のずれを除いた遅れ', f && Number.isFinite(offset) ? seconds(f.delayMs - offset) : '計測中'],
    ['直近1分の遅れ（中央値・最大）', delay ? seconds(delay.medianMs) + '・' + seconds(delay.maxMs) : '—'],
  ];
  $('live-values').replaceChildren(...rows.flatMap(([k, v]) => [el('dt', k), el('dd', v)]));
  table('live-satellites', data.satellites.map(s => [name(s.prn), s.ratio === null ? '計測中' : Math.round(s.ratio * 100) + '%', time(s.lastRxAt)]), '直近1分に受信した衛星はありません．', 3);
  table('live-messages', data.messages.slice(0, 20).map(m => [time(m.rxAt), time(m.arrivedAt), seconds(m.delayMs), name(m.prn), m.label || '災危通報', RESULTS[m.result] || '—']), '災危通報の受信記録はまだありません．', 6);
  table('live-minutes', [...data.minutes].reverse().slice(0, 15).map(m => [format.format(m.at).slice(0, 5), String(m.count) + '件', seconds(m.medianMs), seconds(m.maxMs)]), '記録はまだありません．', 4);
  tick();
}
async function load() {
  if (busy || document.hidden || !$('auto').checked) return;
  busy = true;
  try {
    const response = await fetch('/api/reception-live', { cache: 'no-store', signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw Error();
    data = await response.json(); mark = performance.now(); failed = false; render();
  } catch {
    failed = true;
    if (data) tick(); else { $('live-state').textContent = '要確認'; $('live-note').textContent = '記録を取得できませんでした．'; }
  } finally { busy = false; }
}
setInterval(load, 1000); setInterval(tick, 200); load();
})();
