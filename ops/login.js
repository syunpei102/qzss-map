'use strict';
const button = document.querySelector('#sign-in');
const message = document.querySelector('#message');
const fragment = new URLSearchParams(location.hash.slice(1));
const invite = fragment.get('登録') || fragment.get('enroll');
const next = (() => {
  const value = new URLSearchParams(location.search).get('next') || '/dashboard';
  return value.startsWith('/') && !value.startsWith('//') ? value : '/dashboard';
})();
if (invite) {
  // 登録用の文字列を履歴やアドレスバーに残さない．
  history.replaceState(null, '', location.pathname + location.search);
  document.querySelector('#lead').textContent = 'この端末をパスキーとして登録します．登録後はこの端末でログインできます．';
  button.textContent = 'パスキーを登録';
}

async function post(action, body) {
  const response = await fetch('/auth/' + action, {
    method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw Object.assign(new Error('rejected'), { status: response.status });
  return response.json();
}

button.addEventListener('click', async () => {
  if (!window.PublicKeyCredential?.parseCreationOptionsFromJSON || !PublicKeyCredential.parseRequestOptionsFromJSON) {
    message.textContent = 'このブラウザーではパスキーを使えません．最新版のSafariかChromeで開いてください．';
    return;
  }
  const mode = invite ? 'register' : 'login';
  button.disabled = true;
  message.textContent = '';
  try {
    const options = await post(mode + '-options', { invite });
    const credential = invite
      ? await navigator.credentials.create({ publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(options) })
      : await navigator.credentials.get({ publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(options) });
    await post(mode + '-verify', { invite, challenge: options.challenge, credential: credential.toJSON(), name: navigator.platform || '' });
    location.replace(next);
  } catch (error) {
    message.textContent = invite
      ? '登録できませんでした．登録リンクの有効期限(30分)が切れていないか確認してください．'
      : error.status === 409 ? 'まだパスキーが登録されていません．管理者に登録リンクの発行を依頼してください．'
      : 'ログインできませんでした．登録済みの端末とパスキーを確認してください．';
  } finally {
    button.disabled = false;
  }
});
