'use strict';
// 最初の受信時刻と，X「@DisasterRept_QZ」の投稿時刻を突き合わせる．
// 受信時刻は監視がOracleの配信を受けた時刻(Oracleの時計)．Xの時刻は投稿IDに埋め込まれた
// X側の時刻．別の機器の時計どうしの比較なので，1秒未満の差は参考値として扱う．
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');

const ACCOUNT = 'DisasterRept_QZ';
const SLOT_MS = 4000; // 災危通報(メッセージタイプ43・44)はそれぞれ4秒ごとの時間枠で送られる．
const SKIP = new Set(['Heartbeat', 'DecodeError', 'ReceiverStatus']);
const TWITTER_EPOCH = 1288834974657n;

function snowflakeTime(id) {
  if (!/^\d{15,20}$/.test(String(id))) return null;
  return Number((BigInt(id) >> 22n) + TWITTER_EPOCH);
}

// azarashi由来の日時はタイムゾーン指定のないUTC．Xの本文は日本時間．比較は日本時間の分で行う．
function jstMinuteFromUtc(value) {
  const at = Date.parse(String(value || '').replace(' ', 'T') + 'Z');
  return Number.isFinite(at) ? new Date(at + 9 * 3600000).toISOString().slice(0, 16) : null;
}

function parsePostText(text) {
  const head = /災危通報\(([^)]+)\)(?:\(([^)]+)\))?/.exec(text || '');
  const issued = /発表時刻[：:]\s*(\d{4})年(\d{1,2})月(\d{1,2})日(\d{1,2})時(\d{1,2})分/.exec(text || '');
  const pad = v => String(v).padStart(2, '0');
  return {
    category: head ? head[1] : null,
    informationType: head && head[2] ? head[2] : null,
    reportTime: issued ? `${issued[1]}-${pad(issued[2])}-${pad(issued[3])}T${pad(issued[4])}:${pad(issued[5])}` : null,
  };
}

function normalizePost(tweet) {
  const id = String(tweet?.id_str || '');
  const postedAt = snowflakeTime(id);
  if (!postedAt || tweet?.user?.screen_name !== ACCOUNT || typeof tweet.text !== 'string') return null;
  return { id, postedAt, text: tweet.text.slice(0, 1000), ...parsePostText(tweet.text) };
}

// 投稿URL・IDを本文中から拾う．別アカウントのURLは除外する．
function extractPostIds(input) {
  const ids = new Set();
  const text = String(input || '').slice(0, 20000);
  for (const m of text.matchAll(/(?:x|twitter)\.com\/([A-Za-z0-9_]+)\/status(?:es)?\/(\d{15,20})/g)) {
    if (m[1].toLowerCase() === ACCOUNT.toLowerCase()) ids.add(m[2]);
  }
  for (const m of text.replace(/https?:\/\/\S+/g, ' ').matchAll(/(?:^|\s)(\d{15,20})(?=\s|$)/g)) ids.add(m[1]);
  return [...ids].slice(0, 50);
}

function summary(report) {
  const out = {};
  for (const key of ['type', 'disaster_category', 'information_type', 'report_time', 'seismic_epicenter', 'magnitude',
    'occurrence_time_of_earthquake', 'a4_hazard_type', 'a1_message_type']) {
    if (typeof report[key] === 'string') out[key] = report[key].slice(0, 120);
  }
  for (const key of ['disaster_category_no', 'satellite_prn']) if (Number.isInteger(report[key])) out[key] = report[key];
  return out;
}

const finite = v => Number.isFinite(v) && v >= 0 && v <= 600000 ? v : null;

// 監視の記録から，表示対象の情報ごとに最初の受信だけを取り出す．
// 修正前の記録は，監視側の同期処理を待ってから時刻を付けていた(実測で最大約2秒遅い)．
// 同じ電文の遅延記録(処理時間の値が一致し，10秒以内に先行するもの)があれば早い方を使う．
function earlierStamp(row, latencyRows) {
  const t = row.report.client_timestamps || {};
  let at = row.at;
  for (const l of latencyRows) {
    if (l.receiverDecodeMs === t.receiver_decode_ms && l.serverProcessingMs === t.server_processing_ms
      && l.reportSummary?.type === row.report.type && l.recordedAt <= at && row.at - l.recordedAt < 10000) at = l.recordedAt;
  }
  return at;
}

function firstReceptions(rows, latencyRows = []) {
  const seen = new Set(), result = [];
  for (const row of rows) {
    const report = row?.report;
    if (row?.source !== 'oracle' || !report || SKIP.has(report.type) || report.is_test_data === true) continue;
    if (Number(report.replay_age_ms) > 0 || seen.has(row.key)) continue;
    seen.add(row.key);
    const t = report.client_timestamps || {};
    const serverMs = finite(t.server_processing_ms), decodeMs = finite(t.receiver_decode_ms);
    const observedAt = earlierStamp(row, latencyRows);
    const serverArrivalAt = observedAt - (serverMs || 0);
    const isDcx = String(report.type).startsWith('QzssDcx');
    result.push({
      key: row.key, observedAt, serverArrivalAt,
      receiverDecodeMs: decodeMs, serverProcessingMs: serverMs,
      // 受信が衛星の4秒枠にそろうかを見るための位相(GPS時刻はUTCより18秒進むが4の倍数とは限らないため生の値で示す)．
      slotPhaseMs: Math.round(((serverArrivalAt % SLOT_MS) + SLOT_MS) % SLOT_MS),
      messageType: isDcx ? 44 : 43,
      reportTime: jstMinuteFromUtc(report.report_time),
      sinceReportMinuteMs: report.report_time ? serverArrivalAt - Date.parse(String(report.report_time).replace(' ', 'T') + 'Z') : null,
      summary: summary(report),
    });
  }
  return result;
}

