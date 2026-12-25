const express = require("express");
const { EarthquakeReceptions, TsunamiRevisions, reportGroupKey, updateActiveReports, pruneExpiredReports, isSupersededEarthquakeReport } = require("./report-state");
const { spawn } = require("node:child_process");
const DisplayEvents = require("./public/display-events");
const ReportTtl = require("./public/report-ttl");
const InformationSettings = require("./public/information-settings");
const TrainingReportFilter = require("./public/training-report-filter");
const EewDisplay = require("./public/eew-display");
const { ashIssueKey, ashNotificationBody } = require("./ash-notification");
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { performance } = require("node:perf_hooks");
const WebSocket = require("ws");
const webPushLibrary = require("web-push");
const { createPushTransport } = require("./push-transport");
const compression = require("compression");
const { Storage } = require("@google-cloud/storage");
const { createSerialQueue, createDebouncedTask } = require("./persist-queue");
const { DeviceCommandQueue } = require("./device-commands");
const { isDeviceOnline } = require("./device-status");
const guards = require("./request-guards");
const { verifyKey, InteractionType, InteractionResponseType, InteractionResponseFlags } = require("discord-interactions");

// ==== 設定 ====
// ローカルでもCloud Run上でも同じコードで動くように、
// 静的ファイル配信・WebSocket配信・受信API(/ingest)を
// すべて同じHTTPサーバー/ポートにまとめている。
const LISTEN = guards.resolveListenConfig(process.env);
if (LISTEN.error) {
  console.error(`❌ ${LISTEN.error}`);
  process.exit(1);
}
const PORT = LISTEN.port;
const INGEST_TOKEN = (process.env.INGEST_TOKEN || "").trim();
const FIFO_PATH = path.resolve(__dirname, "qzss_pipe");
const PUBLIC_DIR = path.resolve(__dirname, "public");

const app = express();
// Cloud Run(K_SERVICE)ではGoogleのフロント1段だけを信頼し，レート制限のクライアントIPに使う
if (process.env.K_SERVICE) app.set("trust proxy", 1);
// 市区町村境界データ(municipalities.geojson、数MB)を素で返すと
// 特にモバイル回線で初回読み込みが遅くなるため、gzip圧縮する
app.use(compression());
// 地図データ(pmtiles/geojson)は展示中・運用中はほぼ変化しないため、
// ブラウザに一定時間キャッシュさせて往復を減らす(ラズパイのループバック
// (kiosk表示)では無視できるコストだが、Cloud Run経由のWeb配信では
// 地味に効いてくる)。
//
// 注意: immutable指定はあえて付けていない。immutableにすると
// キャッシュ有効期間中はブラウザが確認リクエストすら送らなくなり、
// こちらがデータを更新しても同じファイル名のままだと最大キャッシュ
// 期間ぶん反映が遅れて気づけない、という事故が起きうる。maxAgeだけに
// しておけば、期限が切れた際にブラウザが軽い確認(If-None-Match等)を
// 送り、中身が同じならほぼノーコストな304応答、変わっていれば自動的に
// 新しい内容を取得する(=更新の反映漏れが起きない)。1日程度に留め、
// 万一のズレも自動的に解消されるようにする
app.use('/data', express.static(path.join(PUBLIC_DIR, 'data'), {
  maxAge: '1d',
}));
// vendor/(maplibre-gl・pmtilesのライブラリ本体)とstyle.jsonも、/dataと
// 同じくデプロイ時以外はほぼ変化しないため同じ1日キャッシュを付ける。
// 以前はここが未設定(=キャッシュ無し)だったため、地図を開くたびに
// 数百KBのvendorライブラリの確認リクエストが毎回発生していた
// (中身が同じなら304で軽いとはいえ、往復自体は毎回発生する)。
// main.js/index.html/sw.js等は更新頻度が高いため、意図的にこの対象に
// 含めず従来通りキャッシュ無しのままにする(上のコメント参照)
app.use('/vendor', express.static(path.join(PUBLIC_DIR, 'vendor'), {
  maxAge: '1d',
}));
// Webフォント(public/fonts/)は版番号付きのフォルダーに置き，中身を変えるときは
// フォルダー名ごと変える．同じ名前のまま変わることはないので長めにキャッシュする
app.use('/fonts', express.static(path.join(PUBLIC_DIR, 'fonts'), {
  maxAge: '30d',
}));
// 音声アナウンスの部品も版番号付きのフォルダー(public/voice/nemo-2など)に置く．
// 一覧(manifest.json)だけは差し替えに気づけるよう短くする．
app.use('/voice', express.static(path.join(PUBLIC_DIR, 'voice'), {
  maxAge: '30d',
  setHeaders: (res, file) => { if (file.endsWith('.json')) res.set('Cache-Control', 'public, max-age=300'); },
}));
app.get('/style.json', (req, res) => {
  res.set('Cache-Control', 'public, max-age=86400');
  res.sendFile(path.join(PUBLIC_DIR, 'style.json'));
});
// info.shum10.com は地図ではなく紹介サイト(public/info.html)を配信する。
// eq.shum10.com など他のホストは従来通り地図(index.html)を配信する。
// 下の express.static が / に対して index.html を返してしまう前に、
// info ホストのときだけルート / を紹介サイトへ差し替える(同じ
// qzss-map サービスをホスト名で振り分ける)。静的アセット(main.js等)は
// 紹介サイトは自己完結のため参照しない=そのまま静的配信に流れても無害
app.get('/', (req, res, next) => {
  if (req.hostname === 'info.shum10.com') {
    return res.sendFile(path.join(PUBLIC_DIR, 'info.html'));
  }
  next();
});
app.use(express.static(PUBLIC_DIR));
// Discord Interactionsの署名検証には生のリクエストボディが要る。
// express.jsonのverifyフックでパースする前の生バイト列を控えておく
// (他のルートはreq.bodyだけ使うので、この変更による影響は無い)
app.use(express.json({
  limit: "256kb",
  verify: (req, res, buf) => { req.rawBody = buf; },
}));

const NOTIFICATION_BACKEND_URL = (process.env.NOTIFICATION_BACKEND_URL || '').trim();
app.use(require('./notification-backend').createNotificationBackend(NOTIFICATION_BACKEND_URL));

// ==== プッシュ通知(Web Push) ====
// VAPID鍵は `npx web-push generate-vapid-keys` で生成し、環境変数で渡す。
// 未設定でも他の機能(地図表示・WebSocket)には影響しない(通知だけ無効になる)。
const VAPID_PUBLIC_KEY = (process.env.VAPID_PUBLIC_KEY || "").trim();
const VAPID_PRIVATE_KEY = (process.env.VAPID_PRIVATE_KEY || "").trim();
const PUSH_ENABLED = process.env.QZSS_PUSH_PAUSED !== "true" && !!(VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY);
const webpush = PUSH_ENABLED ? createPushTransport(webPushLibrary, {
  subject: "mailto:qzss-map@example.com",
  publicKey: VAPID_PUBLIC_KEY,
  privateKey: VAPID_PRIVATE_KEY,
}) : webPushLibrary;
if (!PUSH_ENABLED) {
  console.warn("⚠️ VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY が未設定です。プッシュ通知は無効化されます。");
}

// 以前はメモリ上にのみ保持していたため、Cloud Runの再デプロイ・再起動の
// たびに登録者全員の購読情報が消え、通知が届かなくなっていた
// (デプロイするたびに毎回「通知を有効にする」を押し直してもらう必要が
// あった)。他の状態(activeReports・latencyHistory等)と同じGCS/
// ローカルファイル永続化に乗せ、再デプロイを挟んでも購読が維持される
// ようにする
const pushSubscriptions = new Map(); // endpoint -> subscription object
const PUSH_SUBSCRIPTIONS_STATE_FILE = "push_subscriptions.json";
const MAX_PUSH_SUBSCRIPTIONS = Number(process.env.MAX_PUSH_SUBSCRIPTIONS) || 5000;
const pushSubscribeLimiter = guards.createRateLimiter({ windowMs: 60 * 1000, max: 10 });
const pushTestLimiter = guards.createRateLimiter({ windowMs: 60 * 60 * 1000, max: 1 });

async function loadPushSubscriptions() {
  const restored = await loadPersistedJson(PUSH_SUBSCRIPTIONS_STATE_FILE);
  if (restored && typeof restored === "object") {
    for (const [endpoint, sub] of Object.entries(restored)) pushSubscriptions.set(endpoint, sub);
    console.log(`♻️  プッシュ通知の購読情報を復元しました(${pushSubscriptions.size}件)`);
  }
}

function persistPushSubscriptions() {
  persistJson(PUSH_SUBSCRIPTIONS_STATE_FILE, Object.fromEntries(pushSubscriptions));
}

app.post("/push/subscribe", (req, res) => {
  if (!pushSubscribeLimiter(req.ip)) return res.status(429).json({ error: "too many requests" });
  const checked = guards.validatePushSubscription(req.body);
  if (!checked.ok) return res.status(400).json({ error: checked.error });
  const sub = checked.subscription;
  if (!pushSubscriptions.has(sub.endpoint) && pushSubscriptions.size >= MAX_PUSH_SUBSCRIPTIONS) {
    return res.status(503).json({ error: "subscription limit reached" });
  }
  const changed = JSON.stringify(pushSubscriptions.get(sub.endpoint)) !== JSON.stringify(sub);
  pushSubscriptions.set(sub.endpoint, sub);
  if (changed) persistPushSubscriptions();
  console.log(`🔔 プッシュ通知を購読登録しました(現在 ${pushSubscriptions.size} 件)`);
  res.status(201).json({ ok: true });
});

app.post("/push/unsubscribe", (req, res) => {
  const endpoint = req.body && typeof req.body.endpoint === "string" ? req.body.endpoint : null;
  if (endpoint && pushSubscriptions.delete(endpoint)) persistPushSubscriptions();
  res.status(204).end();
});

app.get("/push/vapid-public-key", (req, res) => {
  res.json({ publicKey: VAPID_PUBLIC_KEY, enabled: PUSH_ENABLED });
});

// 運用者が明示的に実行した場合のみ，全購読端末へ災害情報と区別できる試験通知を1回送る．
app.post("/admin/push-test", async (req, res) => {
  const supplied = req.get("X-Api-Key") || "";
  const expected = Buffer.from(INGEST_TOKEN);
  const actual = Buffer.from(supplied);
  if (!INGEST_TOKEN || expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
    return res.status(401).json({ error: "unauthorized" });
  }
  if (!PUSH_ENABLED) return res.status(503).json({ error: "push is disabled" });
  if (!pushTestLimiter("all")) return res.status(429).json({ error: "try again later" });
  const payload = JSON.stringify({
    title: "【テスト通知】QZSSマップ",
    body: "本番環境からの配信確認です．災害情報ではありません．",
    tag: "qzss-push-test",
  });
  const result = { subscriptions: pushSubscriptions.size, accepted: 0, failed: 0 };
  for (const [endpoint, sub] of pushSubscriptions) {
    try {
      await webpush.sendNotification(sub, payload);
      result.accepted++;
    } catch (err) {
      result.failed++;
      if (err.statusCode === 404 || err.statusCode === 410) {
        pushSubscriptions.delete(endpoint);
        persistPushSubscriptions();
      }
      console.error("⚠️ テスト通知の送信に失敗しました:", err.statusCode || err.message);
    }
  }
  console.log(`🔔 テスト通知: 購読${result.subscriptions}件，送信受理${result.accepted}件，失敗${result.failed}件`);
  res.json(result);
});

// 地図に表示している対象(緊急地震速報・震源・震度速報・津波・
// 南海トラフ・火山・降灰・気象警報・洪水)を全て通知する。ラズパイ側で
// 既に重要度フィルタ済みなので、届いた時点でカテゴリを絞る必要はほぼ
// ないが、念のためHeartbeat等を除外する。台風(12)は表示自体をしない
// ため通知もしない。
const PUSH_NOTIFY_CATEGORY_NOS = new Set([1, 2, 3, 4, 5, 6, 8, 9, 10, 11]);

// 衛星は同一の通報を配信終了条件を満たすまで数分〜数時間おきに繰り返し
// 配信する仕様のため、受信機(ラズパイ)側の重複排除は「直近5分以内に
// 送った同じ内容」しか覚えない(意図的に短い。ずっと続いている警報かの
// 確認も兼ねる)。このため受信機のプロセスが再起動する(OTA更新・
// クラッシュ・今回行ったHDMI設定変更に伴う再起動など)と、直前まで
// 何時間も抑制され続けていた同じ内容の再送を「初めて見た」と誤認し、
// 何時間も前に発表・解除済みの古い情報をプッシュ通知してしまうバグが
// 実機で確認された。受信機側の状態(プロセス再起動で消える)に頼らず、
// サーバー側で「その通報自体が申告している発表時刻」を見て、あまりに
// 古い(=もう何度も通知済みのはずの)ものは通知しないようにする
const STALE_NOTIFICATION_THRESHOLD_MS = 30 * 60 * 1000; // 30分

function reportEffectiveTimeMs(report) {
  const raw = report && report.report_time;
  if (typeof raw !== "string") return null;
  // report_time はタイムゾーン指定なしのISO文字列(UTC)で届く。指定が
  // 無いとJSはブラウザ/サーバーのローカルタイムゾーンとして解釈してしまう
  // (Cloud Run/ラズパイは基本UTCだが、環境依存にしないよう明示的にZを補う)
  const iso = /[zZ]|[+-]\d\d:\d\d$/.test(raw) ? raw : `${raw}Z`;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t;
}

function isStaleForNotification(report) {
  const t = reportEffectiveTimeMs(report);
  if (t === null) return false; // 発表時刻を持たない種別(Jアラート等)は対象外
  return Date.now() - t > STALE_NOTIFICATION_THRESHOLD_MS;
}

