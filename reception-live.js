'use strict';
// ラズパイが受信した電波のフレームを約1秒ごとに受け取り，届くまでの遅れを集計する．
// ラズパイの時刻はOSの時計の値のまま扱い，サーバーの時計とのずれは別の推定値として示す．
// 記録はメモリーだけに持つ(再起動で消えてよい)．警報の処理とは独立させる．
const WINDOW_MS = 60000, MINUTES = 60, MAX_FRAMES = 300, MAX_MESSAGES = 40;
const RESULTS = new Set(['sent', 'dup', 'skip', 'scope', 'error']);
const finite = v => typeof v === 'number' && Number.isFinite(v);

function stats(values) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b), at = q => s[Math.min(s.length - 1, Math.floor(q * s.length))];
  return { count: s.length, minMs: s[0], medianMs: at(0.5), p95Ms: at(0.95), maxMs: s.at(-1) };
}

function parse(body, now) {
  if (body?.type !== 'ReceptionBeat' || body.v !== 1 || !finite(body.sent_at) || !Array.isArray(body.frames)
    || body.frames.length > MAX_FRAMES) return null;
  const frames = [];
  for (const row of body.frames) {
    if (!Array.isArray(row)) return null;
    const [rxAt, prn, type, result, label] = row;
    if (!finite(rxAt) || !Number.isInteger(prn) || prn < 183 || prn > 202 || !Number.isInteger(type) || type < 0 || type > 63) return null;
    frames.push({ rxAt, prn, type, result: RESULTS.has(result) ? result : null, label: typeof label === 'string' ? label.slice(0, 40) : null });
  }
  const c = body.clock;
  return { sentAt: body.sent_at, arrivedAt: now, frames, dropped: Number.isInteger(body.dropped) && body.dropped >= 0 ? body.dropped : 0,
    synced: typeof body.ntp_synced === 'boolean' ? body.ntp_synced : null,
    clock: c && finite(c.offset_ms) && finite(c.rtt_ms) && c.rtt_ms >= 0 ? { offsetMs: c.offset_ms, rttMs: c.rtt_ms } : null };
}

class ReceptionLive {
  constructor(now = Date.now) { this.now = now; this.recent = []; this.minutes = new Map(); this.messages = []; this.last = null; this.lastFrame = null; this.startedAt = null; }

  add(body) {
    const beat = parse(body, this.now());
    if (!beat) return null;
    this.startedAt ??= beat.arrivedAt;
    const key = Math.floor(beat.arrivedAt / 60000) * 60000;
    if (!this.minutes.has(key)) {
      for (const bin of this.minutes.values()) if (bin.delays) { bin.stats = stats(bin.delays); bin.delays = null; }
      this.minutes.set(key, { delays: [] });
      for (const old of this.minutes.keys()) if (old <= key - MINUTES * 60000) this.minutes.delete(old);
    }
    for (const f of beat.frames) {
      const row = { ...f, arrivedAt: beat.arrivedAt, delayMs: beat.arrivedAt - f.rxAt };
      this.recent.push(row); this.minutes.get(key).delays?.push(row.delayMs); this.lastFrame = row;
      if (f.result) this.messages.push(row);
    }
    this.messages = this.messages.slice(-MAX_MESSAGES);
    this.last = { sentAt: beat.sentAt, arrivedAt: beat.arrivedAt, dropped: beat.dropped, synced: beat.synced, clock: beat.clock,
      waitMs: beat.frames.length ? beat.sentAt - Math.min(...beat.frames.map(f => f.rxAt)) : null };
    this.trim(beat.arrivedAt);
    return beat;
  }

  trim(now) { this.recent = this.recent.filter(f => now - f.arrivedAt <= WINDOW_MS); }

  view() {
    const at = this.now(); this.trim(at);
    const span = Math.min(WINDOW_MS, this.startedAt === null ? 0 : at - this.startedAt);
    const satellites = [...Map.groupBy(this.recent, f => f.prn)].sort((a, b) => a[0] - b[0]).map(([prn, rows]) => ({
      prn, lastRxAt: Math.max(...rows.map(r => r.rxAt)), lastArrivedAt: rows.at(-1).arrivedAt,
      // 衛星は1秒に1フレームを放送する．受け取れた秒の割合が受信環境の目安になる．
      ratio: span >= 10000 ? Math.min(1, new Set(rows.map(r => Math.floor(r.rxAt / 1000))).size / (span / 1000)) : null }));
    return { at, last: this.last, lastFrame: this.lastFrame, delay: stats(this.recent.map(f => f.delayMs)), satellites,
      minutes: [...this.minutes].map(([minute, bin]) => ({ at: minute, ...(bin.stats || stats(bin.delays || []) || { count: 0 }) })),
      messages: [...this.messages].reverse() };
  }
}
module.exports = { ReceptionLive, parse, stats };
