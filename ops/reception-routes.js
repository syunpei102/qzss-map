'use strict';
// 管理者用：最初の受信時刻とXの投稿時刻の比較．認証ミドルウェアの後で登録する．
const express = require('express'), path = require('node:path');
const { XPosts, firstReceptions, match, summarize, ACCOUNT } = require('./reception-timing');

function validDay(day) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const at = Date.parse(day + 'T00:00:00+09:00');
  return Number.isFinite(at) && new Date(at + 9 * 3600000).toISOString().slice(0, 10) === day;
}

function register(app, { journal, root, fetchImpl, latencyRows = () => [] }) {
  const xPosts = new XPosts(root);
  app.get('/manage/reception', (_req, res) => res.sendFile(path.join(__dirname, 'reception.html')));
  app.get('/reception-view.js', (_req, res) => res.sendFile(path.join(__dirname, 'reception-view.js')));
  app.get('/api/reception-timing', async (req, res) => {
    const today = new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10);
    const recorded = journal.files().map(n => n.slice(0, 10));
    const day = String(req.query.day || (recorded.includes(today) || !recorded.length ? today : recorded.at(-1)));
    if (!validDay(day)) return res.sendStatus(400);
    let rows = [];
    try { rows = await journal.rows(day + '.jsonl'); } catch {}
    const posts = xPosts.forDay(day);
    const matched = match(firstReceptions(rows, latencyRows()), posts);
    res.json({ day, account: ACCOUNT, files: recorded,...matched, summary: summarize(matched.rows), csrfToken: xPosts.csrf });
  });
  app.post('/api/reception-timing/x-posts', express.json({ limit: '24kb' }), async (req, res) => {
    const origin = req.get('origin'), host = req.get('host');
    const expected = (/^127\.0\.0\.1:|^localhost:/.test(host) ? 'http://' : 'https://') + host;
    if (origin !== expected || req.get('x-qzss-csrf') !== xPosts.csrf) return res.sendStatus(403);
    if (typeof req.body?.text !== 'string') return res.status(400).json({ error: 'text required' });
    res.json({ results: await xPosts.addFromText(req.body.text, fetchImpl) });
  });
  return xPosts;
}

module.exports = { register, validDay };