function shouldNotify(report) {
  if (NOTIFICATION_BACKEND_URL || !PUSH_ENABLED || !report) return false;
  if (!InformationSettings.isEnabled(report, informationCategorySettings)) return false;
  if (report.type === "Heartbeat" || report.type === "DecodeError") return false;
  if (!report.is_test_data && isStaleForNotification(report)) return false;
  // 訓練放送(DCRはreport_classification_no===7、DCX/LアラートJアラートは
  // a1_message_type==='Test')は、地図側(public/main.jsのrenderReport)
  // がshowTrainingBroadcastsに従って表示するかどうかを決めているのに、
  // プッシュ通知はその設定に関わらず常に送っていた。訓練放送の表示を
  // OFFにしているのに通知だけ届き、地図で確認すると何も描画されていない
  // (=通知とmapの表示が食い違う)という紛らわしい状態になっていたため、
  // 通知も同じ設定に従わせる。通知には拠点(device)の紐付けが無いため、
  // 全体設定(globalShowTrainingBroadcasts)を見る
  const isOfficialTrainingBroadcast = TrainingReportFilter.isOfficialTraining(report);
  if (isOfficialTrainingBroadcast && !globalShowTrainingBroadcasts) return false;
  if (!TrainingReportFilter.shouldProcess(report)) return false;
  // 北西太平洋津波情報(6)は、沿岸域・高さ・到達予想時刻が全て「不明」だと
  // 地図にもパネルにも表示しない(public/main.jsのtsunamiInfoHasLocation
  // 参照)。表示しないのに通知だけ届くと、開いても何も確認できず紛らわしい
  // ため、取消・解除(isEndSignal)以外はここでも同じ条件で通知を止める
  if (report.disaster_category_no === 6 && !isEndSignal(report) && !tsunamiInfoHasLocation(report)) return false;
  // Lアラートと自治体情報は画面下のバナーで伝え，プッシュ通知には使わない．
  const isLalertReport = report.type === "QzssDcxLAlert" || report.type === "QzssDcxMTInfo";
  // Lアラートと自治体情報は下部バナー専用．端末へのプッシュは送らない．
  if (isLalertReport) return false;
  if (report.type === "QzssDcxJAlert") return true;
  return PUSH_NOTIFY_CATEGORY_NOS.has(report.disaster_category_no);
}

// public/main.jsの同名関数と同じ判定(北西太平洋津波情報6の沿岸域・
// 高さ・到達予想時刻がいずれか分かっているか)。パネル表示・プッシュ
// 通知の両方でこの判定を揃える必要があるため、サーバー側にも複製する
// (クライアント専用コードをrequireする構成ではないため)
function tsunamiInfoHasLocation(report) {
  const known = (arr) => (arr || []).some((v) => v && v !== "Unknown" && v !== "不明");
  return known(report.coastal_regions || report.coastal_regions_en)
    || known(report.tsunami_heights || report.tsunami_heights_en)
    || (report.expected_tsunami_arrival_times || []).some(Boolean);
}

const JALERT_HAZARD_JA = {
  "Missile attack": "ミサイル発射",
  "Air strike": "航空攻撃",
  "Guerrilla attack": "ゲリラ・特殊部隊による攻撃",
  "Terrorism": "テロ",
  "Chemical attack": "化学攻撃",
  "Attack with nuclear weapons": "核攻撃",
  "Earthquake": "地震",
  "Tsunami": "津波",
  "Volcano eruption": "火山噴火",
  "Safety warning": "安全に関する警告",
};

// Lアラート(地方公共団体からの災害情報)は180種類近いCAP標準の災害種別を
// 取りうるが、日本の市区町村が実際に発信するものはこの範囲にほぼ収まる。
// 未知の種別は英語のまま表示する(Jアラートと同じフォールバック方針)
const LALERT_HAZARD_JA = {
  "Earthquake": "地震",
  "Tsunami": "津波",
  "Tidal wave": "高波",
  "Flood": "洪水",
  "Coastal flooding": "高潮",
  "Rainfall": "大雨",
  "Debris flow": "土石流",
  "Landslide": "地すべり",
  "Crack in the ground / sinkhole": "地割れ・陥没",
  "Avalanche risk": "雪崩",
  "Snowdrifts": "吹きだまり",
  "Snow storm / blizzard": "暴風雪",
  "Snowfall": "大雪",
  "Volcano eruption": "火山噴火",
  "Ash fall": "降灰",
  "Lava flow": "溶岩流",
  "Pyroclastic flow": "火砕流",
  "Volcanic mud flow": "融雪型火山泥流",
  "Tornado": "竜巻",
  "Tropical cyclone (typhoon)": "台風",
  "Storm or thunderstorm": "暴風・雷",
  "Wind / wave / storm surge": "強風・高波・高潮",
  "Lightning": "雷",
  "Hail": "ひょう",
  "Structure fire / Industrial fire": "火災",
  "Forest fire": "林野火災",
  "Building collapse": "建物倒壊",
  "Dam failure or bursting of a dam": "ダム決壊",
  "Dike failure or bursting of a dike": "堤防決壊",
  "Life Threatening situation": "生命に関わる状況",
  "Safety warning": "安全に関する警告",
};

// 通知だけを見て「Lアラートなのか気象警報なのか」「新規発表なのか解除
// なのか」が分かるようにする。以前は情報源ごとに書式がバラバラ(Lアラート
// だけ解除を扱っていて、気象警報・その他DCRは新規発表と解除の区別が
// タイトルに一切出ず、本文側も「キャンセル報」とだけ表示され「何が」
// 解除されたのか分からなかった)だったのを統一する。
// 気象警報は1通に複数の災害種別(例: 大雨警報・洪水警報)を同時に含み
// うるため、「気象警報・注意報」という総称だけでは具体的に何が起きて
// いるのか通知だけでは分からない、という指摘を受けて種別名を直接出す
function notificationTitleFor(report) {
  const isCancel = report.information_type_no === 2 || report.a1_message_type === "All Clear";
  const statusSuffix = isCancel ? "(解除)" : "";
  let title;
  if (report.type === "QzssDcxJAlert") {
    title = `Jアラート: ${JALERT_HAZARD_JA[report.a4_hazard_type] || report.a4_hazard_type || "緊急情報"}${statusSuffix}`;
  } else if (report.type === "QzssDcxLAlert" || report.type === "QzssDcxMTInfo") {
    const label = report.type === "QzssDcxMTInfo" ? "自治体情報" : "Lアラート";
    const hazard = LALERT_HAZARD_JA[report.a4_hazard_type] || report.a4_hazard_type || "災害情報";
    title = `${label}: ${hazard}${statusSuffix}`;
  } else if (report.disaster_category_no === 10) {
    const subs = [...new Set(report.weather_related_disaster_sub_categories || [])];
    title = `気象: ${subs.length ? subs.join("・") : "気象警報・注意報"}${statusSuffix}`;
  } else {
    const titles = {
      1: "緊急地震速報", 2: "震源に関する情報", 3: "震度速報", 5: "津波情報",
      4: "南海トラフ地震関連情報", 6: "津波情報", 8: "噴火警報・予報", 9: "降灰予報", 11: "洪水予報",
    };
    // 津波は警報レベル(大津波警報/津波警報/津波注意報)自体が既に具体的な
    // ので、総称の「津波情報」より優先してそのまま使う
    const base = report.tsunami_warning_code?.replace(/：発表$/, '') || titles[report.disaster_category_no] || report.disaster_category || "防災情報";
    title = `${base}${isCancel && report.disaster_category_no === 1 ? "(取消)" : statusSuffix}`;
  }
  if (report.is_test_data) return `[テスト]${title}`;
  // report_classification_no===7は衛星から実際に配信される公式の訓練/試験放送
  // (自分で送るテストデータとは別物)。本物の警報と見分けがつくようにする
  if (TrainingReportFilter.isOfficialTraining(report)) return `[訓練]${title}`;
  return title;
}

// 以前は解除・取消(information_type_no===2)の通報だと、対象地域や
// 種別を一切見ずに一律「キャンセル報」とだけ表示していたため、通知欄
// だけでは「何が」解除されたのか分からなかった。解除信号でも通常通り
// 対象地域・種別の詳細を組み立て、頭に「解除: 」を付けるだけにする
function notificationBodyFor(report) {
  const isCancel = report.information_type_no === 2 || report.a1_message_type === "All Clear";
  if (report.disaster_category_no === 1) {
    const epicenter = typeof report.seismic_epicenter === "string" ? report.seismic_epicenter.trim() : "";
    if (isCancel) return "緊急地震速報を取り消しました．";
    const predicted = EewDisplay.predictedIntensity(report, { maximumOnly: true });
    const intensity = predicted ? `予想最大震度${predicted}．` : "";
    const location = EewDisplay.isAssumptive(report)
      ? (epicenter ? `${epicenter}付近で強い揺れ．` : "震源地を確認中．")
      : (epicenter ? `${epicenter}で地震．` : "震源地を確認中．");
    return `${location}${intensity}`;
  }
  const detail = notificationBodyDetail(report);
  return isCancel ? `解除: ${detail}` : detail;
}

function notificationBodyDetail(report) {
  if (report.type === "QzssDcxJAlert") {
    const areas = report.ex9_target_area_list_ja || [];
    return areas.length ? areas.slice(0, 5).join("・") + (areas.length > 5 ? " 他" : "") : "アプリを開いて確認してください。";
  }
  if (report.type === "QzssDcxLAlert" || report.type === "QzssDcxMTInfo") {
    if (report.ex1_target_area_ja) return report.ex1_target_area_ja;
    if (typeof report.a14_ellipse_semi_major_axis === "number") {
      return `半径約${Math.round(report.a14_ellipse_semi_major_axis)}km圏内`;
    }
    return "アプリを開いて確認してください。";
  }
  if (report.seismic_epicenter) {
    const mag = report.magnitude ? ` M${report.magnitude}` : "";
    return `${report.seismic_epicenter}${mag}`;
  }
  if (report.tsunami_warning_code) return report.tsunami_warning_code.replace(/：発表$/, '');
  if (report.disaster_category_no === 10) {
    const regions = (report.weather_forecast_regions || []).join("・");
    const subs = [...new Set(report.weather_related_disaster_sub_categories || [])].join("・");
    if (regions && subs) return `${regions} ${subs}`;
    return regions || subs || "アプリを開いて確認してください。";
  }
  if (report.disaster_category_no === 11) {
    const regions = (report.flood_forecast_regions || []).join("・");
    const levels = [...new Set(report.flood_warning_levels || [])].join("・");
    if (regions && levels) return `${regions} ${levels}`;
    return regions || levels || "アプリを開いて確認してください。";
  }
  if (report.disaster_category_no === 8) {
    const name = report.volcano_name || "";
    const code = report.volcanic_warning_code || "";
    if (name && code) return `${name} ${code}`;
    return name || code || "アプリを開いて確認してください。";
  }
  if (report.disaster_category_no === 9) {
    return ashNotificationBody(report);
  }
  if (report.disaster_category_no === 6) {
    // azarashiはcat6のtsunamigenic_potential/coastal_region/heightを英語
    // (_en)でしか提供しない(外国沿岸向け情報のため日本語定義が無い)。
    // public/main.jsのpotJaと同じ対応表(0も解除通知の本文に使う)
    const potJa = {
      0: "津波発生の可能性なし",
      1: "全海域にわたる破壊的な津波が発生する可能性",
      2: "広い範囲にわたる破壊的な津波が発生する可能性",
      3: "震源の近傍で破壊的な津波が発生する可能性",
      4: "震源近傍で局所的な破壊的津波が発生する可能性(非常に小さい)",
      7: "津波が発生する可能性",
    };
    return potJa[report.tsunamigenic_potential_raw] || "アプリを開いて確認してください。";
  }
  const firstLine = (report.description || "")
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l && !l.startsWith("防災気象情報"));
  return firstLine || "アプリを開いて確認してください。";
}

// 通知の重複抑制・増分通知のための状態。災危通報は同一内容が発表終了まで
// 数分〜数時間おきに繰り返し配信される仕様のため、以前は10秒の重複排除
// (isDuplicateReport)をすり抜けた再送のたびにプッシュ通知を出しており、
// 同じ降灰予報(桜島)が何度も届く、という指摘を受けた。reportGroupKey
// (同じ災害・同じ対象のまとまり)ごとに「すでに通知した地域・内容」を
// 覚えておき、新しく増えた分だけを通知する(増分が無ければ通知しない)。
// 解除(isEndSignal)は必ず通知し、その系統の記録をリセットする(再発表時に
// 改めて通知できるように)。プロセス再起動で消えるが、reportEffectiveTime
// による30分のstaleゲート(isStaleForNotification)と併用するため、
// 再起動直後に古い通報を一斉に通知してしまう問題は起きない
const notifiedUnitsByKey = new Map(); // groupKey -> Map(token -> 最終通知時刻ms)
const NOTIFIED_KEY_LIMIT = 500;
// 同じ地域・内容を再通知するまでの抑制時間。1つの発表は発表終了まで数分
// おきに再送されるため、その間(および多少の余裕)は同一トークンを通知
// しない。一方でこれを無期限にすると、時間をおいて改めて発表された同じ
// 内容(例: 翌日の同じ市区町村への降灰予報)を永久に握りつぶしてしまう
// ため、一定時間で「忘れて」再通知できるようにする。通知可否のstaleゲート
// (isStaleForNotification=30分)より十分長くとる
const NOTIFY_REMEMBER_MS = 6 * 60 * 60 * 1000; // 6時間

// 通報を「地域(+その地域の情報)」の粒度に分解する。地域単位で管理できる
// 種別(降灰・気象・洪水・Lアラート・Jアラート)は、地域ごとにトークンを
// 返し、増分だけを通知できるようにする。地域の概念が無い種別(地震・津波・
// 火山・南海トラフ・楕円指定のLアラート等)はnullを返し、呼び出し側で
// タイトル+本文のシグネチャ単位の重複抑制にフォールバックする
function notificationUnits(report) {
  if (report.type === "QzssDcxJAlert") {
    return (report.ex9_target_area_list_ja || []).map((a) => ({ token: "j:" + a, label: a }));
  }
  if (report.type === "QzssDcxLAlert" || report.type === "QzssDcxMTInfo") {
    if (report.ex1_target_area_ja) return [{ token: "l:" + report.ex1_target_area_ja, label: report.ex1_target_area_ja }];
    return null; // 楕円指定(市区町村名なし)は地域単位に分解できない
  }
  if (report.disaster_category_no === 10) {
    // 地域(weather_forecast_regions)と副種別(weather_related_disaster_sub_categories)
    // は同じインデックスで対応する並行配列。地域ごとに自分の副種別だけを
    // トークンにする(別地域の変化で全地域が再通知されるのを防ぐ)
    const subs = report.weather_related_disaster_sub_categories || [];
    return (report.weather_forecast_regions || []).map((r, i) => ({ token: `w:${r}|${subs[i] || ""}`, label: `${r} ${subs[i] || ""}`.trim() }));
  }
  if (report.disaster_category_no === 11) {
    // 河川(flood_forecast_regions)と警報レベル(flood_warning_levels)も並行配列
    const levels = report.flood_warning_levels || [];
    return (report.flood_forecast_regions || []).map((r, i) => ({ token: `f:${r}|${levels[i] || ""}`, label: `${r} ${levels[i] || ""}`.trim() }));
  }
  if (report.disaster_category_no === 9) {
    // 分割電文の地域差では再通知しない．新しい発表だけ別キーになる．
    return [{ token: 'forecast', label: ashNotificationBody(report) }];
  }
  return null;
}

