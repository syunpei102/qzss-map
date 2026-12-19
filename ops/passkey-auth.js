'use strict';
// 管理サイトの所有者用パスキー．株式ダッシュボード(/stocks/)と同じく，
// 管理者がサーバーで発行する30分有効の登録リンクでだけ端末を追加できる．
// 署名検証はNode.jsの標準暗号機能で行い，追加の依存関係を持たない．
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const express = require('express');

const RP_ID = process.env.OPS_PASSKEY_RP_ID || 'shum10.com';
const ORIGINS = new Set((process.env.OPS_PASSKEY_ORIGINS || 'https://status.shum10.com,https://replay.shum10.com').split(',').map(s => s.trim()).filter(Boolean));
const COOKIE = '__Host-qzss-ops-session';
const SESSION_MS = 30 * 86400000, INVITE_MS = 30 * 60000, CHALLENGE_MS = 3 * 60000;
const ES256 = -7, RS256 = -257;

const b64url = buffer => Buffer.from(buffer).toString('base64url');
const fromB64url = value => typeof value === 'string' && /^[A-Za-z0-9_-]*$/.test(value) ? Buffer.from(value, 'base64url') : null;
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const sha256 = buffer => crypto.createHash('sha256').update(buffer).digest();

class PasskeyStore {
  constructor(root, now = Date.now) {
    this.file = path.join(root, 'passkeys.json');
    this.now = now;
    this.challenges = new Map();
    this.data = { keys: [], sessions: [], invite: null };
    this.reload();
  }
  // 登録リンクは別プロセス(下のinvite)がファイルへ書くので，照合の前に読み直す．
  // 鍵とセッションはこのプロセスだけが変更し，変更のたびに保存している．
  reload() {
    try { this.data = { keys: [], sessions: [], invite: null, ...JSON.parse(fs.readFileSync(this.file)) }; } catch {}
  }
  save() {
    const now = this.now();
    this.data.sessions = this.data.sessions.filter(s => s.expires > now).slice(-200);
    if (this.data.invite && this.data.invite.expires <= now) this.data.invite = null;
    fs.writeFileSync(this.file + '.tmp', JSON.stringify(this.data), { mode: 0o600 });
    fs.renameSync(this.file + '.tmp', this.file);
  }
  issueInvite() {
    const token = crypto.randomBytes(32).toString('base64url');
    this.data.invite = { hash: digest(token), expires: this.now() + INVITE_MS };
    this.save();
    return token;
  }
  validInvite(token) {
    this.reload();
    const invite = this.data.invite;
    return typeof token === 'string' && !!invite && invite.expires > this.now()
      && crypto.timingSafeEqual(Buffer.from(invite.hash), Buffer.from(digest(token)));
  }
  challenge(mode) {
    const now = this.now();
    for (const [id, c] of this.challenges) if (c.expires <= now) this.challenges.delete(id);
    if (this.challenges.size >= 128) throw Object.assign(Error('challenge capacity reached'), { status: 429 });
    const id = crypto.randomBytes(32).toString('base64url');
    this.challenges.set(id, { mode, expires: now + CHALLENGE_MS });
    return id;
  }
  consumeChallenge(id, mode) {
    const c = typeof id === 'string' && this.challenges.get(id);
    if (c) this.challenges.delete(id);
    return !!c && c.mode === mode && c.expires > this.now();
  }
  createSession() {
    const token = crypto.randomBytes(32).toString('base64url');
    this.data.sessions.push({ hash: digest(token), expires: this.now() + SESSION_MS });
    this.save();
    return token;
  }
  sessionValid(token) {
    if (typeof token !== 'string' || !token) return false;
    const hash = digest(token), now = this.now();
    return this.data.sessions.some(s => s.hash === hash && s.expires > now);
  }
  endSession(token) {
    if (typeof token !== 'string') return;
    const hash = digest(token);
    this.data.sessions = this.data.sessions.filter(s => s.hash !== hash);
    this.save();
  }
}

