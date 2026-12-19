'use strict';
const { test } = require('node:test'), a = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto'), http = require('node:http'), { fork } = require('node:child_process');
const express = require('express');
const passkey = require('../ops/passkey-auth');

const ORIGIN = 'https://status.shum10.com';
const sha256 = b => crypto.createHash('sha256').update(b).digest();

// 端末側(認証器)の動作を再現する．
function authenticator({ rpId = 'shum10.com', flags = 0x05, counter = 0 } = {}) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const id = crypto.randomBytes(16);
  let count = counter;
  const authData = (attested) => {
    const head = Buffer.alloc(37);
    sha256(Buffer.from(rpId)).copy(head, 0);
    head[32] = flags | (attested ? 0x40 : 0);
    head.writeUInt32BE(count, 33);
    if (!attested) return head;
    const len = Buffer.alloc(2); len.writeUInt16BE(id.length);
    return Buffer.concat([head, Buffer.alloc(16), len, id, Buffer.from([0xa0])]);
  };
  const client = (type, challenge, origin = ORIGIN) => Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  return {
    id: id.toString('base64url'),
    create(challenge, origin) {
      return { id: id.toString('base64url'), rawId: id.toString('base64url'), type: 'public-key', response: {
        clientDataJSON: client('webauthn.create', challenge, origin).toString('base64url'),
        authenticatorData: authData(true).toString('base64url'),
        publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'), publicKeyAlgorithm: -7 } };
    },
    get(challenge, { origin, tamper = false, step = 0 } = {}) {
      count += step;
      const data = authData(false), cd = client('webauthn.get', challenge, origin);
      const signature = crypto.sign('sha256', Buffer.concat([data, sha256(cd)]), privateKey);
      if (tamper) signature[signature.length - 1] ^= 1;
      return { id: id.toString('base64url'), rawId: id.toString('base64url'), type: 'public-key', response: {
        clientDataJSON: cd.toString('base64url'), authenticatorData: data.toString('base64url'), signature: signature.toString('base64url') } };
    },
  };
}

async function harness() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qzss-passkey-'));
  const app = express();
  const auth = passkey.register(app, { root });
  app.get('/private', (req, res) => auth.authorized(req) ? res.send('ok') : res.sendStatus(401));
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const post = (route, body, headers = {}) => fetch(base + route, { method: 'POST', headers: { 'content-type': 'application/json', origin: ORIGIN, ...headers }, body: JSON.stringify(body) });
  const cookieOf = res => (res.headers.get('set-cookie') || '').split(';')[0];
  return { root, auth, base, post, cookieOf, close: () => server.close() };
}

test('a passkey can be registered only with a fresh invitation, and then logs in', async () => {
  const h = await harness();
  try {
    const device = authenticator();
    a.equal((await h.post('/auth/register-options', { invite: 'wrong' })).status, 403);
    a.equal((await h.post('/auth/login-options', {})).status, 409, 'nothing registered yet');
    const invite = new passkey.PasskeyStore(h.root).issueInvite(); // 別プロセス(コマンド)が発行する
    const options = await (await h.post('/auth/register-options', { invite })).json();
    a.equal(options.rp.id, 'shum10.com');
    a.equal(options.authenticatorSelection.userVerification, 'required');
    const registered = await h.post('/auth/register-verify', { invite, challenge: options.challenge, credential: device.create(options.challenge) });
    a.equal(registered.status, 200);
    const cookie = h.cookieOf(registered);
    a.match(registered.headers.get('set-cookie'), /^__Host-qzss-ops-session=[^;]+; Path=\/; Max-Age=2592000; Secure; HttpOnly; SameSite=Strict$/);
    a.equal((await fetch(h.base + '/private', { headers: { cookie } })).status, 200);
    a.equal((await h.post('/auth/register-options', { invite })).status, 403, 'the invitation is single-use');
    a.doesNotMatch(fs.readFileSync(path.join(h.root, 'passkeys.json'), 'utf8'), new RegExp(invite), 'only a hash is stored');

    const login = await (await h.post('/auth/login-options', {})).json();
    a.deepEqual(login.allowCredentials.map(c => c.id), [device.id]);
    const ok = await h.post('/auth/login-verify', { challenge: login.challenge, credential: device.get(login.challenge) });
    a.equal(ok.status, 200);
    const again = await h.post('/auth/login-verify', { challenge: login.challenge, credential: device.get(login.challenge) });
    a.equal(again.status, 400, 'a challenge cannot be replayed');
    const session = h.cookieOf(ok);
    a.equal((await h.post('/auth/logout', {}, { cookie: session })).status, 200);
    a.equal((await fetch(h.base + '/private', { headers: { cookie: session } })).status, 401, 'logout ends the session');
  } finally { h.close(); }
});