// 通知の重複抑制・増分通知に使う「継続中の同じ事象」を表す安定キー。
// reportGroupKey と違い対象地域の集合を含めないので、地域が増減しても
// キーが変わらず、地域単位のトークン(notificationUnits)が正しく積み上がる。
// これにより「新しく発表された地域だけ」を通知できる。
function notificationGroupKey(report) {
  if (!report) return null;
  if (report.type === "QzssDcxJAlert") return `n:jalert|${report.a4_hazard_type || ""}`;
  if (report.type === "QzssDcxLAlert" || report.type === "QzssDcxMTInfo") return `n:lalert|${report.a4_hazard_type || ""}`;
  if (report.disaster_category_no === 5) return "n:tsunami";
  if (report.disaster_category_no === 10) return "n:weather";
  if (report.disaster_category_no === 11) return "n:flood";
  if (report.disaster_category_no === 9) return ashIssueKey(report);
  if ([1, 2, 3].includes(report.disaster_category_no)) {
    return guards.earthquakeNotificationKey(report);
  }
  if (typeof report.disaster_category_no === "number") return `n:cat${report.disaster_category_no}`;
  return null;
}

// そのトークンを今通知してよいか(一度も通知していない、または前回通知
// からNOTIFY_REMEMBER_MS以上経っている)
function unitFreshlyNotifiable(key, token, now) {
  if (key === null) return true;
  const m = notifiedUnitsByKey.get(key);
  const last = m && m.get(token);
  return last === undefined || now - last >= NOTIFY_REMEMBER_MS;
}

function rememberNotifiedUnits(key, tokens, now) {
  if (key === null || tokens.length === 0) return;
  let m = notifiedUnitsByKey.get(key);
  if (!m) {
    m = new Map();
    notifiedUnitsByKey.set(key, m);
  } else {
    // LRU的に最近使ったキーを末尾へ寄せる
    notifiedUnitsByKey.delete(key);
    notifiedUnitsByKey.set(key, m);
  }
  for (const token of tokens) m.set(token, now);
  // 期限切れトークンを掃除(メモリ肥大防止)
  for (const [t, ts] of m) if (now - ts >= NOTIFY_REMEMBER_MS) m.delete(t);
  if (m.size === 0) notifiedUnitsByKey.delete(key);
  while (notifiedUnitsByKey.size > NOTIFIED_KEY_LIMIT) {
    notifiedUnitsByKey.delete(notifiedUnitsByKey.keys().next().value);
  }
}

function rememberNotifiedUnit(key, token, now) {
  rememberNotifiedUnits(key, [token], now);
}

// 解除・取消時、この通報自身が指す対象(トークン)だけ「通知済み」記憶を
// 忘れる。同じグループキー配下の他のトークンには触れない(下のisEndSignal
// 分岐のコメント参照)
function forgetNotifiedUnit(key, token) {
  if (key === null) return;
  const m = notifiedUnitsByKey.get(key);
  if (!m) return;
  m.delete(token);
  if (m.size === 0) notifiedUnitsByKey.delete(key);
}

// 増分通知の本文を組み立てる。降灰は火山名を頭に添える
function deltaBodyFor(report, labels) {
  const body = labels.join("・");
  if (report.disaster_category_no === 9 && report.volcano_name) return `${report.volcano_name}: ${body}`;
  return body;
}

const inFlightPushes = new Set();
const partialPushRetries = new Map();

function schedulePartialPushRetry(endpoint, sub, report, payload, options, deadline, error, attempt = 0) {
  if (attempt >= 3 || shuttingDown) return;
  const retryAfter = error?.headers?.['retry-after'];
  let delay = 2000 * (2 ** attempt);
  if (retryAfter != null) {
    const seconds = Number(retryAfter);
    delay = Math.max(delay, Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryAfter) - Date.now() || 0);
  }
  const key = JSON.stringify([endpoint, payload]);
  if (Date.now() + delay >= deadline || partialPushRetries.has(key) || partialPushRetries.size >= 10000) return;
  const timer = setTimeout(async () => {
    partialPushRetries.delete(key);
    const remaining = Math.floor((deadline - Date.now()) / 1000);
    if (remaining <= 0 || shuttingDown || pushSubscriptions.get(endpoint) !== sub) return;
    if (!report.is_test_data && !isEndSignal(report)) {
      const kind = DisplayEvents.kind(report);
      if (kind === 'earthquake' && earthquakeReceptions.isCancelled(report)) return;
      if (kind === 'tsunami' && tsunamiRevisions.isOutdated(report)) return;
    }
    try {
      await webpush.sendNotification(sub, payload, {...options, TTL:remaining});
    } catch (err) {
      if (err?.statusCode === 404 || err?.statusCode === 410) {
        if (pushSubscriptions.get(endpoint) === sub) {
          pushSubscriptions.delete(endpoint);
          persistPushSubscriptions();
        }
      } else if (isRetryablePushFailure(err)) {
        schedulePartialPushRetry(endpoint, sub, report, payload, options, deadline, err, attempt + 1);
      }
    }
  }, delay);
  timer.unref();
  partialPushRetries.set(key, {timer, report});
}

function cancelPendingPushRetries(report) {
  const kind = DisplayEvents.kind(report);
  for (const [key, pending] of partialPushRetries) {
    const previous = pending.report;
    if (isEndSignal(previous) || DisplayEvents.scope(previous) !== DisplayEvents.scope(report)) continue;
    const matches = kind
      ? DisplayEvents.cancellationMatches({
        kind: DisplayEvents.kind(previous), scope: DisplayEvents.scope(previous), report: previous,
        id: kind === 'earthquake' ? DisplayEvents.resolveEarthquakeId(previous) : DisplayEvents.warningId(previous),
      }, report, [{report: previous, id: previous.display_event_id}])
      : reportGroupKey(report) !== null && reportGroupKey(previous) === reportGroupKey(report);
    if (matches) {
      clearTimeout(pending.timer);
      partialPushRetries.delete(key);
    }
  }
}

function pushDeliveryOptions(report) {
  const urgent = report.type === "QzssDcxJAlert" || [1, 2, 3, 5].includes(report.disaster_category_no);
  // 既定TTL(4週間)では解除後に古い警報が届き得る．緊急速報は短く，
  // 津波は長めに保持する．Urgency=highは緊急情報だけに使う．
  const ttl = [1, 2, 3].includes(report.disaster_category_no) ? 600
    : report.disaster_category_no === 5 ? 3600 : 1800;
  return { urgency: urgent ? "high" : "normal", TTL: ttl, timeout: 2000 };
}

function isRetryablePushFailure(err) {
  return [408, 429, 500, 502, 503, 504].includes(err && err.statusCode)
    || ['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ECONNREFUSED'].includes(err && err.code);
}

async function sendPushWithRetry(sub, payload, options) {
  try {
    return await webpush.sendNotification(sub, payload, options);
  } catch (err) {
    // 429は送信先の流量制限．即時再試行で悪化させず，受信機の再送待機へ渡す．
    if (!isRetryablePushFailure(err) || (err && err.statusCode === 429)) throw err;
    // 初回送信は即時．失敗した購読先だけ短いジッターを置いて1回再試行する．
    await new Promise((resolve) => setTimeout(resolve, 100 + Math.floor(Math.random() * 100)));
    return webpush.sendNotification(sub, payload, options);
  }
}

function dispatchPush(report, body, onAllTransientFailure) {
  const groupKey = notificationGroupKey(report);
  const tag = guards.notificationTag(groupKey, body, [1, 2, 3].includes(report.disaster_category_no));
  const payload = JSON.stringify({ title: notificationTitleFor(report), body, tag });
  const options = pushDeliveryOptions(report);
  const endpoints = [];
  const subscriptions = [];
  const sends = [];
  const startedAt = Date.now();
  let firstAccepted = false;
  for (const [endpoint, sub] of pushSubscriptions) {
    endpoints.push(endpoint);
    subscriptions.push(sub);
    // 1つの壊れた購読先が他の購読先への送信開始を止めない．
    sends.push(sendPushWithRetry(sub, payload, options).then(result => {
      if (!firstAccepted) {
        firstAccepted = true;
        console.log(`🔔 プッシュ送信先の初回受理，所要${Date.now() - startedAt}ms`);
      }
      return result;
    }));
  }
  const completion = Promise.allSettled(sends).then((results) => {
    let accepted = 0;
    let removed = false;
    let transientFailures = 0;
    for (let i = 0; i < results.length; i++) {
      const result = results[i];
      if (result.status === 'fulfilled') { accepted++; continue; }
      const err = result.reason;
      if (err && (err.statusCode === 410 || err.statusCode === 404)) {
        removed = pushSubscriptions.delete(endpoints[i]) || removed;
      } else {
        if (isRetryablePushFailure(err)) transientFailures++;
        console.error("⚠️ プッシュ通知の送信に失敗しました:", err && (err.statusCode || err.message));
      }
    }
    if (removed) persistPushSubscriptions();
    if (accepted > 0 && transientFailures > 0) {
      for (let i = 0; i < results.length; i++) {
        if (results[i].status === 'rejected' && isRetryablePushFailure(results[i].reason)) {
          schedulePartialPushRetry(endpoints[i], subscriptions[i], report, payload, options,
            startedAt + options.TTL * 1000, results[i].reason);
        }
      }
    }
    if (accepted === 0 && transientFailures > 0) {
      if (onAllTransientFailure) onAllTransientFailure();
      // 受信機側へ503を返す．同じ電文の再送時も重複フィルタで落とさず再試行する．
      const contentKey = reportContentKey(report);
      if (contentKey !== null) recentContentKeys.delete(contentKey);
    }
    console.log(`🔔 プッシュ送信先受理 ${accepted}/${results.length}件，所要${Date.now() - startedAt}ms`);
    return { accepted, attempted: results.length, retryableFailure: accepted === 0 && transientFailures > 0 };
  }).catch((err) => console.error("⚠️ プッシュ送信結果の処理に失敗しました:", err.message));
  inFlightPushes.add(completion);
  completion.then(() => inFlightPushes.delete(completion));
  return completion;
}

function sendPushNotifications(report) {
  if (!shouldNotify(report) || pushSubscriptions.size === 0) return;
  // 通知の重複抑制には reportGroupKey ではなく notificationGroupKey を使う。
  // reportGroupKey(気象)は対象地域コードの集合をキーに含むため、発表地域が
  // 1つでも増減するとキーが変わり、覚えていた「通知済み地域」がリセットされ、
  // 結果として毎回すべての地域が新規扱いで通知されてしまっていた。
  // notificationGroupKey は地域集合を含まない安定キーなので、地域単位の
  // トークンが積み上がり「新しく発表された地域だけ」を通知できる。
  const key = notificationGroupKey(report);
  const now = Date.now();

  // 解除・取消は必ず通知し、その系統の「通知済み」記録をリセットする
  // (同じ対象が後で再び発表されたら、また新規として通知できるように)。
  //
  // 地域単位で管理できる種別(units非null)は、この解除通報自身が指す
  // トークンだけをリセットする。以前はグループキー全体(例:
  // n:lalert|Rainfall = 同じ災害種別の全市区町村分)を丸ごとリセット
  // していたため、ある市区町村のLアラートが解除されると、同じ災害種別の
  // 他の市区町村の(内容が全く変わっていない)まだアクティブな警報まで
  // 「未通知」扱いに巻き戻り、数分後の定期再送(衛星は同一内容を配信
  // 終了まで繰り返し送る仕様)で無意味に再通知されてしまっていた
  // (ユーザー報告: 「既に発表されている情報がまた通知が来た」)。
  // 地域の概念が無い種別(units=null。地震・津波等)は、そもそも
  // グループ内に複数の独立した対象が並存する想定ではないため、
  // 従来通りキー全体をリセットする
  if (isEndSignal(report)) {
    const body = notificationBodyFor(report);
    if (report.disaster_category_no === 9) {
      // 同じ取消電文の再送でも解除通知を重ねない．
      if (!unitFreshlyNotifiable(key, 'ended', now)) return;
      rememberNotifiedUnit(key, 'ended', now);
      forgetNotifiedUnit(key, 'forecast');
      return dispatchPush(report, body, () => forgetNotifiedUnit(key, 'ended'));
    }
    // 北西太平洋津波の「可能性なし」は同じ発表時刻の電文が繰り返し届く．
    // 発表側の通知済み記録を消しても，この解除通知自体は別キーで覚える．
    let resolvedKey = null;
    let resolvedToken = null;
    if (report.disaster_category_no === 6 && report.tsunamigenic_potential_raw === 0) {
      const endKey = `${key}|resolved`;
      const endToken = `${report.report_time || ""}|${body}`;
      if (!unitFreshlyNotifiable(endKey, endToken, now)) return;
      rememberNotifiedUnit(endKey, endToken, now);
      resolvedKey = endKey;
      resolvedToken = endToken;
    }
    const units = notificationUnits(report);
    if (units && key !== null) {
      for (const u of units) forgetNotifiedUnit(key, u.token);
    } else if (key !== null) {
      notifiedUnitsByKey.delete(key);
    }
    return dispatchPush(report, body, () => {
      if (resolvedKey !== null) forgetNotifiedUnit(resolvedKey, resolvedToken);
    });
  }

  const units = notificationUnits(report);
  if (units && key !== null) {
    // 地域単位で管理できる種別: 前回通知から間もない地域を除いた「新規分」だけ通知
    const fresh = units.filter((u) => unitFreshlyNotifiable(key, u.token, now));
    if (units.length && fresh.length === 0) return; // 全て通知済み(=単なる再送) → 通知しない
    rememberNotifiedUnits(key, fresh.map((u) => u.token), now);
    const body = fresh.length ? deltaBodyFor(report, fresh.map((u) => u.label)) : notificationBodyFor(report);
    return dispatchPush(report, body, () => {
      for (const u of fresh) forgetNotifiedUnit(key, u.token);
    });
  }

  // 地域の概念が無い種別: タイトル+本文のシグネチャ単位で重複を抑制する
  // (同一内容の再送では通知せず、内容が変わったときだけ通知する)
  const body = notificationBodyFor(report);
  const sig = "sig:" + notificationTitleFor(report) + "\n" + body;
  if (key !== null) {
    if (!unitFreshlyNotifiable(key, sig, now)) return;
    rememberNotifiedUnit(key, sig, now);
  }
  return dispatchPush(report, body, () => forgetNotifiedUnit(key, sig));
}

