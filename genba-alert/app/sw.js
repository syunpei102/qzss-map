// つながらないときも画面の枠だけは開き，「通信できません」と出せるようにする．
// 警報や安否(/api/)は絶対にためない．古い状況を，今のものと見間違えるため
const NAME='genba-1',SHELL=['/','/fonts/NotoSansJP-400.woff2','/fonts/NotoSansJP-700.woff2','/fonts/Roboto-400.woff2','/fonts/Roboto-700.woff2'];
addEventListener('install',e=>e.waitUntil(caches.open(NAME).then(c=>c.addAll(SHELL)).then(()=>skipWaiting())));
addEventListener('activate',e=>e.waitUntil(caches.keys().then(l=>Promise.all(l.filter(k=>k!==NAME).map(k=>caches.delete(k)))).then(()=>clients.claim())));
addEventListener('fetch',e=>{const u=new URL(e.request.url);if(e.request.method!=='GET'||u.origin!==location.origin||!SHELL.includes(u.pathname))return;
  e.respondWith(caches.open(NAME).then(async c=>{                 // 画面は，まず新しいものを取りに行く．5秒で来なければ，ためたものを出す
    const old=await c.match(u.pathname);if(old&&u.pathname!=='/')return old;
    try{const r=await fetch(e.request,old?{signal:AbortSignal.timeout(5000)}:{});if(r.ok)await c.put(u.pathname,r.clone());return r.ok||!old?r:old}catch(x){if(old)return old;throw x}}))});
