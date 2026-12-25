'use strict';
const express=require('express'),WebSocket=require('ws'),crypto=require('node:crypto'),fs=require('node:fs'),path=require('node:path');
const {Journal,compare}=require('./journal');
const {Monitor,jstDay}=require('./monitor');
const {Telemetry,ROLES}=require('./telemetry');
const {YouTubeControl}=require('./youtube');
const {YoutubeLatency}=require('./youtube-latency');
const analysisStatus=require('./analysis-status');
const {ServerLatency}=require('./server-latency');
const {DisplayState}=require('./display-state');
const {publicDashboard,isPublicStatus}=require('./public-dashboard');
const comparisonEnabled=process.env.OPS_CAPTURE_GCP==='true';
const root=process.env.OPS_DATA||'/ops-data';const journal=new Journal(path.join(root,'reports'));
const monitor=new Monitor(root),telemetry=new Telemetry(root),youtube=new YouTubeControl(root),youtubeLatency=new YoutubeLatency(root),displayState=new DisplayState(root);
const serverLatency=new ServerLatency(root,youtubeLatency.rows);
const app=express();app.disable('x-powered-by');
// Role-scoped ingestion accepts only numeric allowlisted metrics，never browser credentials．
app.post('/api/telemetry/:role',express.json({limit:'96kb'}),(req,res)=>{
 const role=req.params.role,token=process.env['OPS_METRICS_'+role.toUpperCase()+'_TOKEN'];
 const received=req.get('authorization')||'';
 if(!ROLES.includes(role)||!token||!crypto.timingSafeEqual(crypto.createHash('sha256').update(received).digest(),crypto.createHash('sha256').update('Bearer '+token).digest()))return res.sendStatus(401);
 try{telemetry.add(role,req.body);if(role==='stream'){youtubeLatency.add(req.body.youtubeTimings);displayState.add(req.body.displaySnapshot);}monitor.transition('host-'+role,'telemetry','online',Date.now(),'metrics-received');res.json({ok:true});}catch{res.sendStatus(400);}
});
app.post('/api/youtube/agent',express.json({limit:'64kb'}),(req,res)=>{
 const token=process.env.OPS_METRICS_STREAM_TOKEN,received=req.get('authorization')||'';
 if(!token||!crypto.timingSafeEqual(crypto.createHash('sha256').update(received).digest(),crypto.createHash('sha256').update('Bearer '+token).digest()))return res.sendStatus(401);
 try{res.json(youtube.report(req.body));}catch{res.sendStatus(400);}
});
// Public measurements，like the existing map latency API．Writes require the stream role token．
app.get('/api/youtube-latency-history',(_req,res)=>res.set('Cache-Control','no-store').json(youtubeLatency.rows));
app.get('/api/server-latency-history',(_req,res)=>res.set('Cache-Control','no-store').json(serverLatency.rows));
// 書体のファイルは公開ライセンスのWebフォントだけなので，ログイン画面や公開ページでも認証なしで読めるようにする．
app.use('/fonts',express.static(path.join(process.env.OPS_PUBLIC_DIR||'/app/public','fonts'),{maxAge:'30d',index:false}));
app.get('/latency.html',(_req,res)=>res.set('Cache-Control','no-store').sendFile(path.join(process.env.OPS_PUBLIC_DIR||'/app/public','latency.html')));
// Only app identity assets are public，so OS installers need no monitoring credentials．
for(const name of ['monitor.webmanifest','monitor-icon.svg','monitor-icon-180.png','monitor-icon-192.png','monitor-icon-512.png','monitor-icon-maskable.png','monitor-sw.js'])app.get('/'+name,(req,res)=>{if(!['status.shum10.com','127.0.0.1','localhost'].includes(req.hostname))return res.sendStatus(404);res.set('Cache-Control','no-store');if(name.endsWith('.webmanifest'))res.type('application/manifest+json');if(name==='monitor-sw.js')res.set('Service-Worker-Allowed','/');res.sendFile(path.join(__dirname,name));});
const expected=process.env.OPS_PASSWORD_SHA256||'';if(!/^[a-f0-9]{64}$/.test(expected))throw Error('OPS_PASSWORD_SHA256 required');
// 人が使う管理画面はパスキー．サーバー内部(127.0.0.1)の自動検査は従来のBasic認証を使う．
const passkeys=require('./passkey-auth').register(app,{root});
app.use((req,res,next)=>{res.set('Cache-Control','no-store');if(isPublicStatus(req)||passkeys.authorized(req))return next();const h=req.get('authorization')||'';let value='';try{value=Buffer.from(h.replace(/^Basic /,''),'base64').toString()}catch{}const i=value.indexOf(':');const ok=value.slice(0,i)===(process.env.OPS_USER||'qzss')&&crypto.timingSafeEqual(Buffer.from(crypto.createHash('sha256').update(value.slice(i+1)).digest('hex')),Buffer.from(expected));if(!ok){if(/^(127\.0\.0\.1|localhost)(:|$)/.test(req.get('host')||''))return res.status(401).set('WWW-Authenticate','Basic realm="QZSS review"').end();if(req.method==='GET'&&(req.get('accept')||'').includes('text/html'))return res.redirect(302,'/login?next='+encodeURIComponent(req.originalUrl));return res.sendStatus(401);}next();});
app.get('/manage/youtube',(_req,res)=>res.sendFile(path.join(__dirname,'dashboard.html')));
require('./reception-routes').register(app,{journal,root,latencyRows:()=>serverLatency.rows});
app.get('/api/youtube',(_req,res)=>res.json(youtube.view(true)));
function youtubeWrite(req,res,next){const origin=req.get('origin'),host=req.get('host');const expectedOrigin=(/^127\.0\.0\.1:|^localhost:/.test(host)?'http://':'https://')+host;if(origin!==expectedOrigin||req.get('x-qzss-csrf')!==youtube.csrf||!req.is('application/json'))return res.sendStatus(403);next();}
app.post('/api/youtube/template',youtubeWrite,express.json({limit:'24kb'}),(req,res)=>{try{res.json(youtube.draft(req.body));}catch(e){res.status(e.status||400).json({error:e.message});}});
app.post('/api/youtube/apply',youtubeWrite,express.json({limit:'4kb'}),(req,res)=>{try{res.json(youtube.apply(req.body));}catch(e){res.status(e.status||400).json({error:e.message});}});
app.get('/api/files',(_req,res)=>res.json(journal.files()));
app.get('/api/recording',async(req,res)=>{try{const rows=await journal.rows(String(req.query.file));const reports=rows.filter(r=>r.source==='oracle'&&!['Heartbeat','DecodeError'].includes(r.report.type));const total=reports.length;res.json({reports:reports.slice(-500),total,comparison:comparisonEnabled?compare(rows).slice(-500):[],comparisonEnabled});}catch{res.status(404).json({error:'recording not found'});}});
app.get('/dashboard',(_req,res)=>res.sendFile(path.join(__dirname,'dashboard.html')));
app.get('/dashboard-releases.json',(_req,res)=>res.sendFile(path.join(process.env.OPS_PUBLIC_DIR||'/app/public','releases.json')));
app.get('/monitor-pwa.js',(_req,res)=>res.sendFile(path.join(__dirname,'monitor-pwa.js')));
app.get('/dashboard-health.js',(_req,res)=>res.sendFile(path.join(__dirname,'dashboard-health.js')));
app.get('/youtube-view.js',(_req,res)=>res.sendFile(path.join(__dirname,'youtube-view.js')));
app.get('/infrastructure-view.js',(_req,res)=>res.sendFile(path.join(__dirname,'infrastructure-view.js')));
app.get('/display-view.js',(_req,res)=>res.sendFile(path.join(__dirname,'display-view.js')));
app.get('/analysis-view.js',(_req,res)=>res.sendFile(path.join(__dirname,'analysis-view.js')));
app.get('/frame-quality.js',(_req,res)=>res.sendFile(path.join(__dirname,'frame-quality.js')));
app.get('/uptime.js',(_req,res)=>res.sendFile(path.join(__dirname,'uptime.js')));
app.get('/dashboard-clock.js',(_req,res)=>res.sendFile(path.join(__dirname,'dashboard-clock.js')));
app.get('/dashboard.js',(_req,res)=>res.sendFile(path.join(__dirname,'dashboard.js')));
app.get('/dashboard.css',(_req,res)=>res.sendFile(path.join(__dirname,'dashboard.css')));
app.get('/api/dashboard',(req,res)=>{const day=String(req.query.day||jstDay(Date.now()));if(!/^\d{4}-\d{2}-\d{2}$/.test(day)||!Number.isFinite(Date.parse(day+'T00:00:00+09:00'))||jstDay(Date.parse(day+'T00:00:00+09:00'))!==day)return res.sendStatus(400);res.json(publicDashboard({...monitor.snapshot(day),analysis:analysisStatus.view(root),hosts:telemetry.snapshot(),youtube:youtube.view(),display:displayState.view(youtubeLatency.rows)}));});
// 受信の遅れ．何人が見ていても，地図サーバーへの問い合わせは約1秒に1回にまとめる．
let live={at:0,request:null};
app.get('/reception-live-view.js',(_req,res)=>res.sendFile(path.join(__dirname,'reception-live-view.js')));
app.get('/api/reception-live',async(_req,res)=>{
 if(!live.request||Date.now()-live.at>900){const request=fetch(process.env.OPS_RECEPTION_LIVE_URL||'https://oracle-review.eq.shum10.com/reception-live',{signal:AbortSignal.timeout(4000)}).then(r=>{if(!r.ok)throw Error('upstream');return r.json();});live={at:Date.now(),request};}
 try{const data=await live.request;res.json({...data,at:data.at+Math.max(0,Date.now()-live.at)});}catch{res.sendStatus(502);}
});
app.get('/api/status',(_req,res)=>res.json(status));
app.get('/',(_req,res)=>res.sendFile(path.join(__dirname,'review.html')));
app.get('/review.js',(_req,res)=>res.sendFile(path.join(__dirname,'review.js')));
app.get('/audit-results',(_req,res)=>res.sendFile(path.join(__dirname,'audit-results.html')));
app.get('/audit-results.js',(_req,res)=>res.sendFile(path.join(__dirname,'audit-results.js')));
app.get('/api/audit-results',async(_req,res)=>{
 const read=async name=>{try{return JSON.parse(await fs.promises.readFile(path.join(root,'audits',name),'utf8'));}catch{return null;}};
 const [model,browser]=await Promise.all([read('model-latest.json'),read('browser-latest.json')]);
 res.json({model,browser});
});
app.get('/audits/model-latest.json',(req,res,next)=>{if((req.get('Accept')||'').includes('text/html'))return res.redirect('/audit-results');next();});
app.use('/audits',express.static(path.join(root,'audits'),{index:false}));
app.use((req,res,next)=>{if(!['GET','HEAD'].includes(req.method))return res.sendStatus(405);if(req.path==='/index.html'&&req.query.sandbox!=='1')return res.sendStatus(403);next();});
app.use(express.static(process.env.OPS_PUBLIC_DIR||'/app/public',{index:false}));
const status={gcp:{connected:false,disabled:!comparisonEnabled}};let closing=false;
function connect(source,url){const ws=new WebSocket(url,{maxPayload:262144});status[source]={connected:false};ws.on('open',()=>{status[source]={...status[source],connected:true};if(source==='oracle')monitor.connection(source,true);});ws.on('message',data=>{const arrivedAt=Date.now();try{const report=JSON.parse(data);if(source==='oracle'){monitor.receive(source,report);serverLatency.add(report,arrivedAt);}status[source].lastReceived=Date.now();if(['Heartbeat','ReceiverStatus'].includes(report.type)){status[source].lastHeartbeat=Date.now()-(Number(report.ageMs)||0);status[source].serialConnected=report.serial_connected;}if(!journal.append(source,report,arrivedAt))status[source].lastSkipped=Date.now();}catch{status[source].parseError=Date.now();}});ws.on('error',()=>{});ws.on('close',()=>{if(source==='oracle')monitor.connection(source,false);status[source].connected=false;if(!closing)setTimeout(()=>connect(source,url),5000).unref();});return ws;}
const sockets=process.env.OPS_CAPTURE==='false'?[]:[...(comparisonEnabled?[connect('gcp','wss://eq.shum10.com/')]:[]),connect('oracle','wss://oracle-review.eq.shum10.com/')];
setInterval(()=>{const tmp=path.join(root,'capture-status.tmp');fs.promises.writeFile(tmp,JSON.stringify({at:Date.now(),sources:status}),{mode:0o600}).then(()=>fs.promises.rename(tmp,path.join(root,'capture-status.json'))).catch(()=>console.error('capture status write failed'));},30000).unref();
setInterval(()=>{try{for(const [role,host] of Object.entries(telemetry.snapshot()))if(host.latest&&host.stale)monitor.transition('host-'+role,'telemetry','offline',Date.now(),'metrics-timeout');monitor.tick();void monitor.notify(process.env.DISCORD_ALERT_WEBHOOK_URL);}catch{console.error('monitor-persist-failed');}},15000).unref();
const maintenance=setInterval(()=>Promise.resolve().then(()=>telemetry.prune()).then(()=>journal.prune(30)).catch(e=>console.error('retention-failed',e.code)),3600000);maintenance.unref();
const server=app.listen(Number(process.env.OPS_PORT ?? 8090),'0.0.0.0',()=>{console.log('Authenticated review service listening');if(process.send)process.send({port:server.address().port});});
process.on('SIGTERM',()=>{closing=true;monitor.save();sockets.forEach(s=>s.close());journal.pending.finally(()=>process.exit(0));});