// 現在「表示中」とみなせる重要な通報を覚えておき、ブラウザが
// リロード/新規接続した時に再送する(そうしないとページを開き直すだけで
// 表示がリセットされてしまう)。取消・津波警報解除など「終了」を示す
// 信号を受信したら、保持していた分から該当するものだけを取り除く。
//
// 過去にはここで activeReports = [] と「全部」消していたため、例えば
// EEWの取消が1件届いただけで、同時にアクティブだった無関係の気象警報や
// Lアラートまで(新規接続したブラウザから見て)消えてしまうバグがあった
// (52パターンのテストケースを流して発見)。reportGroupKey で「同じ
// 通報グループ」を判定し、一致するものだけを取り除くようにする。
//
// { report, receivedAt } の配列で保持する(receivedAtは下記の安全策用)。
let activeReports = [];
let earthquakeReceptions = new EarthquakeReceptions();
const EARTHQUAKE_RECEIPTS_FILE = "earthquake_first_receipts.json";
let tsunamiRevisions = new TsunamiRevisions();
const TSUNAMI_REVISIONS_FILE = "tsunami_revisions.json";

// 安全策: 取消・解除信号を万一受信し損ねた場合、その通報が永久に
// activeReportsに居座り新規接続の全員に配信され続けてしまう
// (実機テストで，テストデータの取消を送らなかったところ何分経っても
// 再送され続けることを確認した)．通報種別ごとのTTLで取り除く．
// 種別ごとのTTLはブラウザと共有する public/report-ttl.js が唯一の定義
// (再接続時に古い情報が復活したり，継続中の情報が早く消えたりしないため)．
// 判定は report-state.js の pruneExpiredReports にある．
function pruneStaleActiveReports() {
  const before = activeReports.length;
  activeReports = pruneExpiredReports(activeReports, Date.now());
  if (activeReports.length !== before) {
    console.log(`🧹 期限切れのactiveReportsを削除しました(${before - activeReports.length}件)`);
    persistActiveReports();
  }
}

// 新しい通報が届かない間もいずれ安全策が効くよう、定期的にも確認する。
// 震源・震度速報の15分TTLに対して精度が出るよう、1時間より短くする
setInterval(pruneStaleActiveReports, 5 * 60 * 1000);

function isEndSignal(report) {
  if (!report) return false;
  if (report.information_type_no === 2) return true; // キャンセル報(取消)
  if (report.disaster_category_no === 5 && [1, 2].includes(report.tsunami_warning_code_raw)) return true; // 津波警報解除/なし
  // 北西太平洋津波情報(6)は取消(information_type_no=2)だけでなく、JMAが
  // 状況を再評価してtsunamigenic_potential=0「津波発生の可能性なし」を
  // 発表することでも実質的に解除される(azarashiのqzss_dcr_jma_
  // tsunamigenic_potential定義: 0だけが「なし」)。これが無いと、解除後も
  // activeReportsに古い「発表中」のエントリが残り続け、新規接続した
  // ブラウザに再送されてしまう(public/main.js側の同じ判定と揃える)
  if (report.disaster_category_no === 6 && report.tsunamigenic_potential_raw === 0) return true;
  // Jアラート/Lアラート(DCX)の解除。DCRの取消(information_type_no)とは
  // 別の仕組みで、a1_message_typeが'All Clear'になる
  if (
    (report.type === "QzssDcxJAlert" || report.type === "QzssDcxLAlert" || report.type === "QzssDcxMTInfo") &&
    report.a1_message_type === "All Clear"
  ) return true;
  return false;
}

// 「同じ災害・同じ対象」とみなせる通報どうしをまとめるための緩いキーを作る。
// クライアント側(main.js)の epicenterRaw/lalertMatchKey 等と考え方を
// 揃えているが、こちらは「新規接続時に何を再送するか」の粗い絞り込み用
// なので、完全な一致判定ではなく「取消が無関係の通報まで巻き込まない」
// ことを目的とした簡易版にとどめる。

function isReplayable(report) {
  // ハートビートやデコードエラーは再送する意味が無いので対象外
  return !!report && report.type !== "Heartbeat" && report.type !== "DecodeError";
}

// 災危通報は同一内容が配信終了条件を満たすまで数秒おきに繰り返し配信される仕様
// のため、内容がまったく同じ通報が何度も届く。これをそのままブラウザへ流すと、
// 受信のたびに地図の巡回やカード表示がリセットされてしまう(ずっとズームイン
// されたままになる)。そこでサーバー側で直近に配信した内容を覚えておき、完全に
// 同一内容の再送はブラウザへ流さない。
// 同一判定は、受信時刻など揮発的な値は無視し、DCRメッセージ本体(hex)で行う。
//
// 「見たことがあるか」を無期限に覚えるのではなく、DEDUP_WINDOW_MS 以内に
// 同一内容を見た場合だけ重複とみなす(直近の最終確認時刻を更新するLRU的な
// Map)。実際の再送は数秒おきに繰り返されるだけなので、この時間内の完全一致は
// 確実に「同じ通報の再送」だが、時間を空けて全く同じ内容がもう一度発表される
// (例: テスト送信を発表→取消→再度発表、と手動で繰り返す場合など)は、
// 別の発生として扱われるべきなので誤って握りつぶさないようにする。
const DEDUP_WINDOW_MS = 10 * 1000;
const RECENT_CONTENT_KEY_LIMIT = 500;
const recentContentKeys = new Map(); // key -> 最終確認時刻(ms)

function reportContentKey(report) {
  if (!report || typeof report !== "object") return null;
  // raw = DCRメッセージ本体。プリアンブル(A/B/C=53/9A/C6)・CRC・衛星IDを含まない
  // ため、内容が同じなら常に一致する。災危通報はプリアンブルが送信ごとに巡回する
  // 仕様のため、message / sentence / nmea は内容が同じでも毎回変化してしまう。
  // したがって raw を最優先の重複判定キーにする。
  //
  // ただし information_type_no (発表/訂正/取消) も併せてキーに含める。実データ
  // では取消時にビット列(raw)自体が変わるため本来は不要だが、動作確認用の
  // テスト送信(read_legacy*.py の c+Enter など)は、デコード済みdictの
  // information_type だけを書き換えて取消を模擬しており raw は元のまま
  // 変わらない。これを raw だけで判定すると「取消メッセージ」が直前の
  // 「発表メッセージ」と同一とみなされて握りつぶされ、取消がいつまでも
  // 反映されない不具合になる。
  const infoType = report.information_type_no !== undefined ? report.information_type_no : "";
  if (report.raw) return "r:" + report.raw + ":" + infoType;
  if (report.message) return "m:" + report.message + ":" + infoType;
  if (report.sentence) return "s:" + report.sentence + ":" + infoType;
  // 上記が無いテストデータ等は timestamp を除いた内容で判定する
  const clone = { ...report };
  delete clone.timestamp;
  return "o:" + JSON.stringify(clone);
}

function isDuplicateReport(report) {
  const key = reportContentKey(report);
  if (key === null) return false;
  const now = Date.now();
  const lastSeen = recentContentKeys.get(key);
  const isDup = lastSeen !== undefined && (now - lastSeen) < DEDUP_WINDOW_MS;
  // Mapは再setしても既存キーの挿入順が変わらないため、LRU的に古い順で
  // 削除できるよう、更新のたびに一度削除してから入れ直す。
  recentContentKeys.delete(key);
  recentContentKeys.set(key, now);
  if (recentContentKeys.size > RECENT_CONTENT_KEY_LIMIT) {
    recentContentKeys.delete(recentContentKeys.keys().next().value);
  }
  return isDup;
}

function handleIncomingLine(line, receivedMono = performance.now()) {
  let report = null;
  try {
    report = JSON.parse(line);
  } catch (e) {
    // JSONとして解釈できないものはそのまま流すだけで、保持対象にはしない
  }

  // ハートビートは接続状態の指標なので、重複判定の対象にせず必ず流す
  if (report && report.type === "Heartbeat") {
    lastReceiverHeartbeat = { report, receivedAt: Date.now() };
    broadcast(line);
    return;
  }

  // テスト送信(is_test_data)はユーザーが動作確認のために意図的に何度も送るもので、
  // 固定の test sentence を使うため raw が毎回完全に同一になる。これを実運用向けの
  // 重複排除(衛星からの再送ノイズ対策)にかけると、短時間で連続テストした際に
  // 「握りつぶされて画面に何も出ない」という紛らわしい状態になるため対象外にする。
  //
  // 同一内容の再送はブラウザへ流さない(巡回/表示がリセットされるのを防ぐ)。
  // 取消・解除などの終了信号も、内容が変わるので初回は必ず通り、再送だけ弾かれる。
  if (!(report && report.is_test_data) && isDuplicateReport(report)) {
    return;
  }

  // 別地震は独立して保持する．表示上の優先順位はイベント一覧から導出する．
  pruneStaleActiveReports();
  if (DisplayEvents.kind(report) === 'tsunami') {
    const accepted = tsunamiRevisions.accept(report);
    if (!accepted) return;
    if (!report.is_test_data) {
      persistJson(TSUNAMI_REVISIONS_FILE, [...tsunamiRevisions.entries], { nonBlockingLocal: true });
    }
    if (accepted !== report) {
      report = accepted;
      line = JSON.stringify(report);
    }
  }
  const suppressOlderNotification = report && !isEndSignal(report) && isSupersededEarthquakeReport(activeReports, report);

  let displayReceivedAt = Date.now();
  let supplementsIntensity = false;
  if (DisplayEvents.kind(report) === 'earthquake' && !report.is_test_data && isEndSignal(report)
      && earthquakeReceptions.cancel(report, displayReceivedAt)) {
    persistJson(EARTHQUAKE_RECEIPTS_FILE, earthquakeReceptions.entries, { nonBlockingLocal: true });
  }
  if (report && [1, 2, 3].includes(report.disaster_category_no) && !report.is_test_data && !TrainingReportFilter.isOfficialTraining(report) && !isEndSignal(report)) {
    const receipt = earthquakeReceptions.observe(report, displayReceivedAt);
    if (receipt.changed) persistJson(EARTHQUAKE_RECEIPTS_FILE, earthquakeReceptions.entries, { nonBlockingLocal: true });
    if (receipt.rejected) return;
    supplementsIntensity = receipt.supplementsIntensity;
    if (!supplementsIntensity && displayReceivedAt - receipt.at >= ReportTtl.ttlMsForReport(report)) return;
    report = { ...report, display_event_id: receipt.eventId,
      display_first_received_age_ms: Math.max(0, displayReceivedAt - receipt.firstAt),
      display_last_received_age_ms: 0, display_phase_age_ms: supplementsIntensity ? 0 : Math.max(0, displayReceivedAt - receipt.at), replay_age_ms: 0 };
    displayReceivedAt = receipt.at;
    line = JSON.stringify(report);
  }
  if (report?.type === 'QzssDcxJAlert') {
    report = {...report, display_event_id: DisplayEvents.resolveWarningId(report,
      activeReports.filter(e => e.report.type === 'QzssDcxJAlert'))};
    line = JSON.stringify(report);
  }
  const shouldPersist = isEndSignal(report) || isReplayable(report);
  if (isEndSignal(report)) cancelPendingPushRetries(report);
  if (shouldPersist) {
    activeReports = updateActiveReports(activeReports, report, displayReceivedAt, isEndSignal(report), Date.now());
    pruneStaleActiveReports();
  }
  // ローカル専用機は従来どおり送信前に同期保存する．クラウド側は送信開始を
  // 待たせず，最後に非同期保存する．配信で例外が出ても保存は必ず予約する．
  if (shouldPersist && LOCAL_STATE_ONLY) persistActiveReports();
  try {
    if (report?.client_timestamps) {
      const ts = report.client_timestamps;
      if (ts.schema_version === 2) {
        ts.server_processing_ms = Math.round((performance.now() - receivedMono) * 1000) / 1000;
      } else {
        // 旧受信機との段階的な更新に備え，旧形式は残すが推定値として扱う．
        ts.t3_dispatched_ms = Date.now();
      }
      line = JSON.stringify(report);
    }
    broadcast(line);
    return suppressOlderNotification || supplementsIntensity ? undefined : sendPushNotifications(report);
  } finally {
    if (shouldPersist && !LOCAL_STATE_ONLY) persistActiveReports();
  }
}