// 種別名と発表時刻(分)が一致する受信を対応付ける．同じ組が複数あれば早い順に1対1で割り当てる．
function match(receptions, posts) {
  const used = new Set();
  const byPost = new Map();
  for (const post of [...posts].sort((a, b) => a.postedAt - b.postedAt)) {
    if (!post.category || !post.reportTime) continue;
    const candidate = receptions.find(r => !used.has(r.key) && r.reportTime === post.reportTime
      && r.summary.disaster_category === post.category
      && (!post.informationType || !r.summary.information_type || r.summary.information_type === post.informationType));
    if (candidate) { used.add(candidate.key); byPost.set(post.id, candidate.key); }
  }
  const postOf = new Map([...byPost].map(([id, key]) => [key, posts.find(p => p.id === id)]));
  const rows = receptions.map(r => {
    const post = postOf.get(r.key);
    return { ...r, post: post || null, differenceMs: post ? r.serverArrivalAt - post.postedAt : null };
  });
  const unmatchedPosts = posts.filter(p => !byPost.has(p.id));
  return { rows, unmatchedPosts };
}

function stats(values) {
  const s = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!s.length) return null;
  const at = q => s[Math.min(s.length - 1, Math.floor(q * s.length))];
  return { count: s.length, min: s[0], median: at(0.5), p90: at(0.9), max: s.at(-1) };
}

function summarize(rows) {
  const dcr = rows.filter(r => r.messageType === 43).map(r => r.slotPhaseMs);
  const inWindow = phases => {
    if (!phases.length) return null;
    // 最も多くの受信が入る1.5秒幅の窓を探す．衛星の4秒枠どおりなら大半が1つの窓に入る．
    let best = 0, start = 0;
    for (let s = 0; s < SLOT_MS; s += 100) {
      const n = phases.filter(p => ((p - s + SLOT_MS) % SLOT_MS) < 1500).length;
      if (n > best) { best = n; start = s; }
    }
    return { share: best / phases.length, windowStartMs: start, windowMs: 1500, count: phases.length };
  };
  return {
    differenceMs: stats(rows.map(r => r.differenceMs)),
    ourPipelineMs: stats(rows.map(r => (r.receiverDecodeMs ?? NaN) + (r.serverProcessingMs ?? NaN))),
    slotAlignment: inWindow(dcr),
  };
}

function fetchToken(id) {
  return ((Number(id) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, '');
}

async function fetchPost(id, fetchImpl = fetch) {
  const url = `https://cdn.syndication.twimg.com/tweet-result?id=${encodeURIComponent(id)}&lang=ja&token=${fetchToken(id)}`;
  const response = await fetchImpl(url, { headers: { 'user-agent': 'Mozilla/5.0 (qzss-ops reception-timing)' }, signal: AbortSignal.timeout(10000) });
  if (!response.ok) throw Object.assign(Error('X ' + response.status), { status: response.status });
  return normalizePost(await response.json());
}

class XPosts {
  constructor(root) {
    this.file = path.join(root, 'x-posts.json');
    this.csrf = crypto.randomBytes(32).toString('hex');
    this.posts = [];
    try { this.posts = JSON.parse(fs.readFileSync(this.file)).filter(p => p && snowflakeTime(p.id) === p.postedAt); } catch {}
  }
  save() {
    this.posts.sort((a, b) => a.postedAt - b.postedAt);
    this.posts = this.posts.slice(-3000);
    fs.writeFileSync(this.file + '.tmp', JSON.stringify(this.posts), { mode: 0o600 });
    fs.renameSync(this.file + '.tmp', this.file);
  }
  forDay(day) {
    const start = Date.parse(day + 'T00:00:00+09:00');
    return this.posts.filter(p => p.postedAt >= start && p.postedAt < start + 86400000);
  }
  async addFromText(input, fetchImpl = fetch) {
    const results = [];
    for (const id of extractPostIds(input)) {
      if (this.posts.some(p => p.id === id)) { results.push({ id, status: 'exists' }); continue; }
      try {
        const post = await fetchPost(id, fetchImpl);
        if (!post) { results.push({ id, status: 'rejected' }); continue; }
        this.posts.push({ ...post, addedAt: Date.now() });
        results.push({ id, status: 'added', category: post.category, reportTime: post.reportTime });
      } catch (e) {
        results.push({ id, status: 'failed', reason: e.status ? 'HTTP ' + e.status : 'network' });
      }
    }
    if (results.some(r => r.status === 'added')) this.save();
    return results;
  }
}

module.exports = { ACCOUNT, SLOT_MS, snowflakeTime, parsePostText, normalizePost, extractPostIds, firstReceptions, match, summarize, fetchPost, XPosts, jstMinuteFromUtc };