function cookieValue(req, name) {
  for (const part of String(req.get('cookie') || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

// 認証器データ(authenticatorData)：RP IDのハッシュ32バイト，フラグ1バイト，署名カウンター4バイト．
function parseAuthenticatorData(buffer) {
  if (!buffer || buffer.length < 37) throw Error('authenticator data too short');
  const flags = buffer[32];
  return { rpIdHash: buffer.subarray(0, 32), userPresent: !!(flags & 0x01), userVerified: !!(flags & 0x04),
    attested: !!(flags & 0x40), signCount: buffer.readUInt32BE(33),
    credentialId: flags & 0x40 && buffer.length >= 55 ? buffer.subarray(55, 55 + buffer.readUInt16BE(53)) : null };
}

function checkClientData(clientDataJSON, type, challenge) {
  let data;
  try { data = JSON.parse(clientDataJSON.toString('utf8')); } catch { throw Error('client data is not JSON'); }
  if (data.type !== type) throw Error('unexpected ceremony type');
  if (data.challenge !== challenge) throw Error('challenge mismatch');
  if (!ORIGINS.has(data.origin)) throw Error('origin not allowed');
  if (data.crossOrigin === true) throw Error('cross-origin ceremony');
  return data;
}

function checkAuthenticator(authData) {
  if (!crypto.timingSafeEqual(authData.rpIdHash, sha256(Buffer.from(RP_ID)))) throw Error('RP ID mismatch');
  if (!authData.userPresent || !authData.userVerified) throw Error('user verification required');
}

function verifyRegistration(store, body) {
  if (!store.validInvite(body?.invite)) throw Object.assign(Error('invalid invitation'), { status: 403 });
  if (!store.consumeChallenge(body.challenge, 'register')) throw Object.assign(Error('unknown challenge'), { status: 400 });
  const r = body.credential?.response || {};
  const clientDataJSON = fromB64url(r.clientDataJSON), authenticatorData = fromB64url(r.authenticatorData), publicKey = fromB64url(r.publicKey);
  if (!clientDataJSON || !authenticatorData || !publicKey) throw Error('incomplete registration response');
  checkClientData(clientDataJSON, 'webauthn.create', body.challenge);
  const authData = parseAuthenticatorData(authenticatorData);
  checkAuthenticator(authData);
  const alg = Number(r.publicKeyAlgorithm);
  if (![ES256, RS256].includes(alg)) throw Error('unsupported algorithm');
  // 公開鍵として読めることを確かめてから保存する．
  const key = crypto.createPublicKey({ key: publicKey, format: 'der', type: 'spki' });
  if ((alg === ES256) !== (key.asymmetricKeyType === 'ec')) throw Error('algorithm and key type differ');
  const id = body.credential.id;
  if (typeof id !== 'string' || !fromB64url(id)?.length || (authData.credentialId && b64url(authData.credentialId) !== id)) throw Error('credential id mismatch');
  if (store.data.keys.some(k => k.id === id)) throw Error('credential already registered');
  store.data.keys.push({ id, publicKey: b64url(publicKey), alg, counter: authData.signCount, createdAt: store.now(), name: String(body.name || '').slice(0, 60) });
  store.data.invite = null;
  return store.createSession();
}

function verifyLogin(store, body) {
  if (!store.consumeChallenge(body?.challenge, 'login')) throw Object.assign(Error('unknown challenge'), { status: 400 });
  const credential = body.credential || {}, r = credential.response || {};
  const key = store.data.keys.find(k => k.id === credential.id);
  if (!key) throw Object.assign(Error('unknown credential'), { status: 403 });
  const clientDataJSON = fromB64url(r.clientDataJSON), authenticatorData = fromB64url(r.authenticatorData), signature = fromB64url(r.signature);
  if (!clientDataJSON || !authenticatorData || !signature) throw Error('incomplete login response');
  checkClientData(clientDataJSON, 'webauthn.get', body.challenge);
  const authData = parseAuthenticatorData(authenticatorData);
  checkAuthenticator(authData);
  const publicKey = crypto.createPublicKey({ key: Buffer.from(key.publicKey, 'base64url'), format: 'der', type: 'spki' });
  const signed = Buffer.concat([authenticatorData, sha256(clientDataJSON)]);
  if (!crypto.verify('sha256', signed, publicKey, signature)) throw Object.assign(Error('bad signature'), { status: 403 });
  // 同期パスキーは0のまま．増える端末では巻き戻り(複製の疑い)を拒否する．
  if ((authData.signCount || key.counter) && authData.signCount <= key.counter) throw Object.assign(Error('sign counter did not increase'), { status: 403 });
  key.counter = authData.signCount;
  key.lastUsedAt = store.now();
  return store.createSession();
}

function sameOrigin(req) {
  return ORIGINS.has(req.get('origin'));
}

function register(app, { root, now }) {
  const store = new PasskeyStore(root, now);
  const setCookie = (res, token, maxAge) => res.set('Set-Cookie', `${COOKIE}=${token}; Path=/; Max-Age=${maxAge}; Secure; HttpOnly; SameSite=Strict`);
  app.get('/login', (_req, res) => res.set('Cache-Control', 'no-store').sendFile(path.join(__dirname, 'login.html')));
  app.get('/login.js', (_req, res) => res.set('Cache-Control', 'no-store').sendFile(path.join(__dirname, 'login.js')));
  const json = express.json({ limit: '32kb' });
  const guard = (req, res, next) => sameOrigin(req) && req.is('application/json') ? next() : res.sendStatus(403);
  app.post('/auth/register-options', guard, json, (req, res) => {
    if (!store.validInvite(req.body?.invite)) return res.sendStatus(403);
    try {
      res.json({ challenge: store.challenge('register'), rp: { id: RP_ID, name: 'QZSS監視' },
        user: { id: b64url(Buffer.from('qzss-ops-owner')), name: 'owner', displayName: 'QZSS監視の管理者' },
        pubKeyCredParams: [{ type: 'public-key', alg: ES256 }, { type: 'public-key', alg: RS256 }],
        timeout: CHALLENGE_MS, attestation: 'none',
        excludeCredentials: store.data.keys.map(k => ({ type: 'public-key', id: k.id })),
        authenticatorSelection: { residentKey: 'required', userVerification: 'required' } });
    } catch (e) { res.sendStatus(e.status || 400); }
  });
  app.post('/auth/login-options', guard, json, (_req, res) => {
    if (!store.data.keys.length) return res.status(409).json({ error: 'no passkey' });
    try {
      res.json({ challenge: store.challenge('login'), rpId: RP_ID, timeout: CHALLENGE_MS, userVerification: 'required',
        allowCredentials: store.data.keys.map(k => ({ type: 'public-key', id: k.id })) });
    } catch (e) { res.sendStatus(e.status || 400); }
  });
  for (const [route, verify] of [['/auth/register-verify', verifyRegistration], ['/auth/login-verify', verifyLogin]]) {
    app.post(route, guard, json, (req, res) => {
      try {
        const token = verify(store, req.body);
        setCookie(res, token, SESSION_MS / 1000).json({ ok: true });
      } catch (e) {
        console.error('passkey', route, e.message);
        res.sendStatus(e.status || 400);
      }
    });
  }
  app.post('/auth/logout', guard, (req, res) => {
    store.endSession(cookieValue(req, COOKIE));
    setCookie(res, '', 0).json({ ok: true });
  });
  return { store, authorized: req => store.sessionValid(cookieValue(req, COOKIE)) };
}

module.exports = { register, PasskeyStore, parseAuthenticatorData, RP_ID, ORIGINS, COOKIE };

// 登録リンクの発行：node ops/passkey-auth.js invite /ops-data
if (require.main === module && process.argv[2] === 'invite') {
  const store = new PasskeyStore(process.argv[3] || process.env.OPS_DATA || '/ops-data');
  const origin = [...ORIGINS][0];
  console.log(`${origin}/login#登録=${store.issueInvite()}`);
  console.log('有効期限は30分です．登録すると無効になります．');
}