// ラズパイなど現地の受信機からデコード済みJSONを受け取るエンドポイント。
// 拠点ごとのトークン(X-Api-Keyヘッダ)で照合する。1台分が漏えいしても
// 他の拠点は影響を受けない(requireDeviceToken参照)。
app.post("/ingest", async (req, res, next) => {
  const receivedMono = performance.now();
  const auth = requireDeviceToken(req, res);
  if (!auth.ok) return;
  // 旧受信機のv1計測だけに時刻を追記する．v2は単調時計による区間で測る．
  if (req.body?.client_timestamps && req.body.client_timestamps.schema_version !== 2) {
    req.body.client_timestamps.t2_server_received_ms = Date.now();
  }
  const line = JSON.stringify(req.body);
  // 以前は400文字で切り詰めていたため、Lアラート等フィールド数の多い
  // 通報だと肝心の type・対象地域コードがログに残らず、後から「何が
  // 届いていたか/届いていなかったか」を調査する手段が無かった(実際に
  // 沖縄県のLアラートで「地図に描画されていないのに解除の通知だけ来る」
  // という報告があった際、ログから原因を特定できなかった)。express.json
  // 側で1リクエストの上限を256kbに制限済みなので、ログ1行がその桁で
  // 際限なく肥大化することは無い。4000文字あれば実際の通報JSON
  // (Lアラート等)は余裕を持ってまるごと残るサイズなので、それを上限にする
  try {
    // Cloud Runのリクエスト課金では応答後にCPUが止まり得る．送信先サービスが
    // 受理するまでリクエストを維持して，プッシュ送信を途中で止めない．
    const pushResult = await handleIncomingLine(line, receivedMono);
    // 詳細ログは送信先への依頼が終わってから出し，初動を待たせない．
    console.log(`📡 ingest受信${auth.deviceId ? `[${auth.deviceId}]` : ""}:`, line.slice(0, 4000));
    if (pushResult && pushResult.retryableFailure) {
      return res.status(503).json({ error: 'push delivery temporarily unavailable' });
    }
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

// レイテンシ計測の履歴。ダッシュボード表示用に
// 直近LATENCY_HISTORY_MAX_SIZE件だけ保持する。deviceRegionConfig等と
// 同じパターンでGCS/ローカルファイルに永続化し、デプロイ・再起動を
// またいでも消えないようにする
const LATENCY_HISTORY_MAX_SIZE = 200;
const LATENCY_HISTORY_STATE_FILE = "latency_history.json";
const latencyHistory = [];
const { identity: latencyIdentity, deduplicateLatencyHistory } = require('./public/latency-dedup');

async function loadLatencyHistory() {
  const restored = await loadPersistedJson(LATENCY_HISTORY_STATE_FILE);
  if (Array.isArray(restored)) {
    latencyHistory.push(...deduplicateLatencyHistory(restored).slice(-LATENCY_HISTORY_MAX_SIZE));
    console.log(`♻️  レイテンシ履歴を復元しました(${latencyHistory.length}件)`);
  }
}

function persistLatencyHistory() {
  persistJson(LATENCY_HISTORY_STATE_FILE, latencyHistory);
}
const latencyPersist = createDebouncedTask(persistLatencyHistory);

// ラズパイのローカルキオスクは、誰も公開サイトを見ていなくても実測値を
// 貯めておきたい(資料用途)ため、設定されていればここで受けた計測を
// そのままクラウド側の/client-timingへも転送する(相手も同じ処理をして
// 自分のlatencyHistoryに積む)。ローカルのqzss-map.serviceにだけ設定する
// 環境変数で、Cloud Run側では未設定のまま(自分自身には転送しない)
const CLOUD_LATENCY_REPORT_URL = (process.env.CLOUD_LATENCY_REPORT_URL || "").trim();

// ブラウザ側からの計測報告を1箇所の
// ログにまとめる。認証不要(値そのものに機密性は無く、失敗しても
// 実運用に影響しない計測専用の経路のため)
const clientTimingLimiter = guards.createRateLimiter({ windowMs: 60 * 1000, max: 30 });
app.post("/client-timing", (req, res) => {
  if (!clientTimingLimiter(req.ip)) return res.status(429).end();
  // 数値・範囲を検証し，NaNや欠損時刻を履歴へ入れない．ブラウザが自分の時計だけで
  // 測った client_processing_ms を使い，機器間の時計比較はしない(区間は同一機器内の差)
  const timing = guards.validateClientTiming(req.body);
  if (timing) {
    // 同じ電文は複数ブラウザ・ラズパイ経由の転送で計測が重なる．
    // 最初の一件だけを残し，後続は履歴にもクラウド転送にも追加しない．
    const key = latencyIdentity(timing);
    const previous = key && latencyHistory.find(h => {
      if (latencyIdentity(h) !== key) return false;
      if (timing.reportSummary?.report_time) return true;
      return Date.now() - h.recordedAt < 30 * 60 * 1000;
    });
    if (previous) {
      // 最初の計測値は保持し，別版・別判定の表示結果だけを補足する．
      if (timing.displayResult) {
        const observations = previous.displayObservations || [];
        const same = value => value.clientVersion === timing.clientVersion
          && value.displayResult?.status === timing.displayResult.status
          && value.displayResult?.reason === timing.displayResult.reason;
        if (!same(previous) && !observations.some(same)) {
          previous.displayObservations = [...observations, { recordedAt: Date.now(),
            clientVersion: timing.clientVersion, displayResult: timing.displayResult }].slice(-8);
          latencyPersist.schedule();
        }
      }
      return res.status(204).end();
    }
    const entry = { recordedAt: Date.now(), ...timing };
    if (entry.schemaVersion === 2) {
      console.log(`⏱️ 計測済み区間の合計(通信・待ち時間を除く): ${entry.measuredMs}ms `
        + `(受信機処理${entry.receiverDecodeMs}ms，サーバー処理${entry.serverProcessingMs}ms，`
        + `ブラウザ処理${entry.clientProcessingMs}ms，表示準備${entry.clientVisualReadyMs ?? '未計測'}ms)`);
    } else {
      console.log(`⏱️ 旧方式の推定値: ${entry.totalMs}ms (機器間の時計差を含む可能性あり)`);
    }
    latencyHistory.push(entry);
    if (latencyHistory.length > LATENCY_HISTORY_MAX_SIZE) latencyHistory.shift();
    // GCSへの書込みは間引く(最後の更新から30秒後，最長5分ごと)
    latencyPersist.schedule();

    if (CLOUD_LATENCY_REPORT_URL) {
      fetch(CLOUD_LATENCY_REPORT_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(req.body),
      }).catch((err) => console.warn("⚠️ クラウドへのレイテンシ転送に失敗:", err.message));
    }
  }
  res.status(204).end();
});

// ダッシュボード(public/latency.html)用に直近の計測履歴を返す
app.get("/api/latency-history", (req, res) => {
  res.json(latencyHistory);
});

// ==================================================
// デバイス管理(ラズパイ本体の健康状態・リモート再起動)
//
// ラズパイ側は外部からの着信を一切受け付けない設計(OTA更新と同じ
// pull型の考え方)にしているため、ここでも「ラズパイが定期的に自分の
// 状態を送ってくる(push)」「ラズパイが定期的に保留中のコマンドが
// 無いか確認しに来る(pull)」という組み合わせにする。
// 状態はメモリ上にのみ保持する(Cloud Runの再起動で消えるが，次の
// 状態報告(5分おき)で自然に復元されるので実運用上問題ない)．
// ==================================================
const deviceStatus = new Map(); // device_id -> 最新の状態報告
const MONITORED_DEVICE_ID = (process.env.MONITORED_DEVICE_ID || "qzss01").trim();
const RECEIVER_STATUS_STATE_FILE = "receiver_monitor_status.json";
const RECEIVER_STALE_MS = 15 * 60 * 1000;
const DISCORD_ALERT_WEBHOOK_URL = (process.env.DISCORD_ALERT_WEBHOOK_URL || "").trim();
const MONITOR_RELAY_TOKEN = (process.env.MONITOR_RELAY_TOKEN || "").trim();

// Cloud Runのインスタンスが入れ替わっても接続断を検知できるよう，状態はGCSに保持する．
// この監視はラズパイ上のタイマーには依存しない．
app.get("/receiver-health", async (req, res) => {
  res.set("Cache-Control", "no-store");
  const status = await loadPersistedJson(RECEIVER_STATUS_STATE_FILE);
  const receivedAt = Number(status?.receivedAt);
  const online = status?.deviceId === MONITORED_DEVICE_ID
    && Number.isFinite(receivedAt)
    && receivedAt > 0
    && Date.now() - receivedAt < RECEIVER_STALE_MS;
  res.status(online ? 200 : 503).json({ ok: online, deviceId: MONITORED_DEVICE_ID });
});

// Cloud Monitoringの通知をDiscordの形式に変換する．共有トークンなしでは拒否する．
app.post("/monitoring/discord", async (req, res) => {
  const supplied = String(req.query.token || "");
  const expected = Buffer.from(MONITOR_RELAY_TOKEN);
  const actual = Buffer.from(supplied);
  if (!MONITOR_RELAY_TOKEN || expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
    return res.status(403).end();
  }
  if (!DISCORD_ALERT_WEBHOOK_URL) return res.status(503).end();
  const incident = req.body?.incident;
  if (!incident || typeof incident !== "object" || !["open", "closed"].includes(incident.state)) {
    return res.status(400).end();
  }
  const message = incident.state === "open"
    ? `🚨 QZSS受信機 ${MONITORED_DEVICE_ID} の状態報告が15分以上途絶えています．電源・ネットワーク・受信サービスを確認してください．`
    : `✅ QZSS受信機 ${MONITORED_DEVICE_ID} の状態報告が復旧しました．`;
  try {
    const response = await fetch(DISCORD_ALERT_WEBHOOK_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: message }),
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw new Error(`Discord HTTP ${response.status}`);
    res.status(204).end();
  } catch (err) {
    console.error("⚠️ 接続断アラームのDiscord送信に失敗しました:", err.message);
    res.status(502).end();
  }
});
// 配送状態(pending/delivered/acked/expired等)はdevice-commands.jsで管理し，
// 再起動をまたぐようGCS/ローカルへ永続化する(Issue #18)
const deviceCommands = new DeviceCommandQueue();
const DEVICE_COMMANDS_STATE_FILE = "device_commands.json";
async function loadDeviceCommands() {
  deviceCommands.restore(await loadPersistedJson(DEVICE_COMMANDS_STATE_FILE));
}
function persistDeviceCommands() {
  persistJson(DEVICE_COMMANDS_STATE_FILE, deviceCommands.toJSON());
}
// 状態報告は5分おき。3回分(15分)途絶えたらオフライン扱い(境界値は device-status.js)

// 拠点ごとのINGEST_TOKEN(deviceIngestTokens、GCS永続化)で認証する。
// トークンから拠点IDを逆引きするため、リクエスト本文の自己申告
// device_idは信用しない(なりすまし防止)。deviceIngestTokensの実体は
// このファイル下部(GCS永続化セクション)で定義しているが、実際に
// 呼ばれるのはサーバー起動・GCS読み込み完了後なので参照して問題ない。
//
// 後方互換/ローカル動作確認用に、共有のINGEST_TOKENも引き続き使える
// (この場合は拠点を特定できないのでdeviceId=nullを返す)。
function requireDeviceToken(req, res) {
  if (deviceIngestTokens.size === 0 && !INGEST_TOKEN) {
    // トークン未設定の無認証受付は，loopback接続か明示フラグ(QZSS_ALLOW_INSECURE_LAN)のみ
    if (guards.mayBypassAuth(req.socket.remoteAddress, process.env)) return { ok: true, deviceId: null };
    res.status(401).json({ error: "unauthorized" });
    return { ok: false, deviceId: null };
  }
  const token = req.get("X-Api-Key") || "";
  const deviceId = resolveDeviceToken(token);
  if (deviceId === undefined) {
    res.status(401).json({ error: "unauthorized" });
    return { ok: false, deviceId: null };
  }
  return { ok: true, deviceId };
}

// 管理サイトの「受信の遅れ」用．ラズパイが受信したフレームの記録を約1秒ごとに受け取る．
// 地図への配信・通知・ログには一切流さない．応答のtはラズパイが時計のずれを推定するのに使う．
const receptionLive = new (require('./reception-live').ReceptionLive)();
app.post('/reception-live', (req, res) => {
  const arrivedAt = Date.now();
  if (!requireDeviceToken(req, res).ok) return;
  if (!receptionLive.add(req.body)) return res.status(400).json({ error: 'invalid beat' });
  res.json({ t: arrivedAt });
});
app.get('/reception-live', (_req, res) => res.set('Cache-Control', 'no-store').json(receptionLive.view()));

// ==================================================
// 管理サイト(/device-admin)のログイン(メール+パスワード)
//
// 管理者は運用者1人だけの想定なので、複数ユーザーやDBは持たず、
// 環境変数(ADMIN_EMAIL / ADMIN_PASSWORD_HASH)と照合するだけのシンプルな
// 作りにする。パスワードはハッシュ化して比較し(平文保存しない)、
// ログイン成功後はHMAC署名付きの改ざん検知可能なCookieでセッションを
// 維持する(新規npm依存を増やさず、Node標準のcryptoだけで実装)。
// ==================================================
// Web管理画面(/device-admin)自体は残すが、Discord Botからの操作に
// 一本化したためCloud Run本番では既定で無効(未設定=false)にする。
// ローカルや将来的な復活時は ENABLE_WEB_ADMIN=true で有効化できる。
const ENABLE_WEB_ADMIN = (process.env.ENABLE_WEB_ADMIN || "").trim() === "true";
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || "").trim().toLowerCase();
const SESSION_SECRET = (process.env.SESSION_SECRET || "").trim();
// パスワードは/device-admin画面から自分で変更できるようにするため、
// 環境変数ADMIN_PASSWORD_HASHは「初回起動時の初期値」としてのみ使い、
// 実際に照合に使う値はGCSに永続化された最新のものを優先する
// (loadAdminPasswordHashで起動時に上書きされる)
let currentAdminPasswordHash = (process.env.ADMIN_PASSWORD_HASH || "").trim();

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64);
  return `${salt.toString("hex")}:${hash.toString("hex")}`;
}
const SESSION_COOKIE_NAME = "qzss_admin_session";
const SESSION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 7日

function verifyPassword(password, storedHash) {
  const [saltHex, hashHex] = storedHash.split(":");
  if (!saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, "hex");
  const actual = crypto.scryptSync(password, Buffer.from(saltHex, "hex"), expected.length);
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function base64url(input) {
  return Buffer.from(input).toString("base64url");
}

function signSession(payloadObj) {
  const payloadB64 = base64url(JSON.stringify(payloadObj));
  const sig = crypto.createHmac("sha256", SESSION_SECRET).update(payloadB64).digest("base64url");
  return `${payloadB64}.${sig}`;
}

function verifySession(token) {
  if (!token) return null;
  const [payloadB64, sig] = token.split(".");
  if (!payloadB64 || !sig) return null;
  const expectedSig = crypto.createHmac("sha256", SESSION_SECRET).update(payloadB64).digest("base64url");
  const sigBuf = Buffer.from(sig);
  const expectedBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) return null;
  try {
    const payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
    if (!payload.admin || typeof payload.exp !== "number" || Date.now() > payload.exp) return null;
    return payload;
  } catch (e) {
    return null;
  }
}

// express.jsonはContent-Type: application/jsonのみを対象にするため、
// Cookieヘッダ用に軽量な自前パーサを使う(単一Cookieのみなので
// cookie-parser依存は不要)
function getCookie(req, name) {
  const header = req.get("Cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === name) return decodeURIComponent(part.slice(idx + 1).trim());
  }
  return null;
}

function requireAdminAuth(req, res) {
  if (!ADMIN_EMAIL || !currentAdminPasswordHash || !SESSION_SECRET) {
    res.status(503).json({ error: "admin機能が無効です(ADMIN_EMAIL/ADMIN_PASSWORD_HASH/SESSION_SECRET未設定)" });
    return false;
  }
  const session = verifySession(getCookie(req, SESSION_COOKIE_NAME));
  if (!session) {
    res.status(401).json({ error: "unauthorized" });
    return false;
  }
  return true;
}