test('forged or mismatched passkey responses are rejected', async () => {
  const h = await harness();
  try {
    const device = authenticator();
    const invite = h.auth.store.issueInvite();
    const reg = await (await h.post('/auth/register-options', { invite })).json();
    a.equal((await h.post('/auth/register-verify', { invite, challenge: reg.challenge, credential: device.create(reg.challenge) })).status, 200);
    const attempt = async (credentialFor, headers) => {
      const o = await (await h.post('/auth/login-options', {})).json();
      return (await h.post('/auth/login-verify', { challenge: o.challenge, credential: credentialFor(o.challenge) }, headers)).status;
    };
    a.equal(await attempt(c => device.get(c, { tamper: true })), 403, 'bad signature');
    a.equal(await attempt(c => device.get(c, { origin: 'https://evil.example' })), 400, 'phishing origin');
    a.equal(await attempt(c => authenticator().get(c)), 403, 'unregistered device');
    a.equal(await attempt(c => device.get(c), { origin: 'https://evil.example' }), 403, 'cross-site request');
    a.equal(await attempt(c => device.get(c)), 200);
    const otherRp = authenticator({ rpId: 'evil.example' }), noUv = authenticator({ flags: 0x01 });
    for (const bad of [otherRp, noUv]) {
      const inv = h.auth.store.issueInvite();
      const o = await (await h.post('/auth/register-options', { invite: inv })).json();
      a.equal((await h.post('/auth/register-verify', { invite: inv, challenge: o.challenge, credential: bad.create(o.challenge) })).status, 400);
    }
  } finally { h.close(); }
});

test('a counting authenticator cannot go backwards', async () => {
  const h = await harness();
  try {
    const device = authenticator({ counter: 5 });
    const invite = h.auth.store.issueInvite();
    const reg = await (await h.post('/auth/register-options', { invite })).json();
    await h.post('/auth/register-verify', { invite, challenge: reg.challenge, credential: device.create(reg.challenge) });
    const tryLogin = async step => { const o = await (await h.post('/auth/login-options', {})).json(); return (await h.post('/auth/login-verify', { challenge: o.challenge, credential: device.get(o.challenge, { step }) })).status; };
    a.equal(await tryLogin(1), 200);
    a.equal(await tryLogin(0), 403, 'same counter suggests a cloned key');
  } finally { h.close(); }
});

test('browsers on the public domain are sent to the passkey login instead of a password prompt', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qzss-passkey-http-'));
  const child = fork(path.join(__dirname, '../ops/server.js'), [], { env: { ...process.env, OPS_DATA: root, OPS_CAPTURE: 'false', OPS_PORT: '0', OPS_USER: 'review',
    OPS_PASSWORD_SHA256: crypto.createHash('sha256').update('test-only').digest('hex'), OPS_PUBLIC_DIR: path.join(__dirname, '../public') }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  const request = (url, headers) => new Promise((resolve, reject) => { const req = http.request(new URL(url), { headers }, res => { res.resume(); res.on('end', () => resolve(res)); }); req.on('error', reject); req.end(); });
  try {
    const port = await new Promise((resolve, reject) => { const t = setTimeout(() => reject(Error('timeout')), 10000); child.once('message', m => { clearTimeout(t); resolve(m.port); }); child.once('exit', () => reject(Error('server failed'))); });
    const base = 'http://127.0.0.1:' + port, publicHost = { Host: 'status.shum10.com' };
    const page = await request(base + '/manage/reception', { ...publicHost, Accept: 'text/html' });
    a.equal(page.statusCode, 302);
    a.equal(page.headers.location, '/login?next=%2Fmanage%2Freception');
    const api = await request(base + '/api/reception-timing', publicHost);
    a.equal(api.statusCode, 401);
    a.equal(api.headers['www-authenticate'], undefined, 'no browser password dialog');
    a.equal((await request(base + '/login', publicHost)).statusCode, 200);
    const internal = await request(base + '/manage/reception', { Accept: 'text/html' });
    a.equal(internal.statusCode, 401, 'the internal screen check still uses Basic authentication');
    a.match(internal.headers['www-authenticate'], /^Basic/);
    const basic = await request(base + '/manage/reception', { ...publicHost, Authorization: 'Basic ' + Buffer.from('review:test-only').toString('base64') });
    a.equal(basic.statusCode, 200, 'machine clients with the password keep working');
  } finally { child.kill(); }
});