if (ENABLE_WEB_ADMIN) {
  app.post("/admin/api/login", (req, res) => {
    if (!ADMIN_EMAIL || !currentAdminPasswordHash || !SESSION_SECRET) {
      return res.status(503).json({ error: "admin機能が無効です(ADMIN_EMAIL/ADMIN_PASSWORD_HASH/SESSION_SECRET未設定)" });
    }
    const email = String(req.body.email || "").trim().toLowerCase();
    const password = String(req.body.password || "");
    if (email !== ADMIN_EMAIL || !password || !verifyPassword(password, currentAdminPasswordHash)) {
      return res.status(401).json({ error: "メールアドレスまたはパスワードが違います" });
    }
    const token = signSession({ admin: true, exp: Date.now() + SESSION_MAX_AGE_MS });
    res.cookie(SESSION_COOKIE_NAME, token, {
      httpOnly: true,
      secure: true,
      sameSite: "lax",
      maxAge: SESSION_MAX_AGE_MS,
      path: "/",
    });
    res.json({ ok: true });
  });

  // 画面から自分でパスワードを変更できるようにするエンドポイント。
  // セッションCookieだけでなく現在のパスワードも要求する(Cookie漏えい
  // だけで恒久的に乗っ取られないようにするため)。
  app.post("/admin/api/change-password", (req, res) => {
    if (!requireAdminAuth(req, res)) return;
    const currentPassword = String(req.body.currentPassword || "");
    const newPassword = String(req.body.newPassword || "");
    if (!verifyPassword(currentPassword, currentAdminPasswordHash)) {
      return res.status(401).json({ error: "現在のパスワードが違います" });
    }
    if (newPassword.length < 8) {
      return res.status(400).json({ error: "新しいパスワードは8文字以上にしてください" });
    }
    currentAdminPasswordHash = hashPassword(newPassword);
    persistAdminPasswordHash();
    res.json({ ok: true });
  });

  app.post("/admin/api/logout", (req, res) => {
    res.clearCookie(SESSION_COOKIE_NAME, { httpOnly: true, secure: true, sameSite: "lax", path: "/" });
    res.json({ ok: true });
  });
}

// ラズパイ側(report_status.sh)が数分おきに現在の状態を送ってくる。
// 同じリクエストへの応答で、保留中のコマンド(reboot等)も一緒に返す
// (ラズパイ側から見れば「状態を送ったら、ついでにやることが無いか
// 教えてもらえる」という1往復で完結する設計)
app.post("/device/status", async (req, res) => {
  const auth = requireDeviceToken(req, res);
  if (!auth.ok) return;
  // 拠点ごとのトークンで認証できていればそちらを正とする(本文の
  // device_idはなりすまし防止のため信用しない)。共有トークン使用時
  // (auth.deviceId===null、後方互換/ローカル動作確認用)のみ本文を使う
  const deviceId = auth.deviceId || String(req.body.device_id || req.body.hostname || "unknown");
  deviceStatus.set(deviceId, {
    ...req.body,
    deviceId,
    receivedAt: Date.now(),
  });
  if (deviceId === MONITORED_DEVICE_ID) {
    await persistJson(RECEIVER_STATUS_STATE_FILE, { deviceId, receivedAt: Date.now() });
  }
  // supports_ack:true の端末にはackされるまで再配信する(応答喪失・再起動対策)．
  // 旧端末は再配信でreboot連発しないよう従来どおり1回だけ渡す．
  const before = JSON.stringify(deviceCommands.list(deviceId));
  const commands = deviceCommands.collect(deviceId, {
    supportsAck: req.body.supports_ack === true,
    ackedIds: req.body.acked_command_ids,
  });
  if (JSON.stringify(deviceCommands.list(deviceId)) !== before) persistDeviceCommands();
  res.json({ ok: true, commands });
});

// 管理サイトから「次にこのデバイスが状態報告に来た時にreboot等を
// 実行させる」ためのコマンドを予約する。Web管理画面・Discordの
// どちらのハンドラからも呼ぶ共通処理。
function queueDeviceCommand(deviceId, command) {
  if (!["reboot", "force_update_check"].includes(command)) {
    return { ok: false, error: "未対応のコマンドです" };
  }
  const record = deviceCommands.enqueue(deviceId, command);
  persistDeviceCommands();
  console.log(`🛠️ デバイス[${deviceId}]にコマンドを予約しました: ${command} (id=${record.id})`);
  return { ok: true, id: record.id };
}

if (ENABLE_WEB_ADMIN) {
  // 管理サイトから見る、全デバイスの最新状態一覧
  app.get("/admin/api/devices", (req, res) => {
    if (!requireAdminAuth(req, res)) return;
    const now = Date.now();
    const devices = [...deviceStatus.values()].map((d) => ({
      ...d,
      online: isDeviceOnline(d.receivedAt, now),
      homePrefectureId: (deviceRegionConfig.get(d.deviceId) || {}).homePrefectureId ?? null,
      // 配信・確認状態(state: pending/delivered/acked/sent_unconfirmed/expired/failed)
      commands: deviceCommands.list(d.deviceId),
    }));
    res.json({ devices });
  });

  app.post("/admin/api/devices/:deviceId/command", (req, res) => {
    if (!requireAdminAuth(req, res)) return;
    const result = queueDeviceCommand(req.params.deviceId, String(req.body.command || ""));
    if (!result.ok) return res.status(400).json({ error: result.error });
    res.json({ ok: true });
  });

  app.get("/device-admin", (req, res) => {
    res.sendFile(path.join(PUBLIC_DIR, "device-admin.html"));
  });
}

// ==================================================
// デバイスごとの地域設定(拠点の都道府県+周辺地方)
//
// 各拠点(ラズパイ1台)に都道府県を1つ割り当てると、その都道府県が
// 属する地方(region_groups.json)全体まで展開したIDリストを返す
// (例: 東京都→関東7都県)。展開はここで1回だけ行い、ラズパイ・
// 閲覧ブラウザの両方は展開済みの結果を受け取るだけにする。
//
// 管理画面で人が稀に変更するだけの設定値なので、Cloud Run再起動で
// 消えると実害が大きい(毎回設定し直しになる)ため、変更の度にGCSへ
// 保存する(activeReports永続化と同じパターン)。
// ==================================================
const REGION_GROUPS = JSON.parse(fs.readFileSync(path.join(__dirname, "region_groups.json"), "utf8")).groups;
const prefectureIdToGroup = new Map();
for (const group of REGION_GROUPS) {
  for (const id of group.prefectureIds) prefectureIdToGroup.set(id, group);
}

// public/main.js(日本全体表示での気象警報の地方単位まとめ表示)用に、
// このテーブルをそのまま公開する。region_groups.jsonをpublic/data/へ
// 複製すると内容が二重管理になってズレる恐れがあるため、既に読み込み
// 済みのREGION_GROUPSをそのまま返すだけにする
app.get("/region-groups", (req, res) => {
  res.json(REGION_GROUPS);
});

// Discordの/set_regionコマンド(都道府県名で指定)用の名前→ID解決と、
// オートコンプリート候補に使う。ブラウザ側(main.js/device-admin.html)は
// prefectures.geojsonを直接fetchするが、こちらはサーバー内部の処理なので
// 起動時に読み込んでおく
const PREFECTURE_LIST = JSON.parse(
  fs.readFileSync(path.join(PUBLIC_DIR, "data", "prefectures.geojson"), "utf8")
).features.map((f) => f.properties).sort((a, b) => a.id - b.id);
const prefectureIdByName = new Map(PREFECTURE_LIST.map((p) => [p.name, p.id]));

function expandHomePrefecture(prefectureId) {
  const group = prefectureIdToGroup.get(prefectureId);
  return group ? group.prefectureIds : [prefectureId];
}

const deviceRegionConfig = new Map(); // device_id -> { homePrefectureId, updatedAt }
const REGION_STATE_BUCKET = process.env.REGION_STATE_BUCKET || "qzss-map-state";
const REGION_STATE_FILE = "device_region_config.json";
const gcsStorage = new Storage();

// server.jsはCloud Run上でもラズパイの完全ローカルkiosk運用
// (start_pi_local.sh、インターネット接続なし)でも同じコードで動く。
// 完全ローカル運用ではそもそもインターネットに届かずGCSは使えない
// (使おうとしても無駄な待ち時間・警告ログが出るだけ)ため、
// LOCAL_STATE_ONLY=true が設定されている場合はGCSに一切アクセスせず、
// 最初からローカルディスクのJSONファイルだけを永続化先にする
// (start_demo.sh/start_prod.sh/start_pi_local.shが自動で設定する)。
// 未設定(Cloud Run本番)の場合はGCSが実質的な永続化先になる。
const LOCAL_STATE_ONLY = (process.env.LOCAL_STATE_ONLY || "").trim() === "true";
const LOCAL_STATE_DIR = process.env.QZSS_LOCAL_STATE_DIR || path.join(__dirname, ".local_state");

function localStatePath(filename) {
  return path.join(LOCAL_STATE_DIR, filename);
}

function loadLocalStateFile(filename) {
  try {
    return JSON.parse(fs.readFileSync(localStatePath(filename), "utf8"));
  } catch (err) {
    return null;
  }
}

async function loadPersistedJson(filename) {
  if (LOCAL_STATE_ONLY) return loadLocalStateFile(filename);
  try {
    const file = gcsStorage.bucket(REGION_STATE_BUCKET).file(filename);
    const [exists] = await file.exists();
    if (exists) {
      const [contents] = await file.download();
      return JSON.parse(contents.toString("utf8"));
    }
  } catch (err) {
    console.warn(`⚠️ GCSからの復元に失敗しました(${filename})。ローカルファイルを試します:`, err.message);
  }
  return loadLocalStateFile(filename);
}

function persistJson(filename, data, { nonBlockingLocal = false } = {}) {
  const json = JSON.stringify(data);
  if (nonBlockingLocal && !LOCAL_STATE_ONLY) {
    // クラウドではGCSが主保存先．フォールバック用ローカル書込みも
    // 受信処理を止めず，ファイル名ごとに順序を守って書く．
    localSaveQueue(filename, async () => {
      await fs.promises.mkdir(LOCAL_STATE_DIR, { recursive: true });
      await fs.promises.writeFile(localStatePath(filename), json);
    }).catch((err) => console.warn(`⚠️ ローカルファイルへの保存に失敗しました(${filename}):`, err.message));
  } else {
    try {
      fs.mkdirSync(LOCAL_STATE_DIR, { recursive: true });
      fs.writeFileSync(localStatePath(filename), json);
    } catch (err) {
      console.warn(`⚠️ ローカルファイルへの保存に失敗しました(${filename}):`, err.message);
    }
  }
  if (LOCAL_STATE_ONLY) return Promise.resolve();
  // 同一ファイルへのGCS保存は呼び出し順に直列化する(完了順が逆転して古い状態が
  // 最終版になるのを防ぐ)．先行が失敗しても後続は実行される．
  return gcsSaveQueue(filename, () => gcsStorage
    .bucket(REGION_STATE_BUCKET)
    .file(filename)
    .save(json, { contentType: "application/json" }))
    .catch((err) => console.warn(`⚠️ GCSへの保存に失敗しました(${filename}):`, err.message));
}
const gcsSaveQueue = createSerialQueue();
const localSaveQueue = createSerialQueue();

// ==================================================
// 拠点ごとのINGEST_TOKEN
//
// 以前は全拠点共通の1つのINGEST_TOKENだったが、1台分が漏えいすると
// 全拠点になりすまして偽の通報を送り込めてしまうため、拠点ごとに別々の
// トークンを発行できるようにする(Discordの /create_device_token)。
// 1台分が漏えいしても、そのトークンだけ再発行すれば他の拠点は無傷。
// ==================================================
const deviceIngestTokens = new Map(); // device_id -> token
const DEVICE_TOKENS_STATE_FILE = "device_ingest_tokens.json";

async function loadDeviceIngestTokens() {
  const restored = await loadPersistedJson(DEVICE_TOKENS_STATE_FILE);
  if (restored && typeof restored === "object") {
    for (const [deviceId, token] of Object.entries(restored)) deviceIngestTokens.set(deviceId, token);
    console.log(`♻️  拠点別INGEST_TOKENを復元しました(${deviceIngestTokens.size}件)`);
  }
}

function persistDeviceIngestTokens() {
  persistJson(DEVICE_TOKENS_STATE_FILE, Object.fromEntries(deviceIngestTokens));
}

// 新規発行(既存の拠点IDに対して呼ぶと再発行=旧トークンは即座に失効)
function createDeviceToken(deviceId) {
  const token = crypto.randomBytes(16).toString("hex");
  deviceIngestTokens.set(deviceId, token);
  persistDeviceIngestTokens();
  return token;
}

// トークン→拠点IDの逆引き。一致なしはundefined、共有INGEST_TOKENと
// 一致した場合はnull(拠点不明、後方互換/ローカル動作確認用)を返す
function resolveDeviceToken(token) {
  if (!token) return undefined;
  const tokenBuf = Buffer.from(token);
  for (const [deviceId, t] of deviceIngestTokens) {
    const tBuf = Buffer.from(t);
    if (tBuf.length === tokenBuf.length && crypto.timingSafeEqual(tBuf, tokenBuf)) return deviceId;
  }
  if (INGEST_TOKEN) {
    const sharedBuf = Buffer.from(INGEST_TOKEN);
    if (sharedBuf.length === tokenBuf.length && crypto.timingSafeEqual(sharedBuf, tokenBuf)) return null;
  }
  return undefined;
}

async function loadRegionConfig() {
  const restored = await loadPersistedJson(REGION_STATE_FILE);
  if (restored && typeof restored === "object") {
    for (const [deviceId, config] of Object.entries(restored)) deviceRegionConfig.set(deviceId, config);
    console.log(`♻️  デバイス地域設定を復元しました(${deviceRegionConfig.size}件)`);
  }
}

function persistRegionConfig() {
  persistJson(REGION_STATE_FILE, Object.fromEntries(deviceRegionConfig));
}

// 現在アクティブな通報(activeReports)の永続化。Cloud Runのインスタンス
// 再起動(デプロイ・コールドスタート等)を挟んでも、まだ解除されていない
// 警報が新規接続の閲覧者から見えなくならないようにする
const ACTIVE_REPORTS_STATE_FILE = "active_reports.json";

async function loadActiveReports() {
  earthquakeReceptions = new EarthquakeReceptions(await loadPersistedJson(EARTHQUAKE_RECEIPTS_FILE));
  tsunamiRevisions = new TsunamiRevisions(await loadPersistedJson(TSUNAMI_REVISIONS_FILE));
  const restored = await loadPersistedJson(ACTIVE_REPORTS_STATE_FILE);
  if (Array.isArray(restored)) {
    activeReports = restored.filter(({report}) => DisplayEvents.kind(report) !== 'earthquake'
      || report.is_test_data || !earthquakeReceptions.isCancelled(report));
    for (const entry of activeReports) {
      if (DisplayEvents.kind(entry.report) === 'tsunami') tsunamiRevisions.accept(entry.report);
      if ([1, 2, 3].includes(entry.report?.disaster_category_no) && !entry.report.is_test_data && !TrainingReportFilter.isOfficialTraining(entry.report)) {
        earthquakeReceptions.observe(entry.report, entry.receivedAt);
      }
    }
    persistJson(EARTHQUAKE_RECEIPTS_FILE, earthquakeReceptions.entries, { nonBlockingLocal: true });
    pruneStaleActiveReports(); // 長期間落ちていた場合、復元直後に古いものを除く
    console.log(`♻️  アクティブな通報を復元しました(${activeReports.length}件)`);
    seedNotifiedFromActiveReports();
  }
}

// 再起動/再デプロイで notifiedUnitsByKey(メモリ上)が消えると、復元した
// アクティブ通報の全地域が「新規」とみなされ、次の再送で一斉に再通知されて
// しまう。復元した通報の通知トークンを「通知済み」として先に登録しておき、
// 再起動後は本当に新しく増えた地域だけが通知されるようにする。
function seedNotifiedFromActiveReports() {
  const now = Date.now();
  for (const entry of activeReports) {
    const report = entry && entry.report;
    const key = notificationGroupKey(report);
    if (key === null) continue;
    const units = notificationUnits(report);
    if (units) {
      rememberNotifiedUnits(key, units.map((u) => u.token), now);
    } else {
      const sig = "sig:" + notificationTitleFor(report) + "\n" + notificationBodyFor(report);
      rememberNotifiedUnit(key, sig, now);
    }
  }
}

function persistActiveReports() {
  persistJson(ACTIVE_REPORTS_STATE_FILE, activeReports, { nonBlockingLocal: true });
}

// 管理者パスワード(/device-adminから自分で変更できる)。同じバケットに
// 別ファイルとして保存し、環境変数ADMIN_PASSWORD_HASHは「GCSにまだ何も
// 無い場合の初期値」としてのみ使う
const ADMIN_PASSWORD_STATE_FILE = "admin_password_hash.json";

async function loadAdminPasswordHash() {
  const restored = await loadPersistedJson(ADMIN_PASSWORD_STATE_FILE);
  if (restored && restored.hash) {
    currentAdminPasswordHash = restored.hash;
    console.log("♻️  管理者パスワードを復元しました");
  }
}

function persistAdminPasswordHash() {
  persistJson(ADMIN_PASSWORD_STATE_FILE, { hash: currentAdminPasswordHash, updatedAt: Date.now() });
}

// ==================================================
// 訓練放送(report_classification_no===7)の表示ON/OFF
//
// 全体の既定値(globalShowTrainingBroadcasts)と、拠点ごとの上書き
// (deviceTrainingBroadcastOverrides)の2段構え。Discordの
// /set_training_broadcasts で、deviceを指定すればその拠点だけ、
// 指定しなければ全体(=上書きしていない拠点すべて)の設定を変更できる。
// ==================================================
let globalShowTrainingBroadcasts = true;
const deviceTrainingBroadcastOverrides = new Map(); // device_id -> boolean
const TRAINING_BROADCAST_STATE_FILE = "training_broadcast_settings.json";

async function loadTrainingBroadcastSettings() {
  const restored = await loadPersistedJson(TRAINING_BROADCAST_STATE_FILE);
  if (!restored || typeof restored !== "object") return;
  if (typeof restored.global === "boolean") globalShowTrainingBroadcasts = restored.global;
  if (restored.perDevice && typeof restored.perDevice === "object") {
    for (const [deviceId, val] of Object.entries(restored.perDevice)) {
      if (typeof val === "boolean") deviceTrainingBroadcastOverrides.set(deviceId, val);
    }
  }
}

function persistTrainingBroadcastSettings() {
  persistJson(TRAINING_BROADCAST_STATE_FILE, {
    global: globalShowTrainingBroadcasts,
    perDevice: Object.fromEntries(deviceTrainingBroadcastOverrides),
  });
}

// deviceId=null/undefinedなら全体の既定値を変更する。指定すればその
// 拠点だけの上書きを設定する
function setTrainingBroadcastSetting(deviceId, enabled) {
  if (deviceId) {
    deviceTrainingBroadcastOverrides.set(deviceId, enabled);
  } else {
    globalShowTrainingBroadcasts = enabled;
  }
  persistTrainingBroadcastSettings();
}

function resolveShowTrainingBroadcasts(deviceId) {
  if (deviceId && deviceTrainingBroadcastOverrides.has(deviceId)) return deviceTrainingBroadcastOverrides.get(deviceId);
  return globalShowTrainingBroadcasts;
}

// ==================================================
// Lアラート(QzssDcxLAlert・QzssDcxMTInfo)の解析(表示・通知)ON/OFF
//
// 訓練放送ON/OFFと全く同じ2段構え(全体既定値+拠点ごとの上書き)。
// Discordの/set_lalertで、deviceを指定すればその拠点だけ、指定しなければ
// 全体(=上書きしていない拠点すべて)の設定を変更できる。
// ==================================================
let globalLalertEnabled = true;
const deviceLalertOverrides = new Map(); // device_id -> boolean
const LALERT_ENABLED_STATE_FILE = "lalert_enabled_settings.json";

async function loadLalertEnabledSettings() {
  const restored = await loadPersistedJson(LALERT_ENABLED_STATE_FILE);
  if (!restored || typeof restored !== "object") return;
  if (typeof restored.global === "boolean") globalLalertEnabled = restored.global;
  if (restored.perDevice && typeof restored.perDevice === "object") {
    for (const [deviceId, val] of Object.entries(restored.perDevice)) {
      if (typeof val === "boolean") deviceLalertOverrides.set(deviceId, val);
    }
  }
}

function persistLalertEnabledSettings() {
  persistJson(LALERT_ENABLED_STATE_FILE, {
    global: globalLalertEnabled,
    perDevice: Object.fromEntries(deviceLalertOverrides),
  });
}

// deviceId=null/undefinedなら全体の既定値を変更する。指定すればその
// 拠点だけの上書きを設定する
function setLalertEnabledSetting(deviceId, enabled) {
  if (deviceId) {
    deviceLalertOverrides.set(deviceId, enabled);
  } else {
    globalLalertEnabled = enabled;
  }
  persistLalertEnabledSettings();
}

function resolveLalertEnabled(deviceId) {
  if (deviceId && deviceLalertOverrides.has(deviceId)) return deviceLalertOverrides.get(deviceId);
  return globalLalertEnabled;
}

// 気象（10）と火山・降灰（8・9）の表示・通知は全体で同じ設定を使う．
const INFORMATION_CATEGORY_STATE_FILE = "information_category_settings.json";
let informationCategorySettings = { ...InformationSettings.defaults };
async function loadInformationCategorySettings() {
  const restored = await loadPersistedJson(INFORMATION_CATEGORY_STATE_FILE);
  if (restored) informationCategorySettings = InformationSettings.normalize(restored);
}
function setInformationCategorySettings(value) {
  informationCategorySettings = InformationSettings.normalize({ ...informationCategorySettings, ...value });
  persistJson(INFORMATION_CATEGORY_STATE_FILE, informationCategorySettings);
  broadcast(JSON.stringify({ type: "InformationCategorySettingChanged" }));
}

// ラズパイのローカルkiosk(LOCAL_STATE_ONLY=true)専用の同期エンドポイント。
// Discordの/set_training_broadcastsはCloud Run(公開URL)にしか届かず、
// LAN内だけのローカルkioskサーバーはそのWebhookを一切受け取れない。
// そのため、ラズパイの受信プログラム(read_legacy_dual.py)側がCloud Run
// の/configを定期ポーリングし(region_config_refresh_loopと同じ方式)、
// 変化を検知したらこのエンドポイント経由でローカルサーバーの設定に
// 反映する。LOCAL_STATE_ONLYでない(=Cloud Run本番)場合は絶対に登録
// しない(公開URLに無認証の設定変更エンドポイントを晒さないため)
if (LOCAL_STATE_ONLY) {
  // 設定変更なのでloopback以外(同一LANの他端末等)からは受け付けない
  const loopbackOnly = (req, res, next) =>
    guards.isLoopbackAddress(req.socket.remoteAddress) ? next() : res.status(403).json({ error: "forbidden" });
  app.post("/local-sync/training-broadcasts", loopbackOnly, (req, res) => {
    setTrainingBroadcastSetting(null, !!req.body.enabled);
    broadcast(JSON.stringify({ type: "TrainingBroadcastSettingChanged" }));
    res.status(204).end();
  });
  if (process.env.QZSS_REVIEW_MODE === "true") {
    app.post("/local-sync/reset-reports", loopbackOnly, (req, res) => {
      activeReports = [];
      latencyHistory.splice(0);
      persistActiveReports();
      persistLatencyHistory();
      broadcast(JSON.stringify({ type: "LocalReportsReset" }));
      res.status(204).end();
    });
  }
  for (const key of ["weatherEnabled", "volcanoEnabled"]) {
    app.post(`/local-sync/${key}`, loopbackOnly, (req, res) => {
      if (typeof req.body.enabled !== "boolean") return res.status(400).json({ error: "enabled must be boolean" });
      setInformationCategorySettings({ [key]: req.body.enabled });
      res.status(204).end();
    });
  }
  app.post("/local-sync/lalert", loopbackOnly, (req, res) => {
    setLalertEnabledSetting(null, !!req.body.enabled);
    broadcast(JSON.stringify({ type: "LalertSettingChanged" }));
    res.status(204).end();
  });
}

// 拠点をまるごと「忘れる」(Discordの/delete_device)。状態報告履歴・
// 予約中コマンド・地域設定・発行済みトークン(以後そのトークンでの
// 送信は拒否される)・訓練放送の個別設定をすべて削除する。
// 取り消せない操作なので呼び出し側(handleCommand)で結果を明示する
function deleteDevice(deviceId) {
  const existed =
    deviceStatus.has(deviceId) ||
    deviceCommands.hasDevice(deviceId) ||
    deviceRegionConfig.has(deviceId) ||
    deviceIngestTokens.has(deviceId) ||
    deviceTrainingBroadcastOverrides.has(deviceId) ||
    deviceLalertOverrides.has(deviceId);

  deviceStatus.delete(deviceId);
  if (deviceCommands.delete(deviceId)) persistDeviceCommands();

  if (deviceRegionConfig.delete(deviceId)) persistRegionConfig();
  if (deviceIngestTokens.delete(deviceId)) persistDeviceIngestTokens();
  if (deviceTrainingBroadcastOverrides.delete(deviceId)) persistTrainingBroadcastSettings();
  if (deviceLalertOverrides.delete(deviceId)) persistLalertEnabledSettings();

  return { ok: true, existed };
}

// 拠点の対象地域を設定する共通処理。Web管理画面・Discordのどちらの
// ハンドラからも呼ぶ(homePrefectureId=nullで未設定=全国表示に戻す)。
function setDeviceRegion(deviceId, homePrefectureId) {
  if (homePrefectureId !== null && (!Number.isInteger(homePrefectureId) || !prefectureIdToGroup.has(homePrefectureId))) {
    return { ok: false, error: "不正な都道府県IDです" };
  }
  if (homePrefectureId === null) {
    deviceRegionConfig.delete(deviceId);
  } else {
    deviceRegionConfig.set(deviceId, { homePrefectureId, updatedAt: Date.now() });
  }
  persistRegionConfig();
  console.log(`🗾 デバイス[${deviceId}]の地域設定を更新しました: ${homePrefectureId ?? "(全国)"}`);
  return { ok: true };
}

if (ENABLE_WEB_ADMIN) {
  app.get("/admin/api/devices/:deviceId/region", (req, res) => {
    if (!requireAdminAuth(req, res)) return;
    const config = deviceRegionConfig.get(req.params.deviceId) || { homePrefectureId: null, updatedAt: null };
    res.json(config);
  });

  app.post("/admin/api/devices/:deviceId/region", (req, res) => {
    if (!requireAdminAuth(req, res)) return;
    const raw = req.body.homePrefectureId;
    const homePrefectureId = raw === null || raw === undefined || raw === "" ? null : Number(raw);
    const result = setDeviceRegion(req.params.deviceId, homePrefectureId);
    if (!result.ok) return res.status(400).json({ error: result.error });
    res.json({ ok: true });
  });
}

// ラズパイ本体・閲覧ブラウザ(?device=拠点ID)の両方が参照する公開エンドポイント。
// 地域設定自体は機密情報ではないため認証は無し。
app.get("/device-region/:deviceId", (req, res) => {
  const config = deviceRegionConfig.get(req.params.deviceId);
  if (!config) {
    return res.json({ deviceId: req.params.deviceId, homePrefectureId: null, prefectureIds: null });
  }
  res.json({
    deviceId: req.params.deviceId,
    homePrefectureId: config.homePrefectureId,
    prefectureIds: expandHomePrefecture(config.homePrefectureId),
  });
});

// ブラウザ(main.js)が起動時に読む、表示挙動の設定値。?device=拠点IDを
// 付ければその拠点の上書き設定(無ければ全体設定)を返す。機密情報では
// ないため認証は無し
app.get("/config", (req, res) => {
  const deviceId = req.query.device ? String(req.query.device) : null;
  res.json({
    showTrainingBroadcasts: resolveShowTrainingBroadcasts(deviceId),
    lalertEnabled: resolveLalertEnabled(deviceId),
    ...informationCategorySettings,
    webVersion: fs.readFileSync(path.join(__dirname, 'VERSION'), 'utf8').trim(),
  });
});

// 並行移行中だけ，通知判定用の公開設定を主系統から同期する．
if (LOCAL_STATE_ONLY && process.env.QZSS_CONFIG_SOURCE_URL) {
  const source = new URL(process.env.QZSS_CONFIG_SOURCE_URL);
  if (source.protocol !== 'https:') throw new Error('config source requires HTTPS');
  const syncConfig = async () => {
    try {
      const response = await fetch(source, { signal: AbortSignal.timeout(5000) });
      if (!response.ok) throw new Error('config unavailable');
      const config = await response.json();
      if (typeof config.showTrainingBroadcasts === 'boolean' && config.showTrainingBroadcasts !== globalShowTrainingBroadcasts) setTrainingBroadcastSetting(null, config.showTrainingBroadcasts);
      if (typeof config.lalertEnabled === 'boolean' && config.lalertEnabled !== globalLalertEnabled) setLalertEnabledSetting(null, config.lalertEnabled);
      const changes = {};
      for (const key of ['weatherEnabled', 'volcanoEnabled']) if (typeof config[key] === 'boolean' && config[key] !== informationCategorySettings[key]) changes[key] = config[key];
      if (Object.keys(changes).length) setInformationCategorySettings(changes);
    } catch { console.warn('config source temporarily unavailable; keeping previous settings'); }
  };
  setInterval(syncConfig, 60000).unref();
}

// ==================================================
// Discord Bot(HTTP Interactionsエンドポイント)
//
// Web管理画面(/device-admin)の代わりに、Discordのスラッシュコマンドで
// 再起動予約・更新確認予約・拠点の地域設定を行う。Cloud Runは常駐
// プロセスを前提としないため、Gateway Bot(WebSocket常時接続)ではなく
// DiscordがコマンドのたびにこのURLへPOSTしてくるHTTP方式を使う
// (ステートレスなリクエスト/レスポンスで、既存のExpress構成とそのまま
// 相性が良い)。
//
// 署名検証(Ed25519)は discord-interactions パッケージを使う。管理者
// 認証はNode標準cryptoのみで実装した経緯があるが、ここは外部から
// 到達可能なWebhookの検証というセキュリティクリティカルな箇所なので、
// 生鍵の扱いを自前実装するリスクを避けて小さな専用ライブラリに頼る。
// ==================================================
const DISCORD_PUBLIC_KEY = (process.env.DISCORD_PUBLIC_KEY || "").trim();
// 管理者IDが未設定ならDiscord操作は全て拒否する(署名だけでは利用者を限定できない)．
const DISCORD_ADMIN_USER_ID = (process.env.DISCORD_ADMIN_USER_ID || "").trim();

function ephemeralReply(content) {
  return {
    type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
    data: { content, flags: InteractionResponseFlags.EPHEMERAL },
  };
}

function findFocusedOption(options) {
  for (const opt of options || []) {
    if (opt.focused) return opt;
    if (opt.options) {
      const nested = findFocusedOption(opt.options);
      if (nested) return nested;
    }
  }
  return null;
}

// device/prefectureオプションのオートコンプリート。素の文字列入力だと
// デバイスIDや都道府県名の打ち間違いで無言のエラーになりやすいため、
// 既存データ(deviceStatus/PREFECTURE_LIST)から候補を絞り込んで返す
function handleAutocomplete(interaction) {
  if (!guards.isAuthorizedDiscordUser(interaction, DISCORD_ADMIN_USER_ID)) {
    return { type: InteractionResponseType.APPLICATION_COMMAND_AUTOCOMPLETE_RESULT, data: { choices: [] } };
  }
  const focused = findFocusedOption(interaction.data.options);
  const query = String((focused && focused.value) || "").toLowerCase();
  let choices = [];
  if (focused && focused.name === "device") {
    // create_device_tokenは未稼働の新規拠点にも使うため、状態報告済み
    // (deviceStatus)だけでなく既にトークン発行済み(deviceIngestTokens)の
    // IDも候補に含める。他のコマンドは動いている拠点だけで十分だが、
    // 含めても害はないので共通化する
    const knownIds = new Set([...deviceStatus.keys(), ...deviceIngestTokens.keys()]);
    choices = [...knownIds]
      .filter((id) => id.toLowerCase().includes(query))
      .slice(0, 25)
      .map((id) => ({ name: id, value: id }));
  } else if (focused && focused.name === "prefecture") {
    choices = PREFECTURE_LIST
      .filter((p) => p.name.includes(query))
      .slice(0, 25)
      .map((p) => ({ name: p.name, value: p.name }));
  }
  return { type: InteractionResponseType.APPLICATION_COMMAND_AUTOCOMPLETE_RESULT, data: { choices } };
}

function handleCommand(interaction) {
  if (!guards.isAuthorizedDiscordUser(interaction, DISCORD_ADMIN_USER_ID)) {
    return ephemeralReply("⛔ このコマンドを実行する権限がありません。");
  }
  const options = {};
  for (const opt of interaction.data.options || []) options[opt.name] = opt.value;
  const deviceId = String(options.device || "");

  if (interaction.data.name === "reboot") {
    const result = queueDeviceCommand(deviceId, "reboot");
    return ephemeralReply(result.ok
      ? `✅ ${deviceId} に再起動を予約しました(次回の状態報告時に配信され，端末のackで確認済みになります．期限24時間．ID: ${result.id})`
      : `❌ ${result.error}`);
  }
  if (interaction.data.name === "update_check") {
    const result = queueDeviceCommand(deviceId, "force_update_check");
    return ephemeralReply(result.ok ? `✅ ${deviceId} に更新確認を予約しました(ID: ${result.id})` : `❌ ${result.error}`);
  }
  if (interaction.data.name === "set_region") {
    const prefectureName = String(options.prefecture || "");
    const prefectureId = prefectureIdByName.get(prefectureName);
    if (prefectureId === undefined) return ephemeralReply(`❌ 都道府県「${prefectureName}」が見つかりません`);
    const result = setDeviceRegion(deviceId, prefectureId);
    return ephemeralReply(result.ok
      ? `✅ ${deviceId} の対象地域を「${prefectureName}」周辺に設定しました`
      : `❌ ${result.error}`);
  }
  if (interaction.data.name === "clear_region") {
    if (!deviceId) return ephemeralReply("❌ deviceを指定してください");
    const result = setDeviceRegion(deviceId, null);
    return ephemeralReply(result.ok
      ? `✅ ${deviceId} の対象地域設定を解除しました(絞り込み無し・全国に戻りました)`
      : `❌ ${result.error}`);
  }
  if (interaction.data.name === "create_device_token") {
    if (!deviceId) return ephemeralReply("❌ deviceを指定してください");
    const alreadyExisted = deviceIngestTokens.has(deviceId);
    const token = createDeviceToken(deviceId);
    return ephemeralReply(
      `✅ ${deviceId} 用のトークンを${alreadyExisted ? "再発行しました(旧トークンは失効しました)" : "発行しました"}。\n` +
      `この拠点の \`qzss.env\` に設定してください:\n` +
      `\`\`\`\nQZSS_DEVICE_ID=${deviceId}\nQZSS_INGEST_TOKEN=${token}\n\`\`\``
    );
  }
  if (interaction.data.name === "set_training_broadcasts") {
    const enabled = !!options.enabled;
    const targetDevice = deviceId || null; // device未指定なら全体設定を変更する
    setTrainingBroadcastSetting(targetDevice, enabled);
    // 既に繋がっているブラウザは/configをページ読み込み時にしか見ないため、
    // このままだと「OFFにしたのに今表示中の訓練放送が消えない」ことに
    // なる。設定変更をWebSocketで通知し、各クライアント側で即座に
    // /configを再取得して反映(表示中のものもクリア)させる
    broadcast(JSON.stringify({ type: "TrainingBroadcastSettingChanged" }));
    return ephemeralReply(
      targetDevice
        ? `✅ ${targetDevice} の訓練放送表示を${enabled ? "ON" : "OFF"}にしました(この拠点だけの設定)`
        : `✅ 全体(拠点ごとの上書きが無い端末すべて)の訓練放送表示を${enabled ? "ON" : "OFF"}にしました`
    );
  }
  if (interaction.data.name === "set_information_categories") {
    if (typeof options.weather !== "boolean" || typeof options.volcano !== "boolean") return ephemeralReply("気象と火山のON/OFFを両方指定してください．");
    setInformationCategorySettings({ weatherEnabled: options.weather, volcanoEnabled: options.volcano });
    return ephemeralReply(`気象情報の表示・通知：${options.weather ? "ON" : "OFF"}，火山・降灰の表示・通知：${options.volcano ? "ON" : "OFF"}．全画面と通知に適用します．`);
  }
  if (interaction.data.name === "set_lalert") {
    const enabled = !!options.enabled;
    const targetDevice = deviceId || null; // device未指定なら全体設定を変更する
    setLalertEnabledSetting(targetDevice, enabled);
    // set_training_broadcastsと同じ理由(既に繋がっているブラウザへ即時反映)
    broadcast(JSON.stringify({ type: "LalertSettingChanged" }));
    return ephemeralReply(
      targetDevice
        ? `✅ ${targetDevice} のLアラート表示・通知を${enabled ? "ON" : "OFF"}にしました(この拠点だけの設定)`
        : `✅ 全体(拠点ごとの上書きが無い端末すべて)のLアラート表示・通知を${enabled ? "ON" : "OFF"}にしました`
    );
  }
  if (interaction.data.name === "delete_device") {
    if (!deviceId) return ephemeralReply("❌ deviceを指定してください");
    const result = deleteDevice(deviceId);
    if (!result.existed) return ephemeralReply(`ℹ️ ${deviceId} という拠点の記録は元々ありませんでした`);
    return ephemeralReply(
      `✅ ${deviceId} を削除しました(状態報告・地域設定・トークン・訓練放送設定を全て削除。` +
      `トークンは即座に無効化されたので、以後そのトークンでの送信は拒否されます)`
    );
  }
  return ephemeralReply("❌ 未対応のコマンドです");
}

app.post("/discord/interactions", async (req, res) => {
  const signature = req.get("X-Signature-Ed25519");
  const timestamp = req.get("X-Signature-Timestamp");
  const isValid = DISCORD_PUBLIC_KEY && signature && timestamp && req.rawBody &&
    (await verifyKey(req.rawBody, signature, timestamp, DISCORD_PUBLIC_KEY));
  if (!isValid) return res.status(401).send("invalid request signature");

  const interaction = req.body;
  if (interaction.type === InteractionType.PING) {
    return res.json({ type: InteractionResponseType.PONG });
  }
  if (interaction.type === InteractionType.APPLICATION_COMMAND_AUTOCOMPLETE) {
    return res.json(handleAutocomplete(interaction));
  }
  if (interaction.type === InteractionType.APPLICATION_COMMAND) {
    return res.json(handleCommand(interaction));
  }
  res.status(400).json({ error: "unsupported interaction type" });
});

const server = http.createServer(app);

Promise.all([
  loadRegionConfig(),
  loadAdminPasswordHash(),
  loadDeviceIngestTokens(),
  loadTrainingBroadcastSettings(),
  loadLalertEnabledSettings(),
  loadInformationCategorySettings(),
  loadActiveReports(),
  loadLatencyHistory(),
  loadPushSubscriptions(),
  loadDeviceCommands(),
]).finally(() => {
  server.listen(PORT, LISTEN.host, () => {
    console.log(`✅ サーバー起動: http://localhost:${PORT} (bind ${LISTEN.host}:${PORT}, ${INGEST_TOKEN ? "認証あり" : "トークン未設定"})`);
    if (!INGEST_TOKEN) {
      console.warn(
        LISTEN.exposed
          ? "⚠️ INGEST_TOKEN が未設定です。loopback以外からの /ingest 等は拒否されます(QZSS_ALLOW_INSECURE_LAN=true で無認証を許可できますが非推奨)"
          : "ℹ️ INGEST_TOKEN が未設定です。loopbackからの接続のみ無認証で受け付けます"
      );
    }
  });
});

const wss = new WebSocket.Server({ server });
let lastReceiverHeartbeat = null;

wss.on("connection", (ws) => {
  console.log("WebSocket クライアント接続");
  // 新規閲覧者にも直近の受信状態を即時に渡す．古い情報を新着として扱わないよう
  // サーバーが測った経過時間を渡し，ブラウザ側で残りの有効時間を計算する．
  if (lastReceiverHeartbeat) {
    const { report, receivedAt } = lastReceiverHeartbeat;
    ws.send(JSON.stringify({
      type: "ReceiverStatus",
      ageMs: Date.now() - receivedAt,
      serial_connected: report.serial_connected,
      satellite_id: report.satellite_id,
      satellite_prn: report.satellite_prn,
    }));
  }
  // Cloud Runではアイドル中にタイマーが動かないことがあるため，再接続時にも
  // TTLを確認する．期限切れのEEWを再送するとブラウザ側の表示期限が
  // 接続時刻から延び，取消が届いていない速報が再び表示されてしまう．
  pruneStaleActiveReports();
  // 保持している「現在アクティブな」通報を、新しく繋がったクライアントにだけ
  // 順番に再送する(ブラウザ側の統合ロジックが同じ表示状態を再現する)。
  // client_timestamps(T0-T3)は元の配信時刻のまま埋め込まれているため、
  // そのまま送るとブラウザが「今」をT4として計算し、実際の受信からの
  // 経過時間がまるごとレイテンシとして記録されてしまう(実機で数時間分の
  // 異常値として確認)。再送分はレイテンシ計測の対象外にする
  for (const entry of activeReports) {
    const { client_timestamps, ...report } = entry.report;
    // EEWの赤い予測範囲は元の受信から5分で消す．再接続時に
    // ブラウザの接続時刻から5分を数え直さないよう，保存時刻からの経過を渡す．
    ws.send(JSON.stringify({ ...report, display_phase_age_ms: 0, replay_age_ms: Math.max(0, Date.now() - entry.receivedAt),
      display_first_received_age_ms: Math.max(0, Date.now() - (entry.firstReceivedAt ?? entry.receivedAt)),
      display_last_received_age_ms: Math.max(0, Date.now() - (entry.lastReceivedAt ?? entry.receivedAt)) }));
  }
});

function broadcast(line) {
  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN) {
      client.send(line);
    }
  }
}

// ローカル動作確認用(start_demo.sh / start_prod.sh): qzss_pipe が
// 存在する場合のみFIFOを読み続けて全クライアントへブロードキャストする。
// 実機のないクラウド環境ではFIFOは作らないので、この経路は使われず
// /ingest 経由の受信のみになる。
let fifoReader;
let shuttingDown = false;

function readFIFO() {
  if (shuttingDown) return;
  // FIFOのopen待ちを子プロセスに隔離し，送信元がいないときにも終了できる．
  const reader = spawn("cat", [FIFO_PATH], { stdio: ["ignore", "pipe", "ignore"] });
  fifoReader = reader;
  let buffer = "";
  const stream = reader.stdout.setEncoding("utf8");

  stream.on("data", (chunk) => {
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = lines.pop(); // 最後の未完成行は次回に持ち越す

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      console.log("📦 FIFO受信:", trimmed.slice(0, 400));
      handleIncomingLine(trimmed);
    }
  });

  reader.on("error", (err) => {
    console.error("❌ FIFO読み取りエラー:", err);
  });
  reader.on("close", (code) => {
    if (shuttingDown) return;
    if (code === 0) readFIFO();
    else setTimeout(readFIFO, 2000);
  });
}

if (process.env.QZSS_ENABLE_FIFO === 'true' && fs.statSync(FIFO_PATH, {throwIfNoEntry:false})?.isFIFO()) {
  readFIFO();
} else {
  console.log("ℹ️ qzss_pipe が無いため、/ingest 経由の受信のみ待ち受けます");
}

// Cloud Runの停止(SIGTERM)時に，間引いていた保存を書き切ってから終了する
process.on("SIGTERM", async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  fifoReader?.kill();
  for (const {timer} of partialPushRetries.values()) clearTimeout(timer);
  server.close();
  const forceExit = setTimeout(() => process.exit(1), 9000);
  try {
    await Promise.allSettled([...inFlightPushes]);
    await latencyPersist.flush();
    await gcsSaveQueue.drain();
    await localSaveQueue.drain();
    clearTimeout(forceExit);
    process.exit(0);
  } catch (err) {
    console.warn("⚠️ 終了前の状態保存に失敗しました:", err.message);
    clearTimeout(forceExit);
    process.exit(1);
  }
});
