// ラズパイ本体のkiosk表示(localhostでアクセス)では、操作する人が
// その場にいない前提(マウス・タッチ操作は一切無い)。通知ボタンの
// 非表示だけでなく、地図の操作ハンドラ自体を無効化する判定にも使う
// ?web-preview=1 はローカルで公開Web版の操作感を確認するための指定．
const IS_LOCAL_KIOSK = ['localhost', '127.0.0.1'].includes(location.hostname)
  && !(location.port !== '8080' && new URLSearchParams(location.search).get('web-preview') === '1');
const IS_TEST_SANDBOX = new URLSearchParams(location.search).get('sandbox') === '1';
if (IS_LOCAL_KIOSK) document.body.classList.add('is-kiosk');
const IS_NATIVE_RENDERER = window.QZSS_NATIVE_RENDERER;
const MapMarker = IS_NATIVE_RENDERER ? QzssNativeMarker : maplibregl.Marker;

// ==================================================
// 時計表示
// ==================================================
function get_time() {
  const now = new Date();
  const h = String(now.getHours()).padStart(2, '0');
  const m = String(now.getMinutes()).padStart(2, '0');
  const s = String(now.getSeconds()).padStart(2, '0');
  document.getElementById('now_time').textContent = `${h}:${m}:${s}`;
}
setInterval(get_time, 1000);
get_time();

function nowTimeString() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
}

// ==================================================
// オンライン・オフライン判定
// ==================================================
// 時計横のピルは2つの状態を合わせて表示する:
// 1. ブラウザ⇔サーバーのWebSocket接続(wsState)
// 2. 現地の受信機(ラズパイ/PC + アンテナ)からのハートビート
//    (read_legacy.py が30秒おきに送ってくる。90秒途絶えたらオフライン扱い)
// 公開サイトではWebSocket接続だけで受信機をオンラインと判定しない．
// ローカルのテスト表示のみ，受信機がなくてもWebSocket接続を表示できる．
const HEARTBEAT_TIMEOUT_MS = 90000;
let wsState = 'offline'; // 'online' | 'reconnecting' | 'offline'
let lastHeartbeatTime = null;
let wsConnectedAt = null;
let receiverSerialConnected = null;

function updateConnectionStatus(state) {
  wsState = state;
  refreshStatusPill();
}

// 受信機が最後に確認した衛星．ハートビートには対象外カテゴリも含む
// 直近の衛星IDが載るため，各防災情報カードの送信衛星とは異なり得る．
// 防災情報の再送で上書きせず，実際の衛星受信時刻を持たないため時刻も表示しない．
let lastSatelliteInfo = null; // { satelliteId, satellitePrn }

function noteSatelliteReceived(report) {
  if (typeof report.satellite_id !== 'number') return;
  lastSatelliteInfo = {
    satelliteId: report.satellite_id,
    satellitePrn: report.satellite_prn,
  };
  refreshStatusPill();
}

function noteReceiverHeartbeat(report, ageMs = 0) {
  if (!Number.isFinite(ageMs) || ageMs < 0) return;
  lastHeartbeatTime = Date.now() - ageMs;
  receiverSerialConnected = report.serial_connected !== false;
  noteSatelliteReceived(report);
  refreshStatusPill();
}

function refreshStatusPill() {
  const statusEl = document.getElementById('status');
  const satelliteEl = document.getElementById('satellite_info');
  if (IS_TEST_SANDBOX) {
    statusEl.textContent = '🧪 テスト画面';
    statusEl.className = 'status-pill status-reconnecting';
    if (satelliteEl) satelliteEl.textContent = '疑似データによる検証／衛星の実受信ではありません';
    return;
  }
  if (wsState === 'reconnecting') {
    statusEl.textContent = '🟡 再接続中';
    statusEl.className = 'status-pill status-reconnecting';
    if (satelliteEl) satelliteEl.textContent = '';
    return;
  }
  if (wsState === 'offline') {
    statusEl.textContent = '🔴 オフライン';
    statusEl.className = 'status-pill status-offline';
    if (satelliteEl) satelliteEl.textContent = '';
    return;
  }
  if (!IS_LOCAL_KIOSK && lastHeartbeatTime === null) {
    const timedOut = wsConnectedAt !== null && Date.now() - wsConnectedAt > HEARTBEAT_TIMEOUT_MS;
    statusEl.textContent = timedOut ? '🔴 受信機オフライン' : '🟡 受信確認待ち';
    statusEl.className = timedOut ? 'status-pill status-offline' : 'status-pill status-reconnecting';
    if (satelliteEl) satelliteEl.textContent = '';
    return;
  }
  // wsState === 'online' の場合、ハートビートの途絶もオフライン扱いにする
  if (lastHeartbeatTime !== null && Date.now() - lastHeartbeatTime > HEARTBEAT_TIMEOUT_MS) {
    if (statusEl.textContent !== '🔴 受信機オフライン') {
      const sec = Math.round((Date.now() - lastHeartbeatTime) / 1000);
      console.log(`🔴 ハートビート途絶によりオフライン表示に切り替え(最終受信から${sec}秒経過、閾値${HEARTBEAT_TIMEOUT_MS / 1000}秒)`);
    }
    statusEl.textContent = '🔴 受信機オフライン';
    statusEl.className = 'status-pill status-offline';
    if (satelliteEl) satelliteEl.textContent = '';
    return;
  }
  if (receiverSerialConnected === false) {
    statusEl.textContent = '🔴 受信機の接続を確認できません';
    statusEl.className = 'status-pill status-offline';
    if (satelliteEl) satelliteEl.textContent = '';
    return;
  }
  if (statusEl.textContent !== '🟢 オンライン' && lastHeartbeatTime !== null) {
    console.log(`🟢 ハートビート受信によりオンライン表示に復帰: ${nowTimeString()}`);
  }
  statusEl.textContent = '🟢 オンライン';
  statusEl.className = 'status-pill status-online';
  if (satelliteEl) {
    if (lastSatelliteInfo) {
      const name = SATELLITE_NAMES[lastSatelliteInfo.satelliteId] || `PRN${lastSatelliteInfo.satellitePrn}`;
      satelliteEl.textContent = `受信機が最後に確認した衛星: ${name}`;
    } else {
      satelliteEl.textContent = '衛星情報をまだ受信していません';
    }
  }
}
setInterval(refreshStatusPill, 5000);

// ==================================================
// 表示する通報の種類を絞り込む
// (緊急地震速報・震源・震度速報・津波関連のみ画面を更新する。
//  それ以外の種別は受信はするが、画面はそのまま保つ)
// ==================================================
const ALLOWED_CATEGORIES = new Set([1, 2, 3, 5]); // EEW, 震源, 震度, 津波

// 衛星から実際に配信される公式の訓練/試験放送(report_classification_no
// ===7、月2回程度)を地図・パネルに表示するかどうか。trueにすると本物の
// 警報と全く同じズーム・塗りつぶし・パネル表示を行うが、バッジ・
// タイトルに「[訓練]」を付与して見分けられるようにする(severityClass
// が既にsev-training色を返す)。
// サーバー側(GCS/ローカルファイルに永続化、Discordの
// /set_training_broadcasts で変更)から起動時に取得する。取得できる
// までの既定値・取得失敗時のフォールバックはtrue(従来通り表示する)
let showTrainingBroadcasts = false;
// Lアラート(QzssDcxLAlert・QzssDcxMTInfo)の解析(表示・通知)ON/OFF。
// showTrainingBroadcastsと同じくサーバー側(Discordの/set_lalertで変更)
// から起動時に取得する。既定値・取得失敗時のフォールバックはtrue
let lalertEnabled = true;
let informationCategorySettings = { ...InformationSettings.defaults };
let displaySettingsAvailable = false;
let displaySettingsRetry = null;
async function loadShowTrainingBroadcastsSetting() {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 3000);
  try {
    const url = LOCKED_DEVICE_ID ? `/config?device=${encodeURIComponent(LOCKED_DEVICE_ID)}` : '/config';
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`config HTTP ${res.status}`);
    const data = await res.json();
    if (typeof data.showTrainingBroadcasts !== 'boolean') throw new Error('invalid display settings');
    clearTimeout(displaySettingsRetry);
    displaySettingsAvailable = true;
    showTrainingBroadcasts = data.showTrainingBroadcasts === true;
    informationCategorySettings = InformationSettings.normalize(data);
    if (typeof data.lalertEnabled === 'boolean') lalertEnabled = data.lalertEnabled;
  } catch (err) {
    displaySettingsAvailable = false;
    showTrainingBroadcasts = false;
    informationCategorySettings = { ...InformationSettings.defaults };
    lalertEnabled = false;
    clearTimeout(displaySettingsRetry);
    displaySettingsRetry = setTimeout(async () => {
      const before = [showTrainingBroadcasts, lalertEnabled, informationCategorySettings.weatherEnabled, informationCategorySettings.volcanoEnabled];
      await loadShowTrainingBroadcastsSetting();
      clearActiveTrainingContent();
      clearActiveLalertContent();
      clearDisabledInformationCategories();
      const after = [showTrainingBroadcasts, lalertEnabled, informationCategorySettings.weatherEnabled, informationCategorySettings.volcanoEnabled];
      if (after.some((enabled, i) => enabled && !before[i]) && socket?.readyState === WebSocket.OPEN) {
        intentionalReconnect = true;
        socket.close();
      }
    }, 30000);
    console.warn('表示設定を取得できないため，公式訓練・気象・火山はOFFにし，再取得します．', err);
  } finally { clearTimeout(timeout); }
  renderLAlertDisplay();
}

// 震度速報の震度コード(1〜7) -> 表示ラベル/色
// 彩度を抑えた単一の暖色グラデーション(穏やかな青→黄土→橙→赤→深いえんじ色)にして、
// ダークな地図/UIの中で浮かないよう、また階調が自然につながるようにしている
const SEISMIC_INTENSITY_LABELS = {
  1: '4未満', 2: '4', 3: '5弱', 4: '5強', 5: '6弱', 6: '6強', 7: '7',
};
const SEISMIC_INTENSITY_COLORS = {
  1: '#7ea6c4', // 4未満
  2: '#dbb85c', // 震度4
  3: '#d99a45', // 震度5弱
  4: '#c97a3f', // 震度5強
  5: '#b2543f', // 震度6弱
  6: '#8f3636', // 震度6強
  7: '#5c2a4d', // 震度7
};
const SEISMIC_INTENSITY_TEXT_COLORS = {
  1: '#111', 2: '#111', 3: '#111', 4: '#fff', 5: '#fff', 6: '#fff', 7: '#fff',
};

// 津波警報コード -> 表示色
const TSUNAMI_COLORS = {
  4: '#c800c8', // 大津波警報
  5: '#c800c8', // 大津波警報：発表
  3: '#ff2800', // 津波警報
  15: '#ff9900', // その他の警報
  1: '#8c8c8c', // 津波なし
  2: '#8c8c8c', // 警報解除
};
const TSUNAMI_DEFAULT_COLOR = '#00a0e9';

// 通報のsatellite_id (= PRNの下位6bit) -> みちびき衛星の号機名
// L1S信号の公式PRN割当 (IS-QZSS-L1S / IS-QZSS-DCX-004 Table 5.6-3) に準拠:
//   PRN183=QZS-1(初号機), 184=QZS-2(2号機), 185=QZS-4(4号機),
//   186=QZS-1R(初号機後継機), 189=QZS-3(3号機)
// ※185=4号機/189=3号機。DCR同人誌の対応表は185↔189が逆だったため注意。
const SATELLITE_NAMES = {
  55: 'みちびき初号機',       // PRN183 = QZS-1 (運用終了済み)
  56: 'みちびき2号機',       // PRN184 = QZS-2
  57: 'みちびき4号機',       // PRN185 = QZS-4
  58: 'みちびき初号機後継機', // PRN186 = QZS-1R
  61: 'みちびき3号機',       // PRN189 = QZS-3
};

// 緊急地震速報の「予報区コード」(71種、azarashiのqzss_dcr_jma_eew_forecast_region)
// -> 都道府県ID(prefectures.geojsonのid、1〜47)。
// 地方単位(中国・四国・九州など)は構成する都道府県すべてに展開する。
const EEW_REGION_TO_PREFECTURE_IDS = {
  1: [1], 2: [1], 3: [1], 4: [1], // 北海道各地域
  5: [2], 6: [3], 7: [4], 8: [5], 9: [6], 10: [7],
  11: [8], 12: [9], 13: [10], 14: [11], 15: [12], 16: [13],
  17: [13], 18: [13], // 伊豆諸島・小笠原 -> 東京都
  19: [14], 20: [15], 21: [16], 22: [17], 23: [18], 24: [19],
  25: [20], 26: [21], 27: [22], 28: [23], 29: [24], 30: [25],
  31: [26], 32: [27], 33: [28], 34: [29], 35: [30], 36: [31],
  37: [32], 38: [33], 39: [34], 40: [35], 41: [36], 42: [37],
  43: [38], 44: [39], 45: [40], 46: [41], 47: [42], 48: [43],
  49: [44], 50: [45], 51: [46],
  52: [46], // 奄美(群島) -> 鹿児島県
  53: [47], 54: [47], 55: [47], 56: [47], // 沖縄本島・大東島・宮古島・八重山
  57: [1], // 北海道(全域)
  58: [2, 3, 4, 5, 6, 7], // 東北
  59: [8, 9, 10, 11, 12, 13, 14], // 関東
  60: [13], 61: [13], // 伊豆諸島・小笠原
  62: [15, 16, 17, 18], // 北陸
  63: [19, 20], // 甲信
  64: [21, 22, 23, 24], // 東海
  65: [25, 26, 27, 28, 29, 30], // 近畿
  66: [31, 32, 33, 34, 35], // 中国
  67: [36, 37, 38, 39], // 四国
  68: [40, 41, 42, 43, 44, 45, 46], // 九州
  69: [46], // 奄美(群島)
  70: [47], // 沖縄
  // 80: その他の府県予報区および地方予報区 -> 対応なし
};

// 下地の湖の色．警報の色と紛れないくすんだ青にする
const BASE_WATER_COLOR = '#5683ad';

// azarashiのqzss_dcr_jma_flood_warning_level。1(解除)は塗りつぶし不要
// (警報が続いている河川だけ地図に出す)なので含めない。
// 一時期、気象警報の赤・黄と見分けにくいという指摘を受けて青緑にしたが、
// 河川は赤系がいいという要望で再度赤系に戻した。ただし気象警報の赤
// (sev-keihou #e63946・sev-warning #d9822b)とは色味(テラコッタ〜
// レンガ色)をずらして、それでも見分けやすくしてある。
// .report-headline.sev-flood-caution/sev-flood-keihouと同じ色に揃えて
// ある(地図の色とパネルの色が食い違わないように)。4(氾濫発生情報、
// 最も深刻)はsev-emergencyのまま=他の緊急事態と同じ赤で統一する
const FLOOD_WARNING_LEVEL_COLOR = {
  2: '#c97b5f', // 氾濫警戒情報
  3: '#a8402f', // 氾濫危険情報
  4: '#b3261e', // 氾濫発生情報
};


// ==================================================
// 座標計算まわりの小さなユーティリティ
// (精密なGISライブラリではなく、地図上にざっくり
//  マーカー/ハイライトを置くための簡易実装)
// ==================================================
function eachCoordinate(coords, cb) {
  if (typeof coords[0] === 'number') {
    cb(coords);
    return;
  }
  for (const c of coords) eachCoordinate(c, cb);
}

// 配信済みGeoJSONの座標は読み込み後に変更しない．同じ県や沿岸を
// 続報・ズームのたびに全頂点走査しないよう，形状オブジェクト単位で保持する．
const geometryBoundsCache = new WeakMap();
const mainLandBoundsCache = new WeakMap();
const geometryCentroidCache = new WeakMap();

function geometryBounds(geometry) {
  if (geometryBoundsCache.has(geometry)) return geometryBoundsCache.get(geometry);
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  eachCoordinate(geometry.coordinates, ([x, y]) => {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  });
  const bounds = [minX, minY, maxX, maxY];
  geometryBoundsCache.set(geometry, bounds);
  return bounds;
}

// 都道府県ジオメトリの「主要な陸地」だけでズーム範囲を決める。
// 東京都(小笠原諸島)や鹿児島県(奄美群島)のように、本土から大きく
// 離れた属島を含む都道府県だと、単純な座標の最小・最大(bounding box)
// では離島に引っ張られて中心が本土から大きくズレてしまう(例: 東京都
// 単体だと中心が父島沖になり、本土が画面外になってしまう)。
// MultiPolygonの場合は、bbox面積が最大のポリゴン(=本土)だけを使う
function mainLandBounds(geometry) {
  if (geometry.type !== 'MultiPolygon') return geometryBounds(geometry);
  if (mainLandBoundsCache.has(geometry)) return mainLandBoundsCache.get(geometry);
  let best = null;
  let bestArea = -1;
  for (const rings of geometry.coordinates) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    eachCoordinate(rings, ([x, y]) => {
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    });
    const area = (maxX - minX) * (maxY - minY);
    if (area > bestArea) {
      bestArea = area;
      best = [minX, minY, maxX, maxY];
    }
  }
  const bounds = best || geometryBounds(geometry);
  mainLandBoundsCache.set(geometry, bounds);
  return bounds;
}

function geometryCentroid(geometry) {
  if (geometryCentroidCache.has(geometry)) return geometryCentroidCache.get(geometry);
  let sumX = 0, sumY = 0, n = 0;
  eachCoordinate(geometry.coordinates, ([x, y]) => {
    sumX += x; sumY += y; n++;
  });
  const centroid = n ? [sumX / n, sumY / n] : null;
  geometryCentroidCache.set(geometry, centroid);
  return centroid;
}

function unionBounds(boundsList) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [a, b, c, d] of boundsList) {
    if (a < minX) minX = a;
    if (b < minY) minY = b;
    if (c > maxX) maxX = c;
    if (d > maxY) maxY = d;
  }
  return [minX, minY, maxX, maxY];
}

// 気象庁の 度分秒(+南緯/西経フラグ) を10進度に変換する
// (QzssDcReportJmaHypocenter の coordinates_of_hypocenter 形式)
function dmsToDecimal({ d, m, s, negative }) {
  const value = d + m / 60 + s / 3600;
  return negative ? -value : value;
}

// Lアラート(CAP準拠)の楕円形対象範囲を描画するためのポリゴン生成。
// 中心緯度経度・長半径/短半径(km)・方位角(度、北を0とし東回り)から、
// 地表面をおおむね平面とみなした近似で楕円の頂点列を作る
// (数百km程度の範囲なら十分な精度)
function ellipsePolygon([lon, lat], semiMajorKm, semiMinorKm, azimuthDeg, points = 64) {
  const azimuthRad = (azimuthDeg * Math.PI) / 180;
  const kmPerDegLat = 110.574;
  const kmPerDegLon = 111.320 * Math.cos((lat * Math.PI) / 180);
  const coords = [];
  for (let i = 0; i <= points; i++) {
    const theta = (i / points) * 2 * Math.PI;
    // 楕円のローカル座標(x=長軸方向, y=短軸方向)
    const localX = semiMajorKm * Math.cos(theta);
    const localY = semiMinorKm * Math.sin(theta);
    // 方位角だけ回転(北=0度基準、時計回り)させてから緯度経度に変換
    const dx = localX * Math.sin(azimuthRad) + localY * Math.cos(azimuthRad);
    const dy = localX * Math.cos(azimuthRad) - localY * Math.sin(azimuthRad);
    coords.push([lon + dx / kmPerDegLon, lat + dy / kmPerDegLat]);
  }
  return { type: 'Polygon', coordinates: [coords] };
}

function pointInRing(pt, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0], yi = ring[i][1];
    const xj = ring[j][0], yj = ring[j][1];
    const intersect = ((yi > pt[1]) !== (yj > pt[1])) &&
      (pt[0] < ((xj - xi) * (pt[1] - yi)) / (yj - yi) + xi);
    if (intersect) inside = !inside;
  }
  return inside;
}

function pointInPolygonGeometry(pt, geometry) {
  const polygons = geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates;
  for (const rings of polygons) {
    if (!pointInRing(pt, rings[0])) continue;
    let inHole = false;
    for (let h = 1; h < rings.length; h++) {
      if (pointInRing(pt, rings[h])) inHole = true;
    }
    if (!inHole) return true;
  }
  return false;
}

// Lアラートの楕円(市区町村単位ではない任意の範囲)が、参考としてどの
// 都道府県と重なっているかを大まかに調べる。楕円の中心と外周上の点を
// 都道府県ポリゴンに対して点内判定するだけの近似(市区町村の厳密な
// 特定はできないが、大まかな場所のイメージを伝えるには十分)
function findOverlappingPrefectureNames(ellipsePoly) {
  const names = new Set();
  for (const [lon, lat] of ellipsePoly.coordinates[0]) {
    for (const feature of prefectureFeaturesById.values()) {
      if (pointInPolygonGeometry([lon, lat], feature.geometry)) {
        names.add(feature.properties.name);
        break;
      }
    }
  }
  return [...names];
}

// ==================================================
// 地図まわり
// ==================================================
let map;
let epicenterFeaturesById = new Map();
let tsunamiFeaturesByCode = new Map();
let prefectureFeaturesById = new Map();
let prefectureIdToRegion = new Map(); // 都道府県ID -> {id, name, prefectureIds}(地方のグループ情報、/region-groups由来)
let prefectureFeaturesByName = new Map();
let municipalityFeaturesByCode = new Map();
let weatherFeaturesByCode = new Map();
let floodRiverFeaturesByCode10 = new Map(); // 河川コード(10桁)-> 流路のGeoJSON Feature(主要109水系分のみ)
// 低頻度データ(洪水河川の流路・火山座標)は表示後にバックグラウンドで取得する．
// 取得前に届いた洪水・火山の通報はここに控え，取得後に描画し直す(取消で削除)．
let floodDataLoaded = false;
let volcanoDataLoaded = false;
const deferredGeoReports = new Map();
let volcanoesByName = new Map(); // 火山名(azarashiのvolcano_nameと同じ表記) -> {lat, lon}

// 左上に情報パネルが常時かぶさっているため、その分だけ
// 地図を右側に寄せてfitBoundsする(パネルの真下に対象が
// 隠れて「表示されていないように見える」のを防ぐ)
// スマホ幅ではパネルが上部に幅いっぱいで表示されるため、
// 左ではなく上方向にパディングを寄せる(style.cssのメディア
// クエリと同じ700pxを境目にする)
const MOBILE_BREAKPOINT = 700;
function isMobileLayout() { return window.innerWidth <= MOBILE_BREAKPOINT; }

// パネルを除く右・下・左・上の矩形から，最も広い表示領域を選ぶ．
function cameraPaddingForPanel(viewport, panel, pad = 24) {
  const width = viewport.width, height = viewport.height;
  let free = { left: 0, top: 0, right: width, bottom: height };
  if (panel && panel.width > 0 && panel.height > 0
      && panel.right > viewport.left && panel.left < viewport.right
      && panel.bottom > viewport.top && panel.top < viewport.bottom) {
    const gap = 16;
    const left = Math.max(0, panel.left - viewport.left - gap);
    const right = Math.min(width, panel.right - viewport.left + gap);
    const top = Math.max(0, panel.top - viewport.top - gap);
    const bottom = Math.min(height, panel.bottom - viewport.top + gap);
    const candidates = [
      { left: right, top: 0, right: width, bottom: height },
      { left: 0, top: bottom, right: width, bottom: height },
      { left: 0, top: 0, right: left, bottom: height },
      { left: 0, top: 0, right: width, bottom: top },
    ].filter((r) => r.right > r.left && r.bottom > r.top);
    if (candidates.length) free = candidates.sort((a,b) =>
      (b.right-b.left)*(b.bottom-b.top) - (a.right-a.left)*(a.bottom-a.top))[0];
  }
  const margin = Math.min(pad + 20, (free.right-free.left)/4, (free.bottom-free.top)/4);
  return { left: free.left+margin, right: width-free.right+margin,
    top: free.top+margin, bottom: height-free.bottom+margin };
}

function getMapCameraPadding(pad) {
  const viewport = map.getContainer().getBoundingClientRect();
  const panel = document.querySelector('.panel')?.getBoundingClientRect();
  return cameraPaddingForPanel(viewport, panel, pad);
}
let lastCameraFit = null;
let panelCameraFrame = null;
function schedulePanelCameraRefit() {
  if (!lastCameraFit || panelCameraFrame != null) return;
  panelCameraFrame = requestAnimationFrame(() => {
    panelCameraFrame = null;
    if (!lastCameraFit) return;
    const fit = lastCameraFit;
    const container = map.getContainer();
    if (container.clientWidth !== fit.width || container.clientHeight !== fit.height
        || JSON.stringify(getMapCameraPadding(fit.pad)) !== JSON.stringify(fit.padding)) {
      flyToBounds(fit.bounds, fit.pad, fit.maxZoom, true, fit.includeDistantEpicenter);
    }
  });
}

// 国内の警報範囲は日本周辺に制限する．遠地地震の震源を含む画角は別扱いにする．
const JAPAN_VICINITY_BOUNDS = [100.0, 15.0, 170.0, 55.0];

function isDistantHypocenter(hypocenter) {
  if (!hypocenter || !Number.isFinite(hypocenter.lon) || !Number.isFinite(hypocenter.lat)) return false;
  const [west, south, east, north] = JAPAN_VICINITY_BOUNDS;
  return hypocenter.lon < west || hypocenter.lon > east
    || hypocenter.lat < south || hypocenter.lat > north;
}

function clampBoundsToJapanVicinity(bounds) {
  const [minX, minY, maxX, maxY] = bounds;
  const [jMinX, jMinY, jMaxX, jMaxY] = JAPAN_VICINITY_BOUNDS;
  const clamped = [Math.max(minX, jMinX), Math.max(minY, jMinY), Math.min(maxX, jMaxX), Math.min(maxY, jMaxY)];
  if (clamped[0] > clamped[2] || clamped[1] > clamped[3]) return null;
  return clamped;
}

// 市区町村(Lアラート)のように対象範囲が小さい場合、通常の上限(9)の
// ままだと国土地理院タイルの詳細が見える程度の粗いズームにしかならず、
// 塗りつぶし範囲が豆粒のようにしか見えない。対象範囲の対角線が十分
// 小さい(≒市区町村・楕円スケール)場合だけ、もう少し寄れるようにする。
// 震源座標のみのように面積ゼロの「点」は対象外(従来通り9のまま。
// 点を上限いっぱいまでズームするのは意味がない)
function maxZoomForBounds(bounds) {
  const [minX, minY, maxX, maxY] = bounds;
  const diagonal = Math.hypot(maxX - minX, maxY - minY);
  return diagonal > 0 && diagonal < 0.6 ? 11 : 9;
}

function flyToBounds(bounds, pad = 24, maxZoomOverride = null, instant = false, includeDistantEpicenter = false) {
  if (!isFinite(bounds[0])) return;
  const clamped = includeDistantEpicenter ? bounds : clampBoundsToJapanVicinity(bounds);
  if (!clamped) return;
  bounds = clamped;
  const padding = getMapCameraPadding(pad);
  lastCameraFit = { bounds: [...bounds], pad, maxZoom: maxZoomOverride, padding, includeDistantEpicenter,
    width: map.getContainer().clientWidth, height: map.getContainer().clientHeight };
  const corners = [[bounds[0], bounds[1]], [bounds[2], bounds[3]]];
  const options = {
    padding,
    maxZoom: maxZoomOverride ?? maxZoomForBounds(bounds),
    duration: instant || includeDistantEpicenter ? 0 : 800,
  };
  // 同梱のMapLibreは縦方向に世界全体が収まるズームを下限にする．
  // 遠地地震のフィット中だけその制約を外し，スマホでも横幅を優先する．
  const transform = includeDistantEpicenter ? map.transform : null;
  const latitudeRange = transform?.latRange;
  if (latitudeRange) transform.latRange = null;
  try {
    map.fitBounds(corners, options);
  } finally {
    if (latitudeRange) transform.latRange = latitudeRange;
  }
}

// 震源(✕)アイコンをCanvasで生成する。以前はDOMマーカー(maplibregl.Marker)で
// 描いていたが、ズーム中に地図キャンバスとは別レイヤーで合成されるため、特に
// 複数の震源があると「泳ぐ/ズレる」ように見えた。GLシンボルレイヤー
// (キャンバス内描画)にすることで、地図と完全に同じ描画になりズームでズレない。
function makeEpicenterCrossImage() {
  const s = 56;
  const c = document.createElement('canvas');
  c.width = c.height = s;
  const ctx = c.getContext('2d');
  ctx.lineCap = 'round';
  const a = 12, b = s - 12;
  ctx.strokeStyle = 'rgba(0,0,0,0.6)'; ctx.lineWidth = 12;
  ctx.beginPath(); ctx.moveTo(a, a); ctx.lineTo(b, b); ctx.moveTo(b, a); ctx.lineTo(a, b); ctx.stroke();
  ctx.strokeStyle = '#ff2800'; ctx.lineWidth = 7;
  ctx.beginPath(); ctx.moveTo(a, a); ctx.lineTo(b, b); ctx.moveTo(b, a); ctx.lineTo(a, b); ctx.stroke();
  return ctx.getImageData(0, 0, s, s);
}

// マーカー本体(wrapper)にはMapLibreが位置決め用のtransformを
// 適用するため、拡大縮小は中の.intensity-badgeに対して別途行う
// (wrapper自体のtransformを上書きすると位置がずれてしまうため)
function createIntensityBadgeElement(label, color, textColor) {
  const wrapper = document.createElement('div');
  wrapper.className = 'intensity-badge-wrapper';
  const badge = document.createElement('div');
  badge.className = 'intensity-badge';
  badge.style.background = color;
  badge.style.color = textColor || '#111';
  badge.textContent = label;
  wrapper.appendChild(badge);
  return wrapper;
}

// 震度バッジは画面上のサイズを固定する．
function intensityBadgeScaleForZoom() {
  return 1;
}
function applyIntensityBadgeScale(marker, scale) {
  const badge = marker.getElement().querySelector('.intensity-badge');
  if (badge) badge.style.transform = `scale(${scale})`;
}

// ==================================================
// パネル表示用のテキスト整形
// (azarashiの全項目をそのまま出すと文量が多すぎるため、
//  種別ごとに「重要そうな項目」だけへ絞り込む)
// ==================================================
function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// report_time等のazarashi由来の日時はタイムゾーン指定なしのISO文字列(UTC)で
// 届く(server.jsのreportEffectiveTimeMsと同じ理由・同じ前提)。指定が無いと
// JSは「実行環境のローカルタイムゾーン」として解釈してしまうため、明示的に
// Zを補ってから読む。これが無いと、日本(JST=UTC+9)での閲覧時に表示される
// 時刻が実際より9時間早く見える(実機で確認: 通報を受信した直後なのに
// 「発表時刻」がその日の朝や前日のように見え、"架空の古いデータ"に見える
// バグになっていた)。
// さらに、閲覧者のブラウザのタイムゾーン設定に依存させず常に日本標準時
// (Asia/Tokyo)で表示する(海外からのアクセスでもズレないように)。
function formatDateTime(iso) {
  if (!iso) return '';
  const withZ = /[zZ]|[+-]\d\d:\d\d$/.test(iso) ? iso : `${iso}Z`;
  const d = new Date(withZ);
  if (isNaN(d.getTime())) return iso;
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Tokyo', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const p = Object.fromEntries(fmt.formatToParts(d).filter((x) => x.type !== 'literal').map((x) => [x.type, x.value]));
  return `${p.month}/${p.day} ${p.hour}:${p.minute}`;
}

function summarizeList(list) {
  return list.join('、');
}

// スマホで都道府県名を省スペース化する．地方の全県が列挙されている場合だけ
// 「関東」等に置き換え，一部だけの場合は対象を広く見せないよう元の名前を残す．
function compactCompleteRegions(value) {
  const names = String(value || '').split('、');
  if (names.length < 2) return value;
  const ids = new Set(names.map((name) => prefectureFeaturesByName.get(name)?.properties?.id).filter(Boolean));
  if (!ids.size) return value;
  const groups = [...new Map([...ids].map((id) => {
    const group = prefectureIdToRegion.get(id);
    return group ? [group.id, group] : [null, null];
  }).filter(([id]) => id)).values()].filter((g) => g.prefectureIds.length > 1 && g.prefectureIds.every((id) => ids.has(id)));
  if (!groups.length) return value;
  const consumed = new Set();
  const result = [];
  for (const name of names) {
    const id = prefectureFeaturesByName.get(name)?.properties?.id;
    const group = groups.find((g) => g.prefectureIds.includes(id));
    if (group) {
      if (!consumed.has(group.id)) result.push(group.name);
      consumed.add(group.id);
    } else {
      result.push(name);
    }
  }
  return result.join('、');
}

function severityClass(report) {
  if (report.type === 'DecodeError') return 'sev-error';
  if (report.report_classification_no === 7) return 'sev-training';

  const cat = report.disaster_category_no;
  if (cat === 1) return 'sev-emergency'; // 緊急地震速報
  if (cat === 5) { // 津波
    if ([4, 5].includes(report.tsunami_warning_code_raw)) return 'sev-emergency';
    if (report.tsunami_warning_code_raw === 3) return 'sev-warning';
    return 'sev-caution';
  }
  if (cat === 2 || cat === 3) return 'sev-warning'; // 震源・震度
  return 'sev-info';
}

// カード左端の色帯用。複数の通報が1枚に統合されている場合(緊急地震速報+
// 震度+津波など)は、その中で最も緊急度が高いものの色を使う
const SEVERITY_RANK = {
  'sev-tokubetsu': 5, // 特別警報・火山の噴火(volcanoSeverityClass)。既存の最上位
  'sev-emergency': 4,
  'sev-keihou': 3, // 洪水の氾濫危険情報(floodSeverityClass)。sev-warningと同格
  'sev-warning': 3,
  'sev-flood-keihou': 3, // 洪水専用の色違い(floodSeverityClass)。sev-keihouと同格
  'sev-caution': 2,
  'sev-flood-caution': 2, // 洪水専用の色違い。sev-cautionと同格
  'sev-info': 1,
  'sev-training': 0,
  'sev-error': 0,
  'sev-cancel': -1,
  'sev-resolved': -1,
};

function extractSevClass(classAttr) {
  return (classAttr || '').split(' ').find((c) => c.startsWith('sev-')) || 'sev-info';
}

function cardSeverityClass(badges) {
  let best = 'sev-info';
  let bestRank = -Infinity;
  for (const b of badges) {
    const cls = extractSevClass(b.class);
    const rank = SEVERITY_RANK[cls] ?? 0;
    if (rank > bestRank) {
      bestRank = rank;
      best = cls;
    }
  }
  return best;
}

// 日本全体表示(idle)の軽量マーカー用。style.cssの.report-badge/.report-headline
// 各sev-*クラスの背景色と同じ値を使い、パネルの色と地図の点の色を揃える
const SEVERITY_CLASS_COLOR = {
  'sev-tokubetsu': '#8e24aa',
  'sev-emergency': '#b3261e',
  'sev-keihou': '#e63946',
  'sev-warning': '#d9822b',
  'sev-caution': '#d0b400',
  'sev-info': '#2f6fed',
  'sev-training': '#7a4fd1',
  'sev-error': '#555555',
};

function buildTitle(report) {
  if (report.tsunami_warning_code) return report.tsunami_warning_code.replace(/：発表$/, '');
  const base = report.information_type && report.information_type !== '発表'
    ? `${report.disaster_category}(${report.information_type})`
    : (report.disaster_category || report.type);
  // 国内の対象地域が無い(=海外や日本から遠く離れた場所の)地震は、
  // 国内向けの警報・注意報と紛らわしくないよう見出しで区別する
  if (isForeignOrDistantEarthquake(report)) return `${base}(海外)`;
  return base;
}

// 津波の長い定型文は，警報区分に応じた短い行動案内に置き換える．
// 文字列とコードの双方を確認し，未知の区分は警報と決めつけない．
function tsunamiGuidance(report) {
  if (report.disaster_category_no !== 5 || report.information_type_no === 2
      || ['解除', '取消'].includes(report.information_type)
      || [1, 2].includes(report.tsunami_warning_code_raw)) return null;

  const warning = String(report.tsunami_warning_code || '');
  if ([4, 5].includes(report.tsunami_warning_code_raw) || warning.includes('大津波警報')
      || report.tsunami_warning_code_raw === 3 || warning.includes('津波警報')) {
    return '沿岸部・川沿いにいる方は，直ちに高台や避難ビルへ避難してください．警報解除まで戻らないでください．';
  }
  if (warning.includes('津波注意報')) {
    return '海から上がり，海岸から離れてください．注意報解除まで海岸に近づかないでください．';
  }
  return '海岸や川沿いに近づかず，最新の津波情報を確認してください．';
}

function buildSummary(report) {
  const rows = [];
  const push = (k, v) => { if (v !== undefined && v !== null && v !== '') rows.push([k, v]); };

  push('発表時刻', formatDateTime(report.report_time));

  const assumptive = EewDisplay.isAssumptive(report);
  if (report.seismic_epicenter) push(assumptive ? '仮定震央' : '震央', report.seismic_epicenter);
  if (assumptive) {
    // M1.0・深さ10kmは固定の仮定値であり，地震規模・深さの推定結果ではない．
    push('震源情報', '仮定震源要素（規模・深さは未推定）');
  } else {
    if (report.magnitude) push('マグニチュード', `M${report.magnitude}`);
    else if (report.disaster_category_no === 3) push('マグニチュード', '震度電文に記載なし');
    if (report.depth_of_hypocenter) push('深さ', report.depth_of_hypocenter);
  }

  const predictedIntensity = EewDisplay.predictedIntensity(report);
  if (predictedIntensity) push('震度', `震度${predictedIntensity}`);
  if (Array.isArray(report.seismic_intensities) && report.seismic_intensities.length) {
    const pref = Array.isArray(report.prefectures) ? report.prefectures[0] : '';
    push('最大震度', pref ? `震度${report.seismic_intensities[0]}(${pref})` : report.seismic_intensities[0]);
  }
  if (Array.isArray(report.eew_forecast_regions) && report.eew_forecast_regions.length) {
    push('対象地域', summarizeList(report.eew_forecast_regions));
  }
  if (Array.isArray(report.prefectures) && report.prefectures.length) {
    push('対象', summarizeList(report.prefectures));
  }

  if (Array.isArray(report.tsunami_forecast_regions) && report.tsunami_forecast_regions.length) {
    push('対象沿岸', summarizeList(report.tsunami_forecast_regions));
  }
  if (Array.isArray(report.tsunami_heights) && report.tsunami_heights.length) {
    push('津波の高さ', summarizeList([...new Set(report.tsunami_heights)]));
  }

  const tsunamiNotice = tsunamiGuidance(report);
  if (tsunamiNotice) push('お知らせ', tsunamiNotice);
  // 津波以外は従来どおり受信した注意喚起文を表示する．
  if (report.disaster_category_no !== 5 && Array.isArray(report.notifications_on_disaster_prevention) && report.notifications_on_disaster_prevention.length) {
    const messages = report.notifications_on_disaster_prevention.filter((m) => m && m !== 'なし');
    if (messages.length) push('お知らせ', messages.join(' '));
  }

  return rows;
}

// ==================================================
// Jアラート(DCX)専用の表示処理
// JMAのDCRレポートとはフィールド構成が全く異なるため別関数にする
// ==================================================
const JALERT_HAZARD_JA = {
  'Missile attack': 'ミサイル発射',
  'Air strike': '航空攻撃',
  'Guerrilla attack': 'ゲリラ・特殊部隊による攻撃',
  'Special forces attack': 'ゲリラ・特殊部隊による攻撃',
  'Terrorism': 'テロ',
  'Chemical attack': '化学攻撃',
  'Attack with nuclear weapons': '核攻撃',
  'Earthquake': '地震',
  'Tsunami': '津波',
  'Volcano eruption': '火山噴火',
  'Safety warning': '安全に関する警告(訓練/試験を含む)',
};

const JALERT_SEVERITY_COLOR = {
  'Extreme': '#b3261e',
  'Severe': '#d9822b',
  'Moderate': '#d0b400',
  'Unknown': '#7a4fd1',
};

function jalertSeverityKey(report) {
  const s = report.a5_severity || '';
  if (s.startsWith('Extreme')) return 'Extreme';
  if (s.startsWith('Severe')) return 'Severe';
  if (s.startsWith('Moderate')) return 'Moderate';
  return 'Unknown';
}

// CAP標準の深刻度(a5_severity)は英語の説明文でしか届かないため、
// パネル表示用に日本語訳を用意する
const JALERT_SEVERITY_JA = {
  Extreme: '最高度',
  Severe: '警戒',
  Moderate: '注意',
  Unknown: '不明',
};

function jalertSeverityJa(report) {
  return JALERT_SEVERITY_JA[jalertSeverityKey(report)];
}

// CAP標準の継続時間(a8_hazard_duration)も英語の説明文でしか届かない
// (azarashiのqzss_dcx_camf_a8_hazard_duration定義で取りうる値は4種類のみ)
const HAZARD_DURATION_JA = {
  'Unknown': '不明',
  'Duration < 6H': '6時間未満',
  '6H <= Duration < 12H': '6〜12時間',
  '12H <= Duration < 24H': '12〜24時間',
};

function hazardDurationJa(text) {
  return HAZARD_DURATION_JA[text] || text;
}

function jalertSeverityClass(report) {
  const key = jalertSeverityKey(report);
  if (key === 'Extreme') return 'sev-emergency';
  if (key === 'Severe') return 'sev-warning';
  if (key === 'Moderate') return 'sev-caution';
  return 'sev-training'; // 訓練/試験メッセージが多いため
}

// Jアラートには震央コードのような通し番号が無いため、解除(All Clear)が
// どのアラートに対応するかは「災害種別+対象地域」の組み合わせで判定する
// (LアラートのlalertMatchKeyと同じ考え方)
function jalertMatchKey(report) {
  const hazard = report.a4_hazard_type || '';
  const areas = [...(report.ex9_target_area_list_ja || [])].sort().join(',');
  return `${hazard}|${areas}`;
}

function buildEventFromJAlert(report) {
  const hazardJa = JALERT_HAZARD_JA[report.a4_hazard_type] || report.a4_hazard_type || 'Jアラート';
  const areas = report.ex9_target_area_list_ja || [];
  const rows = [
    ['深刻度', jalertSeverityJa(report)],
    ['対象', summarizeList(areas)],
  ].filter(([, v]) => v);

  const geo = { hypocenter: null, tsunami: [], prefectures: [] };
  const boundsList = [];
  // Jアラート(全国瞬時警報システム)はミサイル発射・大規模テロ等、
  // 元々そのカテゴリ自体が常に緊急性の高い内容しか流れてこない。CAPの
  // a5_severityは「Moderate」等、必ずしも実態の深刻さを反映しない値が
  // 入ることがある(黄色に見えて誤解を招く)ため、Jアラートは常に最高度
  // (濃い赤)の色で表示する(市区町村ごとに深刻度が様々なLアラートとは
  // 扱いを分ける)
  const color = TrainingReportFilter.isOfficialTraining(report) ? '#7a4fd1' : JALERT_SEVERITY_COLOR.Extreme;
  // ミサイル発射等、対象地域が「全国」として一括で発表されることがある。
  // prefectures.geojsonには都道府県ごとの地物しか無く「全国」という
  // 地物は存在しないため、そのままではどこにも塗られず「対象地域なのに
  // 地図上には何も描画されない」ように見えてしまう。実質的に全都道府県が
  // 対象という意味なので、47都道府県すべてに展開する
  const targetNames = areas.includes('全国')
    ? [...prefectureFeaturesByName.keys()]
    : areas;
  for (const name of targetNames) {
    const feature = prefectureFeaturesByName.get(name);
    if (!feature) continue;
    // Jアラートは震度のような段階がないため、バッジ(label)は付けず塗りつぶしのみ
    geo.prefectures.push({ id: feature.properties.id, color, label: null, textColor: '#fff' });
    boundsList.push(mainLandBounds(feature.geometry));
  }

  return {
    isTestData: !!report.is_test_data,
    jalertKey: jalertMatchKey(report),
    quakeFocusAt: Date.now() - Math.max(0, Number(report.replay_age_ms) || 0),
    satelliteId: report.satellite_id,
    satellitePrn: report.satellite_prn,
    badgeText: 'Jアラート',
    // 上のcolorと同じ理由でバッジも常にsev-emergency(濃い赤)固定
    badgeClass: `report-badge ${TrainingReportFilter.isOfficialTraining(report) ? 'sev-training' : 'sev-emergency'}`,
    // 災害種別名(例: ミサイル発射)は、丸角の見出しとして一番目立つ
    // 位置に表示する(気象警報カードと同じ見た目に統一)
    headline: TrainingReportFilter.isOfficialTraining(report) ? `${hazardJa}(訓練)` : hazardJa,
    title: '',
    meta: `受信 ${nowTimeString()}`,
    // a11(指示ライブラリ)はLアラートだけでなくJアラートにも同じ
    // フィールドがあり、ミサイル関連の具体的な避難指示文
    // (例:「建物の中、又は地下に避難して下さい」)が入っている。
    // 以前はLアラート側でしか読んでおらず、Jアラートでは黙って
    // 捨てていた
    message: report.a11_japanese_library_ja || '',
    rows,
    geo,
    bounds: boundsList.length ? unionBounds(boundsList) : null,
    // 都道府県単位の塗りつぶしは、小さい県だと対象範囲(bbox対角線)が
    // 短く判定され、Lアラートの市区町村向けの上限(11)が誤って適用されて
    // 寄りすぎてしまうことがあるため、県の形が分かる程度の上限に固定する
    boundsMaxZoom: 7.5,
  };
}

// Lアラート(地方公共団体からの災害情報)は180種類近いCAP標準の災害種別を
// 取りうるが、日本の市区町村が実際に発信するものはこの範囲にほぼ収まる。
// 未知の種別は英語のまま表示する(Jアラートと同じフォールバック方針)
const LALERT_HAZARD_JA = {
  'Earthquake': '地震',
  'Tsunami': '津波',
  'Tidal wave': '高波',
  'Flood': '洪水',
  'Coastal flooding': '高潮',
  'Rainfall': '大雨',
  'Debris flow': '土石流',
  'Landslide': '地すべり',
  'Crack in the ground / sinkhole': '地割れ・陥没',
  'Avalanche risk': '雪崩',
  'Snowdrifts': '吹きだまり',
  'Snow storm / blizzard': '暴風雪',
  'Snowfall': '大雪',
  'Volcano eruption': '火山噴火',
  'Ash fall': '降灰',
  'Lava flow': '溶岩流',
  'Pyroclastic flow': '火砕流',
  'Volcanic mud flow': '融雪型火山泥流',
  'Tornado': '竜巻',
  'Tropical cyclone (typhoon)': '台風',
  'Storm or thunderstorm': '暴風・雷',
  'Wind / wave / storm surge': '強風・高波・高潮',
  'Lightning': '雷',
  'Hail': 'ひょう',
  'Structure fire / Industrial fire': '火災',
  'Forest fire': '林野火災',
  'Building collapse': '建物倒壊',
  'Dam failure or bursting of a dam': 'ダム決壊',
  'Dike failure or bursting of a dike': '堤防決壊',
  'Life Threatening situation': '生命に関わる状況',
  'Safety warning': '安全に関する警告',
};

// LアラートにはJMAのDCRのような通し番号(震央コード等)が無いため、解除
// (All Clear)がどのアラートに対応するかは「災害種別+対象地域」の組み
// 合わせで判定する(同じ市区町村/同じ楕円中心に同じ種別の警報が2件同時に
// 出ることは想定しない前提の簡易な突き合わせ)
function lalertMatchKey(report) {
  const hazard = report.a4_hazard_type || '';
  if (report.ex1_target_area_code_raw != null) return `${hazard}|ex1:${report.ex1_target_area_code_raw}`;
  if (Number.isFinite(report.a12_ellipse_centre_latitude) && Number.isFinite(report.a13_ellipse_centre_longitude)) {
    return `${hazard}|ellipse:${report.a12_ellipse_centre_latitude.toFixed(2)},${report.a13_ellipse_centre_longitude.toFixed(2)}`;
  }
  return `${hazard}|unknown`;
}

function buildEventFromLAlert(report) {
  const hazardJa = LALERT_HAZARD_JA[report.a4_hazard_type] || report.a4_hazard_type || 'Lアラート';
  const color = JALERT_SEVERITY_COLOR[jalertSeverityKey(report)];
  const geo = { hypocenter: null, tsunami: [], prefectures: [] };
  const boundsList = [];
  const rows = [['深刻度', jalertSeverityJa(report)]];
  let pendingMunicipalityCode = null;

  // 対象範囲は「中心緯度経度+半径」の楕円(市区町村より精密な範囲)、または
  // 「対象地域名(市区町村)」のどちらか一方だけが入っている
  if (typeof report.a12_ellipse_centre_latitude === 'number' && typeof report.a13_ellipse_centre_longitude === 'number') {
    const center = [report.a13_ellipse_centre_longitude, report.a12_ellipse_centre_latitude];
    const major = report.a14_ellipse_semi_major_axis || 1;
    const minor = report.a15_ellipse_semi_minor_axis || major;
    const polygon = ellipsePolygon(center, major, minor, report.a16_ellipse_azimuth || 0);
    geo.ellipse = { polygon, color };
    boundsList.push(geometryBounds(polygon));
    rows.push(['対象範囲', `半径約${Math.round(major)}km圏内`]);
    // 楕円は市区町村単位に整列しない任意の範囲を表すための仕様なので、
    // 正確な行政区域ではなく「大まかな場所」の参考情報として都道府県名を添える
    const overlapping = findOverlappingPrefectureNames(polygon);
    if (overlapping.length) rows.push(['参考(重なる都道府県)', overlapping.join('・')]);
  } else if (report.ex1_target_area_ja) {
    rows.push(['対象地域', report.ex1_target_area_ja]);
    // ex1の市区町村コードは全国地方公共団体コード(JIS X0402、先頭0埋め
    // 5桁)そのものなので、国土数値情報(N03)の市区町村ポリゴンと直接
    // 対応付けられる。都道府県全体を塗ると「対象外の市区町村まで
    // 対象に見える」誤解を招くため、実際の市区町村単位でのみ塗る
    // (対応するポリゴンが無ければ地図には何も描かず、テキストのみ)
    if (typeof report.ex1_target_area_code_raw === 'number') {
      const code = String(report.ex1_target_area_code_raw).padStart(5, '0');
      const feature = municipalityFeaturesByCode.get(code);
      if (feature) {
        geo.municipality = { code, color };
        boundsList.push(geometryBounds(feature.geometry));
      } else {
        // 市区町村レイヤーは実際に必要になるまで読み込まない(オンデマンド)。
        // まだ読み込んでいなければここで読み込みを開始する
        // (loadMunicipalityLayerは多重呼び出し安全)。コードだけ覚えておき、
        // 読み込み完了後にloadMunicipalityLayer側で改めて塗りを反映する
        pendingMunicipalityCode = code;
        loadMunicipalityLayer();
      }
    }
  }

  if (report.a8_hazard_duration) rows.push(['継続時間', hazardDurationJa(report.a8_hazard_duration)]);

  return {
    isTestData: !!report.is_test_data,
    lalertKey: lalertMatchKey(report),
    satelliteId: report.satellite_id,
    satellitePrn: report.satellite_prn,
    // badgeTextは災害種別名(例: 大雨)にする。「Lアラート」等の固定文言
    // (headline)にすると、同じ市区町村に複数種別のLアラートが出て
    // mergedCardForRecordsで統合された時、区別のつかない同じ文字列の
    // バッジが種別数だけ並んでしまう(千葉県印西市の実例で指摘を受けた)。
    // 単体表示時はshowBadges:falseにより見出し(Lアラート)の下に
    // titleとして同じ種別名がどのみち表示されるため、この変更で単体
    // カードの見た目は変わらない
    badgeText: hazardJa,
    badgeClass: 'report-badge ' + jalertSeverityClass(report),
    // 丸角の見出しは「情報の種類」(Lアラート/自治体情報)を固定で表示し、
    // 災害種別名(例: 大雨)はその下に太字白文字で表示する(火山と同じ
    // 考え方: 見出しと同じ内容をバッジでも繰り返さないようshowBadgesは
    // falseにする)。以前は逆(見出しが災害種別名)だったが、見出しと
    // バッジの両方に同じ災害種別名が出て冗長という指摘を受けて入れ替えた
    showBadges: false,
    headline: report.type === 'QzssDcxMTInfo' ? '自治体情報' : 'Lアラート',
    title: TrainingReportFilter.isOfficialTraining(report) ? `${hazardJa}(訓練)` : hazardJa,
    meta: `受信 ${nowTimeString()}`,
    // 「指示」(例: 河口から離れてください)は避難行動に直結しうる自由文
    // なので、dt/ddの1行に埋もれさせず独立したメッセージブロックで見せる
    message: report.a11_japanese_library_ja || '',
    rows: rows.filter(([, v]) => v),
    geo,
    bounds: boundsList.length ? unionBounds(boundsList) : null,
    pendingMunicipalityCode,
    lalertColor: color,
  };
}

// ==================================================
// 気象警報・注意報(disaster_category_no=10)・台風(12)・
// その他(南海トラフ4/火山8/降灰9/洪水11)の表示処理
// (JMAのDCRだが地震・津波とはフィールド構成が異なるため別関数にする)
//
// activeEvents(震央コード/発生時刻で1つの地震にまとめる仕組み)には
// 乗せず、専用のMapで管理する。理由: 気象警報は1通の通報に複数の
// 地域コードが同時に含まれ、しかも地域ごとに個別に解除されうるため、
// 「1通報=1イベント」を前提にした activeEvents の統合ロジックとは
// 相性が悪い。表示(地図のレイヤー・自動ズーム・パネル)は
// syncActiveEventLayers/updateCameraForActiveEvents/renderEventsPanel 側でactiveEventsと
// まとめて扱う。
// ==================================================
let weatherSites = new Map(); // key: 地域コード -> {code, name, subCategories:[...], bounds, ...}
let otherReports = new Map(); // category key, or ash:<test/live>:<volcano> for combined ash forecasts

const OTHER_CATEGORY_BADGE_CLASS = {
  4: 'sev-warning',  // 南海トラフ地震
  6: 'sev-warning',  // 北西太平洋津波(津波情報)
  8: 'sev-warning',  // 火山
  9: 'sev-caution',  // 降灰
  11: 'sev-caution', // 洪水
};

function otherBadgeClassForReport(report) {
  if (report.report_classification_no === 7) return 'sev-training';
  return OTHER_CATEGORY_BADGE_CLASS[report.disaster_category_no] || 'sev-info';
}

// 降灰(9)の降灰種別(ash_fall_warning_codes_raw)ごとの重大度と塗り色。
// azarashi定義: 1=少量の降灰 / 2=やや多量の降灰 / 3=多量の降灰 /
// 4=小さな噴石の落下 / 7=その他。気象警報の色(WEATHER_SEVERITY_COLORS)と
// 同系統にして地図全体の配色に統一感を持たせる。4(小さな噴石の落下)は
// 少量の降灰より危険度が高いため多量と同格の最上位に置く
const ASH_FALL_SEVERITY = { 1: 1, 2: 2, 3: 3, 4: 3, 7: 1 };
const ASH_FALL_COLORS = { 1: '#d0b400', 2: '#e63946', 3: '#8e24aa' };

// 気象(Dc=10)で配信されうる災害副種別は次の11種類のみ
// (IS-QZSS-DCR仕様 Table35 / azarashi の
//  qzss_dcr_jma_weather_related_disaster_sub_category に一致)。
// JMAの緊迫度に合わせて3段階に分類する
const WEATHER_SUB_CATEGORY_SEVERITY = {
  '暴風雪特別警報': 3,
  '大雨特別警報': 3,
  '暴風特別警報': 3,
  '大雪特別警報': 3,
  '波浪特別警報': 3,
  '高潮特別警報': 3,
  '全ての気象特別警報': 3,
  '土砂災害警戒情報': 2,
  '記録的短時間大雨情報': 2,
  'その他の警報等情報要素': 2,
  '竜巻注意情報': 1,
};

function weatherSeverityRank(name) {
  if (!name) return 0;
  if (name in WEATHER_SUB_CATEGORY_SEVERITY) return WEATHER_SUB_CATEGORY_SEVERITY[name];
  if (name.includes('特別警報')) return 3;
  if (name.includes('注意')) return 1;
  return 2;
}

function worstSubCategory(subCategories) {
  return [...subCategories].sort((a, b) => weatherSeverityRank(b) - weatherSeverityRank(a))[0];
}

function weatherSeverityBadgeClass(name) {
  const rank = weatherSeverityRank(name);
  if (rank === 3) return 'report-badge sev-tokubetsu';
  if (rank === 1) return 'report-badge sev-caution';
  return 'report-badge sev-keihou';
}

const WEATHER_WARNING_COLOR = '#e63946'; // 警報(既定・レベル2相当)
const WEATHER_SEVERITY_COLORS = { 3: '#8e24aa', 2: '#e63946', 1: '#d0b400' };

function weatherSeverityColor(subCategoryName) {
  return WEATHER_SEVERITY_COLORS[weatherSeverityRank(subCategoryName)] || WEATHER_WARNING_COLOR;
}

function regionDisplayName(code, rawName) {
  const prefId = Math.floor(code / 10000);
  const pref = prefectureFeaturesById.get(prefId);
  if (!pref) return rawName;
  const prefName = pref.properties.name;
  if (!rawName || rawName === prefName || rawName.startsWith(prefName)) return rawName || prefName;
  return `${prefName} ${rawName}`;
}

// JMAのdescriptionは、機械可読な項目を全部そのまま並べた生の多行テキスト
// (例: 「防災気象情報(火山)(発表)(通常)\n火山に関連する情報をお知らせ
// します。\n\n発表時刻: 7月17日15時30分\n\n火山名: 口永良部島\n...」)。
// 冒頭の定型文(常に同じ文言で情報量が無い)と、既に別の行で表示している
// 発表時刻を取り除き、残った実質的な内容だけを見せる。改行はそのまま
// 残し(.report-messageのwhite-space:pre-lineで改行を保持して表示する)、
// 1行に詰め込んで読みにくくならないようにする
function cleanDescriptionMessage(description) {
  if (!description) return '';
  const lines = description.split('\n').map((l) => l.trim());
  const cleaned = lines.filter((line) => {
    if (!line) return false;
    if (line.startsWith('防災気象情報')) return false;
    if (line.endsWith('をお知らせします。')) return false;
    if (line.startsWith('発表時刻')) return false;
    return true;
  });
  return cleaned.join('\n');
}

// 火山(8)の警報本文からおおよその警戒範囲(半径km)を読み取る。
// 「火口から約3kmの範囲では警戒が必要です」のような定型文が入っている
// ことが多いが、無い場合は暫定的に2kmとする
function volcanoWarningRadiusKm(description) {
  const match = description && description.match(/約([0-9.]+)\s*km/);
  return match ? parseFloat(match[1]) : 2;
}

// 火山(8)の安全策TTL。噴火そのものは短時間で状況が動くことが多い一方、
// 取消(information_type_no===2)が来ない運用もありうるため、気象警報等
// (24時間)より短い12時間を保険として使う
const TTL_VOLCANO_MS = ReportTtl.TTL.VOLCANO;

// azarashiのqzss_dcr_jma_volcanic_warning_code。噴火警戒レベル(11〜15)・
// 危険度表現(21〜25)・海底火山向け(35〜36)には「警戒が続いている」状態
// そのものを表すコードが多く、取消(解除)信号が来ないまま何日も続く。
// これを地図に出し続けると、24時間の安全策TTLの度に消えては復活しを
// 繰り返し紛らわしいうえ、常時テロップのように出続けて注意報レベルの
// 情報まで大袈裟に見える。「本当にやばそうな時だけ」に絞るため、各
// 系統の最も深刻な段階(高齢者等避難・避難・厳重警戒・噴火)だけを対象にする
const VOLCANO_DANGEROUS_CODES = new Set([
  14, // 警戒レベル4: 高齢者等避難
  15, // 警戒レベル5: 避難
  24, // 山麓厳重警戒
  25, // 居住地域厳重警戒
  36, // 海底火山: 周辺海域警戒
  52, // 噴火
  62, // 噴火したもよう
]);

// 避難系(高齢者等避難・避難)は赤(sev-emergency)、噴火そのものは紫
// (sev-tokubetsu)、それ以外(厳重警戒等)は火山の既定色(sev-warning、
// オレンジ)。地図の円とパネルの帯・見出しが同じ色になるよう、
// 両方をこのクラス名から導出する(色の食い違いは洪水で一度踏んだ失敗)
function volcanoSeverityClass(code) {
  if (code === 52 || code === 62) return 'sev-tokubetsu'; // 噴火・噴火したもよう
  if (code === 14 || code === 15) return 'sev-emergency'; // 高齢者等避難・避難
  return 'sev-warning';
}
const VOLCANO_SEVERITY_COLOR = {
  'sev-tokubetsu': '#8e24aa',
  'sev-emergency': '#b3261e',
  'sev-warning': '#d9822b',
};

// 火山(8)は、座標が分かる火山(volcanoesByName、Wikidata由来の223件)なら
// 火口を中心とした円を実イベント(activeEvents)として描き、洪水の主要河川と
// 同じく巡回ズームの対象にする。座標が無い(名前が一致しない)火山は、
// 南海トラフ等と同じテキストのみのotherReportsカードにフォールバックする
function handleVolcanoReport(report) {
  const name = report.volcano_name;
  const fallbackKey = `volcano:${name || "unknown"}`;
  const isCancel = report.information_type_no === 2;

  if (isCancel) {
    for (const [id, record] of activeEvents) {
      if (record.volcanoKey === name) removeActiveEvent(id);
    }
    removeVolcanoFallback(fallbackKey);
    syncActiveEventLayers();
    return;
  }

  // 警戒レベルの「留意」程度など、深刻とは言えない段階はそもそも
  // 表示自体をしない(取消が来ない運用のため、TTLが切れるまでずっと
  // 居座って紛らわしくなるのを避ける)
  if (!VOLCANO_DANGEROUS_CODES.has(report.volcanic_warning_code_raw)) return;

  const rows = [];
  if (report.volcanic_warning_code) rows.push(['警報', report.volcanic_warning_code]);
  const cleanedMessage = cleanDescriptionMessage(report.description);
  if (report.report_time) rows.push(['発表時刻', formatDateTime(report.report_time)]);

  const severityClass = volcanoSeverityClass(report.volcanic_warning_code_raw);
  const coord = name ? volcanoesByName.get(name) : null;
  if (coord) {
    // 座標の遅延読込前に作った文字だけのカードを円のイベントに置き換える．
    // 残すと同じ火山がotherReportsとactiveEventsの両方に描画される．
    removeVolcanoFallback(fallbackKey);
    // 地図の円とパネルの帯・見出しが違う色に見えないよう、両方とも
    // severityClassから導く(洪水で一度踏んだ失敗と同じにしない)
    const color = VOLCANO_SEVERITY_COLOR[severityClass];
    const radiusKm = volcanoWarningRadiusKm(report.description);
    const polygon = ellipsePolygon([coord.lon, coord.lat], radiusKm, radiusKm, 0);
    const event = applyTrainingLabel({
      isTestData: !!report.is_test_data,
      satelliteId: report.satellite_id,
      satellitePrn: report.satellite_prn,
      volcanoKey: name,
      badgeText: '火山',
      badgeClass: 'report-badge ' + severityClass,
      showBadges: false,
      // 丸角の見出しは種別名(火山)固定にし、山の名前はその下に
      // 太字白文字で出す(report-titleの既存スタイル、weatherSiteCardの
      // 地域名と同じ位置づけ)
      id: `other:${fallbackKey}`,
      headline: '火山',
      title: name || '',
      meta: `受信 ${nowTimeString()}`,
      message: cleanedMessage,
      rows,
      geo: { hypocenter: null, tsunami: [], prefectures: [], ellipse: { polygon, color } },
      bounds: geometryBounds(polygon),
      boundsMaxZoom: 10,
    }, report);
    if (isRelevantToTargetRegion(event)) {
      const match = findMatchingGroup(report, event);
      if (match) mergeIntoActiveEvent(match, event, report, TTL_VOLCANO_MS);
      else addActiveEvent(event, TTL_VOLCANO_MS);
    }
  } else {
    const existing = otherReports.get(fallbackKey);
    if (existing && existing.timer) clearTimeout(existing.timer);
    const event = applyTrainingLabel({
      isTestData: !!report.is_test_data,
      satelliteId: report.satellite_id,
      satellitePrn: report.satellite_prn,
      badgeText: '火山',
      badgeClass: 'report-badge ' + severityClass,
      showBadges: false,
      id: `other:${fallbackKey}`,
      headline: '火山',
      title: name || '',
      meta: `受信 ${nowTimeString()}`,
      message: cleanedMessage,
      rows,
      geo: { hypocenter: null, tsunami: [], prefectures: [] },
      bounds: null,
      updatedAt: Date.now(),
    }, report);
    event.timer = setTimeout(() => {
      otherReports.delete(fallbackKey);
      renderEventsPanel();
    }, TTL_VOLCANO_MS);
    otherReports.set(fallbackKey, event);
  }
  syncActiveEventLayers();
}

function removeVolcanoFallback(key) {
  const existing = otherReports.get(key);
  if (existing?.timer) clearTimeout(existing.timer);
  otherReports.delete(key);
}

// 降灰(9)の対象地域の中で最も重い降灰種別の塗り色を返す
function ashFallWorstColor(report) {
  let rank = 1;
  for (const raw of report.ash_fall_warning_codes_raw || []) {
    rank = Math.max(rank, ASH_FALL_SEVERITY[raw] ?? 1);
  }
  return ASH_FALL_COLORS[rank] || ASH_FALL_COLORS[1];
}

// 降灰予報は1回の発表が複数電文に分かれる．火山ごとに最新の発表だけを
// 保持し，市区町村と予想時間を重複なく結合してからカードと楕円を作る．
function ashDisplayKey(report) {
  const scope = report.is_test_data ? 'test' : report.report_classification_no === 7 ? 'training' : 'live';
  return `ash:${scope}:${report.volcano_name_raw ?? report.volcano_name ?? 'unknown'}`;
}

function ashFragmentKey(report) {
  return JSON.stringify((report.local_governments_raw || []).map((code, i) => [
    code, (report.expected_ash_fall_times || [])[i] ?? null,
  ]).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))));
}

function combineAshFragments(fragments) {
  const reports = [...fragments.values()];
  const combined = { ...reports[reports.length - 1] };
  const areas = new Map();
  for (const report of reports) {
    (report.local_governments_raw || []).forEach((code, i) => {
      const hours = (report.expected_ash_fall_times || [])[i] ?? null;
      const key = JSON.stringify([code, hours]);
      const warningRaw = (report.ash_fall_warning_codes_raw || [])[i];
      const previous = areas.get(key);
      if (previous && (ASH_FALL_SEVERITY[previous.warningRaw] ?? 0) > (ASH_FALL_SEVERITY[warningRaw] ?? 0)) return;
      areas.set(key, {
        code, hours, warningRaw,
        name: (report.local_governments || [])[i],
        warning: (report.ash_fall_warning_codes || [])[i],
      });
    });
  }
  const values = [...areas.values()];
  combined.local_governments_raw = values.map((area) => area.code);
  combined.local_governments = values.map((area) => area.name || String(area.code));
  combined.expected_ash_fall_times = values.map((area) => area.hours);
  combined.ash_fall_warning_codes_raw = values.map((area) => area.warningRaw);
  combined.ash_fall_warning_codes = values.map((area) => area.warning);
  return combined;
}

// 降灰(9)を地図に「楕円」で表示するためのジオメトリを計算する(Web版のみ)。
// 降灰通報には楕円の緯度経度・半径そのものは含まれないため、火山の位置と
// 対象市区町村の位置をすべて囲む楕円を自前で求める。対象市区町村の位置は
// 国土数値情報の市区町村ポリゴン(municipalityFeaturesByCode、オンデマンド
// 読み込み)から取るため、まだ読み込まれていなければ pending を立てて
// loadMunicipalityLayer 完了後に再計算する(reconcile)。
function computeAshFallEllipse(report) {
  const centers = [];
  const vc = report.volcano_name ? volcanoesByName.get(report.volcano_name) : null;
  if (vc) centers.push([vc.lon, vc.lat]);

  const codes = [];
  for (const raw of report.local_governments_raw || []) {
    const code = String(raw).padStart(7, '0').slice(0, 5);
    if (!codes.includes(code)) codes.push(code);
  }
  let missing = false;
  for (const code of codes) {
    const f = municipalityFeaturesByCode.get(code);
    if (f) {
      const c = geometryCentroid(f.geometry);
      if (c) centers.push(c);
    } else {
      missing = true;
    }
  }
  if (!centers.length) return { ellipse: null, bounds: null, pending: true };

  let minLon = Infinity, minLat = Infinity, maxLon = -Infinity, maxLat = -Infinity;
  for (const [lo, la] of centers) {
    minLon = Math.min(minLon, lo); maxLon = Math.max(maxLon, lo);
    minLat = Math.min(minLat, la); maxLat = Math.max(maxLat, la);
  }
  const cLon = (minLon + maxLon) / 2;
  const cLat = (minLat + maxLat) / 2;
  const kmPerDegLat = 110.574;
  const kmPerDegLon = 111.320 * Math.cos((cLat * Math.PI) / 180);
  // 中心から各地点までの広がり(km)に余白を足して半径にする。1地点しか
  // 無い場合でも豆粒にならないよう最低半径を設ける
  const PAD = 1.4, FLOOR_KM = 12;
  let halfW = Math.max(((maxLon - minLon) / 2) * kmPerDegLon * PAD, FLOOR_KM);
  let halfH = Math.max(((maxLat - minLat) / 2) * kmPerDegLat * PAD, FLOOR_KM);
  // 長軸を広がりの大きい向きに合わせる(縦長なら南北=方位0、横長なら東西=方位90)
  const semiMajor = Math.max(halfW, halfH);
  const semiMinor = Math.min(halfW, halfH);
  const azimuth = halfH >= halfW ? 0 : 90;
  const polygon = ellipsePolygon([cLon, cLat], semiMajor, semiMinor, azimuth);
  return { ellipse: { polygon, color: ashFallWorstColor(report) }, bounds: geometryBounds(polygon), pending: missing };
}

// 北西太平洋津波情報(6)は地図に一切描画しない(buildEventFromOtherCategory
// 参照、ポリゴン・座標を一切持たない)。沿岸域・高さ・到達予想時刻の
// いずれかが分かっていれば、地図に描けなくてもテキストとして意味のある
// 情報になるが、今回のように全て「不明(Unknown)」だと「津波情報が
// 出ています」以外に何も伝えられず、ユーザーが取れる行動に結びつかない。
// この判定はrenderReport(パネル表示の要否)とserver.jsのshouldNotify
// (プッシュ通知の要否)の両方で使う
function tsunamiInfoHasLocation(report) {
  const known = (arr) => (arr || []).some((v) => v && v !== 'Unknown' && v !== '不明');
  return known(report.coastal_regions || report.coastal_regions_en)
    || known(report.tsunami_heights || report.tsunami_heights_en)
    || (report.expected_tsunami_arrival_times || []).some(Boolean);
}

// 分割電文を結合した降灰予報でも，パネルには要点だけを表示する．
function ashSummaryRows(report) {
  const rows = [];
  const shortNames = { 1: '少量', 2: 'やや多量', 3: '多量', 4: '小さな噴石', 7: 'その他' };
  const warnings = new Map();
  const raw = report.ash_fall_warning_codes_raw || [];
  const labels = report.ash_fall_warning_codes || [];
  for (let i = 0; i < Math.max(raw.length, labels.length); i++) {
    const code = raw[i];
    const label = shortNames[code] || labels[i];
    if (label) warnings.set(code ?? label, { label, rank: code === 4 ? 4 : (ASH_FALL_SEVERITY[code] ?? 0) });
  }
  const ordered = [...warnings.values()].sort((a, b) => b.rank - a.rank).map((w) => w.label);
  if (ordered.length) rows.push(['降灰', ordered.slice(0, 2).join('・') + (ordered.length > 2 ? `ほか${ordered.length - 2}種` : '')]);

  const areas = new Map();
  const areaCodes = report.local_governments_raw?.length ? report.local_governments_raw : (report.local_governments || []);
  areaCodes.forEach((code, i) => {
    const name = (report.local_governments || [])[i];
    areas.set(code, name || '');
  });
  if (areas.size) {
    const first = [...areas.values()].find(Boolean);
    const summary = first ? first + (areas.size > 1 ? `ほか${areas.size - 1}地域` : '') : `${areas.size}地域`;
    rows.push(['対象', summary]);
  }

  const hours = (report.expected_ash_fall_times || []).filter((n) => n !== null && n !== undefined && n !== '').map(Number).filter((n) => Number.isFinite(n) && n >= 0);
  if (hours.length) {
    const min = Math.min(...hours), max = Math.max(...hours);
    rows.push(['予想', `基点から${min === max ? min : `${min}～${max}`}時間後`]);
  }
  return rows;
}

// 洪水(11)は専用のhandleFloodReport/buildEventFromFloodRiverで扱う。
// 火山(8)も専用のhandleVolcanoReportで扱うため、ここでは
// 南海トラフ地震(4)・降灰(9)だけを対象にする
function buildEventFromOtherCategory(report) {
  const rows = [];
  let cleanedMessage = '';

  // 北西太平洋津波情報(6): 「津波情報が発表中」であることを分かりやすく見せる。
  // azarashiは英語フィールド(_en)で返すため、確定している津波発生可能性
  // (tsunamigenic_potential_raw)は日本語にし、他は英語表記へフォールバック。
  // 高さ・沿岸・到達時刻は「不明(Unknown)」でない値がある時だけ行に出す。
  if (report.disaster_category_no === 6) {
    // azarashiのqzss_dcr_jma_tsunamigenic_potential定義(0〜4,7)と一致させる。
    // 0「可能性なし」はrenderReport側で解除として扱いこの関数まで来ないため
    // ここには載せていない(万一来ても不明時と同じフォールバックで表示される)
    const potJa = {
      1: '全海域にわたる破壊的な津波が発生する可能性があります',
      2: '広い範囲にわたる破壊的な津波が発生する可能性があります',
      3: '震源の近傍で破壊的な津波が発生する可能性があります',
      4: '震源近傍で局所的な破壊的津波が発生する可能性は非常に小さいです',
      7: '津波が発生する可能性があります',
    };
    const pot = potJa[report.tsunamigenic_potential_raw]
      || report.tsunamigenic_potential || report.tsunamigenic_potential_en;
    cleanedMessage = pot ? `津波情報を発表中です。\n${pot}` : '津波情報を発表中です。';
    const known = (arr) => (arr || []).filter((v) => v && v !== 'Unknown' && v !== '不明');
    const heights = known(report.tsunami_heights || report.tsunami_heights_en);
    if (heights.length) rows.push(['津波の高さ', [...new Set(heights)].join('・')]);
    const coasts = known(report.coastal_regions || report.coastal_regions_en);
    if (coasts.length) rows.push(['沿岸', [...new Set(coasts)].join('・')]);
    const arrivals = (report.expected_tsunami_arrival_times || []).filter(Boolean);
    if (arrivals.length) rows.push(['到達予想', arrivals.map(formatDateTime).join('・')]);
    if (report.report_time) rows.push(['発表時刻', formatDateTime(report.report_time)]);
    return {
      id: `other:${report.disaster_category_no}`,
      isTestData: !!report.is_test_data,
      satelliteId: report.satellite_id,
      satellitePrn: report.satellite_prn,
      badgeText: report.disaster_category || '津波情報',
      badgeClass: otherBadgeClassForReport(report),
      showBadges: false,
      headline: `津波情報${report.information_type && report.information_type !== '発表' ? `(${report.information_type})` : '(発表中)'}`,
      title: '',
      meta: `受信 ${nowTimeString()}`,
      message: cleanedMessage,
      rows,
      geo: { hypocenter: null, tsunami: [], prefectures: [] },
      bounds: null,
      updatedAt: Date.now(),
    };
  }
  if (report.disaster_category_no === 9) {
    rows.push(...ashSummaryRows(report));
  } else {
    // 降灰以外(南海トラフ等)は整形済みの生テキストを見せる
    cleanedMessage = cleanDescriptionMessage(report.description);
    if (report.report_time) rows.push(['発表時刻', formatDateTime(report.report_time)]);
  }

  // 降灰(9)を地図に「楕円」で表示する。以前はWeb版限定(kioskはクラッシュ
  // 対策のためパネルのテキストのみ)だったが、ユーザーの指示によりkioskも
  // Web版と統一した(shouldUseLightweightIdleViewと同じ経緯)。楕円は
  // Lアラート/火山と同じlalert-ellipsesレイヤーに載るので、タップでの
  // パネル表示自体はkioskでは元々マウス操作前提のため効かない(意図通り)
  let ellipse = null;
  let ellipseBounds = null;
  let pendingAshEllipse = false;
  if (report.disaster_category_no === 9 && Array.isArray(report.local_governments_raw) && report.local_governments_raw.length) {
    const res = computeAshFallEllipse(report);
    ellipse = res.ellipse;
    ellipseBounds = res.bounds;
    // 市区町村ポリゴンがまだ読み込まれていない場合は、読み込み完了後に
    // より正確な楕円へ再計算する(loadMunicipalityLayerのreconcile)
    if (res.pending) {
      pendingAshEllipse = true;
      loadMunicipalityLayer();
    }
  }

  return {
    id: `other:${report.disaster_category_no}`,
    isTestData: !!report.is_test_data,
    satelliteId: report.satellite_id,
    satellitePrn: report.satellite_prn,
    badgeText: report.disaster_category || report.type,
    badgeClass: otherBadgeClassForReport(report),
    // 見出しとバッジが同じ文言(災害種別名)になるため、バッジは非表示にする
    showBadges: false,
    headline: report.disaster_category_no === 9
      ? `${report.volcano_name ? `${report.volcano_name} ` : ''}降灰予報`
      : report.disaster_category
      ? `${report.disaster_category}${report.information_type && report.information_type !== '発表' ? `(${report.information_type})` : ''}`
      : report.type,
    title: '',
    meta: `受信 ${nowTimeString()}`,
    // dt/ddの1行に埋もれさせず、独立したメッセージブロックで見せる
    message: cleanedMessage,
    rows,
    geo: { hypocenter: null, tsunami: [], prefectures: [], ellipse },
    bounds: ellipseBounds,
    // 市区町村ポリゴン読み込み後の楕円再計算に使う(pendingAshEllipse時のみ)
    ashReport: pendingAshEllipse ? report : null,
    updatedAt: Date.now(),
  };
}

// azarashiのflood_forecast_regions_raw(12桁)から、国土数値情報側の
// 河川コード(10桁、末尾2桁が細分区間の枝番)を取り出す
function floodRiverCode10(code) {
  return String(Math.floor(code / 100));
}

function floodSeverityClass(level) {
  if (level === 4) return 'sev-emergency'; // 氾濫発生情報
  // sev-flood-keihou/sev-flood-cautionはstyle.cssの.report-badge/
  // .report-headlineがFLOOD_WARNING_LEVEL_COLOR[3]/[2](地図の色)と
  // 同じ青緑に揃えてある(気象警報のsev-keihou/sev-cautionと同系色だと
  // 地図上で見分けにくいという指摘を受けての専用クラス)
  if (level === 3) return 'sev-flood-keihou'; // 氾濫危険情報
  return 'sev-flood-caution'; // 2: 氾濫警戒情報
}

// 主要河川(floodRiverFeaturesByCode10に流路データがある河川)1本分を、
// 緊急地震速報等と同じactiveEventsの「実イベント」として構築する。
// 対象都道府県は塗らず(誤解を招くため)、その河川の実際の流路だけを
// geo.floodRiversで塗る
function buildEventFromFloodRiver(report, name, level, levelJa, code10) {
  const color = FLOOD_WARNING_LEVEL_COLOR[level];
  const feature = floodRiverFeaturesByCode10.get(code10);
  const bounds = feature ? geometryBounds(feature.geometry) : null;
  return {
    isTestData: !!report.is_test_data,
    satelliteId: report.satellite_id,
    satellitePrn: report.satellite_prn,
    floodRiverKey: code10,
    badgeText: '洪水',
    badgeClass: 'report-badge ' + floodSeverityClass(level),
    showBadges: false,
    // 火山・Lアラートと同じく、丸角の見出しは種別(河川)固定にし、
    // 河川名はその下に太字白文字で出す
    headline: '河川',
    title: name,
    meta: `受信 ${nowTimeString()}`,
    message: '',
    rows: [
      ['警戒レベル', levelJa || String(level)],
      report.report_time ? ['発表時刻', formatDateTime(report.report_time)] : null,
    ].filter(Boolean),
    geo: { hypocenter: null, tsunami: [], prefectures: [], floodRivers: [{ code: code10, color }] },
    bounds,
    // 河川の流路は都道府県の塗りより細長く小さいことが多く、県単位の
    // ズーム上限(EEWのboundsMaxZoom=7.5)だと寄り足りない
    boundsMaxZoom: 9,
  };
}

// 洪水(11)は河川ごとに「主要河川(流路データあり)」と「それ以外」で
// 扱いを分ける。前者は緊急地震速報・Lアラート等と同じactiveEventsに
// 載せ、実際の流路を塗って巡回ズームの対象にする。後者は対象都道府県を
// 丸ごと塗ると「その県全体が危険」であるかのように誤解を招くため地図には
// 描かず、パネルにテキスト(河川名に元々含まれる都道府県名込み)だけ出す
function handleFloodReport(report) {
  const codes = report.flood_forecast_regions_raw || [];
  const names = report.flood_forecast_regions || [];
  const levels = report.flood_warning_levels_raw || [];
  const levelNames = report.flood_warning_levels || [];
  const uncoveredRows = [];

  codes.forEach((code, i) => {
    const code10 = floodRiverCode10(code);
    const level = levels[i];
    const name = names[i] || String(code);
    const fallbackKey = `flood:${code10}`;
    const previous = otherReports.get(fallbackKey);
    if (previous?.timer) clearTimeout(previous.timer);
    otherReports.delete(fallbackKey);
    const hasGeometry = floodRiverFeaturesByCode10.has(code10);
    const isActiveLevel = !!FLOOD_WARNING_LEVEL_COLOR[level]; // 2/3/4のみ塗る対象、1(解除)・未知は対象外

    if (hasGeometry) {
      if (!isActiveLevel) {
        // 解除、または未知のレベル: この河川のアクティブイベントがあれば消す
        for (const [id, record] of activeEvents) {
          if (record.floodRiverKey === code10) removeActiveEvent(id);
        }
        return;
      }
      const event = applyTrainingLabel(
        buildEventFromFloodRiver(report, name, level, levelNames[i], code10),
        report
      );
      if (!isRelevantToTargetRegion(event)) return;
      const match = findMatchingGroup(report, event);
      if (match) mergeIntoActiveEvent(match, event, report, TTL_OTHER_CATEGORY_MS);
      else addActiveEvent(event, TTL_OTHER_CATEGORY_MS);
    } else if (isActiveLevel) {
      uncoveredRows.push({ code10, name, level, levelName: levelNames[i] || String(level) });
    }
  });

  // 流路データが無い河川は、南海トラフ等と同じ「その他の通報」の枠で
  // テキストのみ表示する(地図への塗りつぶしは行わない)。以前は警戒
  // レベルに関わらず一律で洪水カテゴリ既定の黄色(sev-caution)だったため、
  // 氾濫発生情報(最も深刻)が出ていても地図描画対応の河川と違って赤く
  // ならず分かりにくいという指摘を受けた。floodSeverityClassを使い、
  // 地図描画対応の河川と同じ色・同じ考え方(氾濫発生情報だけは
  // sev-emergency)に揃え、レベルの高い河川から並べる
  for (const row of uncoveredRows) {
    const fallbackKey = `flood:${row.code10}`;
    const worstLevel = row.level;
    const rows = [];
    if (report.report_time) rows.push(['発表時刻', formatDateTime(report.report_time)]);
    rows.push(['備考', '地図に表示できる流路データが無い河川です']);
    const message = `${row.name}: ${row.levelName}`;
    const event = applyTrainingLabel({
      isTestData: !!report.is_test_data,
      satelliteId: report.satellite_id,
      satellitePrn: report.satellite_prn,
      badgeText: '洪水',
      badgeClass: 'report-badge ' + floodSeverityClass(worstLevel),
      showBadges: false,
      id: `other:${fallbackKey}`,
      headline: '河川',
      title: '',
      meta: `受信 ${nowTimeString()}`,
      message,
      rows,
      geo: { hypocenter: null, tsunami: [], prefectures: [] },
      bounds: null,
      updatedAt: Date.now(),
    }, report);
    event.timer = setTimeout(() => {
      otherReports.delete(fallbackKey);
      syncActiveEventLayers();
      renderEventsPanel();
    }, TTL_OTHER_CATEGORY_MS);
    otherReports.set(fallbackKey, event);
  }
  syncActiveEventLayers();
}

function updateWeatherDisplay() {
  if (!map || !map.getLayer('weather-fill')) return;
  // 日本全体表示(idle)の間、ラズパイ実機(kiosk)なら重いポリゴン塗りを
  // やめてupdateIdleOverviewMarkersの軽量マーカーに任せる。Web版は
  // ポリゴンのまま(syncActiveEventLayersのidle対応と同じ考え方)
  const codes = shouldUseLightweightIdleView() || isQuakeLockActive() || hasVisibleEewFill()
    ? [] : [...weatherSites.keys()];
  const filter = ['in', ['get', 'code'], ['literal', codes]];
  if (!codes.length) {
    MapSourceCache.setFilterIfChanged(map, 'weather-fill', filter);
    MapSourceCache.setFilterIfChanged(map, 'weather-outline', filter);
    return;
  }
  MapSourceCache.setFilterIfChanged(map, 'weather-fill', filter);
  MapSourceCache.setFilterIfChanged(map, 'weather-outline', filter);
  const matchExpr = ['match', ['get', 'code']];
  for (const [code, site] of weatherSites) {
    matchExpr.push(code, weatherSeverityColor(worstSubCategory(site.subCategories)));
  }
  matchExpr.push(WEATHER_WARNING_COLOR);
  MapSourceCache.setPaintIfChanged(map, 'weather-fill', 'fill-color', matchExpr);
  MapSourceCache.setPaintIfChanged(map, 'weather-outline', 'line-color', matchExpr);
}

// 解除(取消)信号が届かないまま安全策のTTL(TTL_WEATHER_MS)が経過した
// 気象警報・注意報を消す。更新が来るたびにタイマーはリセットされるため、
// これが実際に発火するのは「その地域について何の続報も来なくなった」場合のみ
function expireWeatherSite(code) {
  if (!weatherSites.delete(code)) return;
  if (currentPatrolCode === code) {
    currentPatrolCode = null;
    updateFocusOutline();
    schedulePatrolNext(0);
  }
  updateWeatherDisplay();
  syncActiveEventLayers();
  renderEventsPanel();
}

// Discordの/set_training_broadcastsでOFFにした瞬間、その時点で既に
// 表示中の訓練放送(activeEvents・weatherSitesどちらも)を即座に消す。
// showTrainingBroadcastsがtrueに戻った場合は何もしない(既に消えたものを
// 遡って復元する必要は無く、次に届く放送から通常通り表示されるため)
function clearActiveTrainingContent() {
  if (showTrainingBroadcasts) return;
  for (const [id, record] of activeEvents) {
    if (record.isTraining) removeActiveEvent(id);
  }
  for (const [code, site] of weatherSites) {
    if (site.isTraining) expireWeatherSite(code);
  }
}

function clearDisabledInformationCategories() {
  if (!informationCategorySettings.weatherEnabled) {
    for (const site of weatherSites.values()) clearTimeout(site.timer);
    weatherSites.clear();
    currentPatrolCode = null;
  }
  if (!informationCategorySettings.volcanoEnabled) {
    for (const key of deferredGeoReports.keys()) if (key.startsWith('volcano:')) deferredGeoReports.delete(key);
    for (const [id, record] of activeEvents) {
      if ([8, 9].includes(record.disasterCategoryNo) || record.volcanoKey != null) removeActiveEvent(id);
    }
    for (const [key, record] of otherReports) {
      if (key === 9 || String(key).startsWith('volcano:') || String(key).startsWith('ash:')) {
        clearTimeout(record.timer);
        otherReports.delete(key);
      }
    }
  }
  syncActiveEventLayers();
  updateWeatherDisplay();
  renderEventsPanel();
  updateFocusOutline();
  schedulePatrolNext(0);
}

// Discordの/set_lalertでOFFにした瞬間、その時点で既に表示中のLアラート
// (activeEventsのうちlalertKeyを持つもの)を即座に消す。clearActiveTrainingContent
// と同じ考え方。lalertEnabledがtrueに戻った場合は何もしない
function clearActiveLalertContent() {
  if (lalertEnabled) return;
  if (typeof lalertManager !== 'undefined') lalertManager.clear();
  for (const [id, record] of activeEvents) {
    if (record.lalertKey) removeActiveEvent(id);
  }
}

// ==================================================
// 気象警報が出ている地域を、1箇所ずつ順番にズームインして巡回する
// - 地震・津波・Jアラート・Lアラート等(activeEvents)が1件でもアクティブな
//   間は、そちらの表示を優先し、巡回によるカメラ移動は行わない
//   (巡回タイマー自体は動き続け、activeEventsが無くなったら自動的に再開する)
// - 一通り巡回し終えたら、PATROL_CYCLE_PAUSE_MS(既定5分)休止してから再開する
// - パネルには気象警報の全カードを常時表示するので、巡回が動かすのは
//   あくまで地図のカメラ位置と輪郭の強調表示だけ
// ==================================================
const PATROL_DWELL_MS = 40000; // 1つの地域を表示し続ける時間
const PATROL_CYCLE_PAUSE_MS = 5 * 60 * 1000; // 一周した後の休止時間
let patrolTimer = null;
let patrolIndex = 0;
let currentPatrolCode = null; // 気象警報巡回中の地域コード
let currentPatrolTrainingId = null; // 訓練放送巡回中のactiveEvents id
let currentPatrolEventId = null; // 地震・津波・Jアラート・Lアラート等、本物のイベント巡回中のactiveEvents id

// ページを開いて最初にWebSocketが繋がった直後、サーバーから既存の
// アクティブな通報がまとめて再送されてくる。この「初回だけ」は、
// 地震・津波(QUAKE_LOCK_CATEGORY_NOS)以外の情報でカメラをどこかへ
// ズームさせず、日本全体表示のまま始める(ユーザー要望: 初回は日本
// 全体表示から始め、地震関連がある時だけ最初からその地点にズーム)。
// INITIAL_LOAD_SETTLE_MS経過したら通常の巡回に戻る(以降の再接続では
// この抑制はしない=trueに戻さない)。
//
// 以前は5分に設定していたが、この抑制は「その地震・津波以外の情報」を
// 一律で対象にしており、再送された既存の通報だけでなく、抑制期間中に
// 新しく発表された本当に新しい通報のカメラズームまで巻き込んで止めて
// しまっていた(=ページを開いてから5分間は、新しいLアラート等が来ても
// カメラが一切動かないという不具合になっていた)。再送自体はサーバーから
// 一括・ほぼ瞬時(通常1秒未満)に届くため、数秒あれば安全マージンとして
// 十分という判断で短縮した
const INITIAL_LOAD_SETTLE_MS = 5 * 1000; // 5秒
let isInitialLoad = true;

// ==================================================
// 地震・津波情報の優先ロック
//
// 最後の受信から地震は10分，津波・Jアラートは20分，対象地域を優先する．
// 別地域の警報や古い地震が画面に混ざらないよう，描画もこの1件に絞る．
const QUAKE_LOCK_CATEGORY_NOS = new Set([1, 2, 3, 5, 6]);
const QUAKE_FOCUS_HOLD_MS = 10 * 60 * 1000;

const displayViewCycle = new DisplayEvents.ViewCycle();
function quakeLockRecords() {
  return displayViewCycle.select(activeEvents.values(), Date.now());
}

function isQuakeLockActive() {
  return quakeLockRecords().length > 0;
}

// 震源しかない海上の地震では，震源一点へのズームだと位置関係が分からない．
// 既存の都道府県ポリゴンの外周から，震源に最も近い海岸上の点を探す．
function nearestCoastPoint(lon, lat) {
  const point = [lon, lat];
  const features = [...prefectureFeaturesById.values()];
  if (features.some((feature) => pointInPolygonGeometry(point, feature.geometry))) return null;

  const xScale = Math.max(0.1, Math.cos(lat * Math.PI / 180));
  let nearest = null;
  let nearestRings = null;
  let minDistanceSq = Infinity;
  for (const feature of features) {
    const geometry = feature.geometry;
    const polygons = geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates;
    for (const rings of polygons) {
      const coast = rings[0];
      for (let i = 1; i < coast.length; i++) {
        const [ax, ay] = coast[i - 1];
        const [bx, by] = coast[i];
        const dx = (bx - ax) * xScale;
        const dy = by - ay;
        const lengthSq = dx * dx + dy * dy;
        const t = lengthSq ? Math.max(0, Math.min(1,
          (((lon - ax) * xScale * dx) + ((lat - ay) * dy)) / lengthSq)) : 0;
        const x = ax + (bx - ax) * t;
        const y = ay + (by - ay) * t;
        const distanceSq = ((lon - x) * xScale) ** 2 + (lat - y) ** 2;
        if (distanceSq < minDistanceSq) {
          minDistanceSq = distanceSq;
          nearest = [x, y];
          nearestRings = rings;
        }
      }
    }
  }
  // 日本から非常に遠い場合は，既存の日本全体を含む範囲を使う．
  return minDistanceSq <= (500 / 111) ** 2
    ? { point: nearest, landBounds: geometryBounds({ type: 'Polygon', coordinates: nearestRings }) } : null;
}

function earthquakeDisplayBounds(record) {
  // 経度・緯度のどちらかが5度を超えて離れた点は，寄った表示を崩す「遠い震源」とする．
  const isFarFromBounds = (point, [west, south, east, north]) =>
    Math.max(west - point.lon, point.lon - east, south - point.lat, point.lat - north) > 5;
  const bounds = [];
  if (record.earthquakeFill?.phase === 'eew' && record.earthquakeFill.cameraBounds) {
    bounds.push(record.earthquakeFill.cameraBounds);
  } else for (const p of record.geo.prefectures || []) {
    const feature = prefectureFeaturesById.get(p.id);
    if (feature) bounds.push(mainLandBounds(feature.geometry));
  }
  for (const t of record.geo.tsunami || []) {
    const feature = tsunamiFeaturesByCode.get(t.code);
    if (feature) bounds.push(geometryBounds(feature.geometry));
  }
  const h = record.geo.hypocenter;
  // 津波の沿岸があるときは，そこから離れた震源を範囲に含めると海岸線が潰れるため除く．
  const omitHypocenter = (record.geo.tsunami || []).length && bounds.length && h
    && isFarFromBounds(h, unionBounds(bounds));
  if (!omitHypocenter && h && Number.isFinite(h.lon) && Number.isFinite(h.lat)) {
    const hasAffectedArea = bounds.length > 0;
    const { lon, lat: latitude } = h;
    const lat = Math.max(-85.051129, Math.min(85.051129, latitude));
    bounds.push([lon, lat, lon, lat]);
    if (!hasAffectedArea) {
      if (isDistantHypocenter(h)) bounds.push(JAPAN_MAINLAND_OVERVIEW_BOUNDS);
      else {
        const coast = nearestCoastPoint(lon, lat);
        if (coast) {
          bounds.push([coast.point[0], coast.point[1], coast.point[0], coast.point[1]]);
          if (isMobileLayout()) bounds.push(coast.landBounds);
        } else if (record.bounds && (record.bounds[2] - record.bounds[0] > 5
          || record.bounds[3] - record.bounds[1] > 5)) bounds.push(record.bounds);
      }
    }
  }
  return bounds.length ? unionBounds(bounds) : record.bounds;
}

// 津波の沿岸が出ている間は，別のカードの離れた震源だけの情報(遠地地震など)を
// 範囲から外して海岸線を優先する．カードと震源の印はそのまま残す．
function tsunamiPriorityRecords(records) {
  const coasts = records.flatMap(record => record.geo.tsunami || [])
    .map(t => tsunamiFeaturesByCode.get(t.code)).filter(Boolean)
    .map(feature => geometryBounds(feature.geometry));
  if (!coasts.length) return records;
  const [west, south, east, north] = unionBounds(coasts);
  return records.filter(record => {
    const h = record.geo.hypocenter;
    if (record.geo.tsunami?.length || record.geo.prefectures?.length || !h) return true;
    return Math.max(west - h.lon, h.lon - east, south - h.lat, h.lat - north) <= 5;
  });
}

// 最新の地震・津波1件の全対象地域を画面内に収める．
function showQuakeLockView() {
  const records = quakeLockRecords();
  if (!records.length) return false;
  currentPatrolCode = null;
  currentPatrolTrainingId = null;
  currentPatrolEventId = null;
  focusedEventIds = new Set(records.map(record => record.id));
  renderEventsPanel();
  const framed = tsunamiPriorityRecords(records);
  const boxes = framed.map(earthquakeDisplayBounds).filter(Boolean);
  if (boxes.length) {
    const limits = framed.map(r => r.boundsMaxZoom).filter(Number.isFinite);
    flyToBounds(unionBounds(boxes), 24, limits.length ? Math.min(...limits) : null, false,
      framed.some(record => !record.geo.tsunami?.length && isDistantHypocenter(record.geo.hypocenter)));
  }
  syncActiveEventLayers();
  updateWeatherDisplay();
  syncIntensityBadgeAnchors();
  updateFocusOutline();
  return true;
}

// 気象警報の巡回は、Lアラートの市区町村単位表示ほどの精密さは不要な上、
// 寄りすぎると周辺の地理的な文脈(隣接県との位置関係等)が分からなく
// なるため、通常の上限(maxZoomForBounds)より少し引いた固定値にする
const WEATHER_PATROL_MAX_ZOOM = 8.5;

// 同じ巡回グループの範囲へズームする．東京地方・伊豆・小笠原は別巡回にする．
function zoomToWeatherCode(code) {
  const boundsList = weatherSitesForSamePrefecture(code)
    .map((s) => weatherFeaturesByCode.get(s.code))
    .filter(Boolean)
    .map((f) => geometryBounds(f.geometry));
  if (!boundsList.length) return;
  // 巡回表示は急いで切り替える必要が無いので瞬時ジャンプにする(軽量化)
  flyToBounds(unionBounds(boundsList), 40, WEATHER_PATROL_MAX_ZOOM, true);
}

// 訓練放送(位置情報を持つもの)も気象警報と同じ巡回サイクルに含めて
// 1件ずつ順番に見せる(本物の警報と違いカメラを占有し続けはしないが、
// 完全に見えなくなるのも不便なため)
function zoomToTrainingEvent(id) {
  const record = activeEvents.get(id);
  if (!record || !record.bounds) return;
  flyToBounds(isEarthquakeOrTsunamiRecord(record) ? earthquakeDisplayBounds(record) : record.bounds,
    40, record.boundsMaxZoom ?? null, true, isDistantHypocenter(record.geo.hypocenter));
}

function trainingPatrolTargetIds() {
  const ids = [];
  for (const [id, record] of activeEvents) {
    if (record.isTraining && record.bounds) ids.push(id);
  }
  return ids;
}

function updateFocusOutline() {
  if (!map) return;
  if (map.getLayer('weather-focus-outline')) {
    // 都道府県単位の統合表示に合わせ、同じ都道府県の区域を全部強調する
    const codes = !hasVisibleEewFill() && currentPatrolCode !== null && weatherSites.has(currentPatrolCode)
      ? weatherSitesForSamePrefecture(currentPatrolCode).map((s) => s.code)
      : [];
    map.setFilter('weather-focus-outline', ['in', ['get', 'code'], ['literal', codes]]);
  }
  // Lアラート(市区町村単位)で今まさにズームしている対象地域も、
  // 気象警報と同じく白い輪郭で強調する。municipality-focus-outlineは
  // loadMunicipalityLayer完了後にしか存在しないため、まだ読み込まれて
  // いない間は何もしない(読み込み完了時に改めてupdateFocusOutlineが
  // 呼ばれるコードパスは無いが、その時点ではそもそも巡回対象の市区町村
  // ポリゴンも無いため実害はない)
  if (map.getLayer('municipality-focus-outline')) {
    const focusedEvent = currentPatrolEventId !== null ? activeEvents.get(currentPatrolEventId) : null;
    const muniCode = focusedEvent && focusedEvent.geo.municipality ? focusedEvent.geo.municipality.code : null;
    map.setFilter('municipality-focus-outline', ['in', ['get', 'code'], ['literal', muniCode ? [muniCode] : []]]);
  }
}

function schedulePatrolNext(delayMs) {
  if (patrolTimer) clearTimeout(patrolTimer);
  patrolTimer = setTimeout(patrolStep, delayMs);
}

// 巡回が一周して日本全体表示に戻る瞬間は、それまでズームインして
// 1件ずつ見せていた警報エリア(気象警報・洪水の河川・火山の円等)が
// 一気に画面内へ収まり、MapLibreが多数のポリゴンを同時にラスタライズ
// することになる。ラズパイ3B+はソフトウェアレンダリング(SwiftShader、
// GPUドライバの不安定さを避けるため意図的に無効化している)なので、
// 大雨などで同時にアクティブな警報が多い日にこの一気の再描画で
// キオスクが落ちることが実機で確認された。
// #patrol_transition_maskで地図を覆い隠している間にカメラを動かし、
// MapLibreの'idle'イベント(再描画・タイル読み込みが落ち着いたサイン)
// を待ってからパネル更新・マスク解除を行う。処理そのものを軽くする
// わけではないが、(1)一番重い瞬間を画面に出さない、(2)カメラ移動と
// パネル再描画を同じフレームに詰め込まず後段の処理を後ろへずらす
// (=処理を分散させる)、の2点で体感のクラッシュ率を下げる狙い。
// 'idle'がいつまでも来ない場合に画面が覆われたまま固まらないよう、
// 上限時間(PATROL_MASK_MAX_WAIT_MS)を超えたら強制的にマスクを外す
const PATROL_MASK_MAX_WAIT_MS = 4000;
function returnToWholeJapanSafely() {
  const mask = document.getElementById('patrol_transition_mask');
  if (mask) mask.classList.add('is-active');
  // マスクで隠れている間に、重いポリゴン塗り(都道府県・市区町村・河川・
  // 楕円・気象警報)を軽量マーカーへ切り替えておく(syncActiveEventLayers/
  // updateWeatherDisplayはisPatrolIdle()を見て自動的にこちらへ倒れる。
  // 呼び出し元のpatrolStepが既にcurrentPatrolCode等をnullにしてから
  // ここへ来るので、この時点で確実にidle判定になる)。カメラを動かす前に
  // 済ませておくことで、一番重い瞬間そのものを無くす(マスクは万一の
  // 保険として残す)
  syncActiveEventLayers();
  updateWeatherDisplay();
  // マスクのCSSトランジション(フェードイン)が実際に1フレーム分適用
  // されてから重いカメラ移動に入るよう、1フレーム分だけ間を空ける
  requestAnimationFrame(() => {
    if (isQuakeLockActive()) {
      if (mask) mask.classList.remove('is-active');
      showQuakeLockView();
      return;
    }
    const view = getDefaultView();
    lastCameraFit = null;
    map.jumpTo({ center: view.center, zoom: view.zoom });
    let settled = false;
    const finishTransition = () => {
      if (settled) return;
      settled = true;
      if (isQuakeLockActive()) {
        if (mask) mask.classList.remove('is-active');
        showQuakeLockView();
        return;
      }
      updateFocusOutline();
      focusedEventIds = new Set();
      renderEventsPanel();
      if (mask) mask.classList.remove('is-active');
    };
    map.once('idle', finishTransition);
    setTimeout(finishTransition, PATROL_MASK_MAX_WAIT_MS);
  });
}

function patrolStep() {
  // 受信後10分間は最新の地震・津波だけを表示し，通常巡回を止める．
  // 期限または取消で対象が無くなれば通常巡回へ戻る．
  if (quakeLockRecords().length) {
    showQuakeLockView();
    const untilNext = displayViewCycle.nextAt - Date.now();
    schedulePatrolNext(Math.max(1, untilNext > 0 ? Math.min(DisplayEvents.ROTATION_MS, untilNext) : DisplayEvents.ROTATION_MS));
    return;
  }
  // 初回読み込み中(WebSocket接続直後、既存のアクティブな通報が
  // まとめて再送されてくる間)は巡回そのものを始めない。isInitialLoadが
  // 解除された瞬間にconnectWebSocketのopenハンドラがschedulePatrolNext(0)
  // で改めて呼び直す
  if (isInitialLoad) {
    return;
  }

  // 気象警報(weatherSites)・位置情報を持つ訓練放送・そして地震/津波/
  // Jアラート/Lアラート等の「本物」のイベント(isTraining以外でbounds
  // を持つactiveEvents)を1つの巡回リストにまとめて順番に見せる。
  //
  // 以前は「本物のイベントが1件でもあれば巡回そのものを止めて、
  // 一番新しいものだけにカメラを固定する」仕様だったが、同時に複数箇所
  // (例: 神奈川県の気象警報+横浜市青葉区・都筑区・松戸市のLアラート)
  // が発表された場合、新着だけが表示され続け、他の対象地域が一切
  // 見せられない不具合になっていた(実機で確認)。本物のイベントも
  // 巡回対象に含めることで、複数あれば1件ずつ順番に見せられるようにする
  const weatherCodes = [...weatherSites.keys()];
  const trainingIds = trainingPatrolTargetIds();
  const eventIds = [...activeEvents.values()]
    .filter((r) => !r.isTraining && r.bounds)
    .map((r) => r.id);
  const targets = [
    ...weatherCodes.map((code) => ({ kind: 'weather', key: code })),
    ...trainingIds.map((id) => ({ kind: 'training', key: id })),
    ...eventIds.map((id) => ({ kind: 'event', key: id })),
  ];

  // 巡回対象が0件の場合、patrolIndex(0) >= targets.length(0)が常に
  // 成り立つため、以前ここに専用の早期returnを置いていたが、それは
  // 「currentPatrolCodeが既にnullなら何もしない」という条件付きで
  // カメラを日本全体表示に戻していなかった。訓練放送だけが
  // activeEventsに残っている状況(currentPatrolCodeはそもそも一度も
  // 立たない)だと、カメラがそこに固定されたまま巡回が永久に始まらない
  // 不具合になっていた(実機で確認)。専用分岐を無くし、下の「一通り
  // 巡回し終えた」分岐(0件なら0周目で即座に真になる)に任せることで、
  // 常に無条件でカメラを戻すようにする
  if (patrolIndex >= targets.length) {
    // 一通り巡回し終えたので、いったん全体表示に戻して休止する
    // (マスク越しに安全に戻す。returnToWholeJapanSafely参照)
    patrolIndex = 0;
    currentPatrolCode = null;
    currentPatrolTrainingId = null;
    currentPatrolEventId = null;
    returnToWholeJapanSafely();
    schedulePatrolNext(PATROL_CYCLE_PAUSE_MS);
    return;
  }

  const target = targets[patrolIndex];
  if (target.kind === 'weather') {
    currentPatrolCode = target.key;
    currentPatrolTrainingId = null;
    currentPatrolEventId = null;
    zoomToWeatherCode(target.key);
  } else if (target.kind === 'training') {
    currentPatrolCode = null;
    currentPatrolTrainingId = target.key;
    currentPatrolEventId = null;
    zoomToTrainingEvent(target.key);
  } else {
    // 本物のイベントのカメラ制御(津波の沿岸フィット等を含む)は
    // updateCameraForActiveEventsに一本化し、既存ロジックをそのまま
    // 再利用する
    currentPatrolCode = null;
    currentPatrolTrainingId = null;
    currentPatrolEventId = target.key;
    updateCameraForActiveEvents(activeEvents.get(target.key));
  }
  // idle(日本全体表示)から特定の対象へズームし直すタイミングなので、
  // idle中は止めていた重いポリゴン塗りを元に戻す(syncActiveEventLayers/
  // updateWeatherDisplay自身がisPatrolIdle()を見て判断する)
  syncActiveEventLayers();
  updateWeatherDisplay();
  updateFocusOutline();
  renderEventsPanel();
  patrolIndex += 1;
  schedulePatrolNext(PATROL_DWELL_MS);
}

// 巡回中に別の地域の警報・注意報が新しく発表された場合、次の巡回の
// 順番を待たず、その新しい地域をすぐズームインして見せる。
// 見せ終わったら通常の巡回に戻る(codes配列内での位置を追跡し直し、
// 他の地域を飛ばしたり、同じ地域をすぐ繰り返したりしないようにする)
function interruptPatrolForNewRegion(code, manual = false) {
  // 地震・津波を優先表示している間は，別地域の気象警報に切り替えない．
  if (!manual && isQuakeLockActive()) {
    showQuakeLockView();
    return;
  }
  // 初回読み込み直後(サーバーから既存のアクティブな通報がまとめて
  // 再送されてくる間)は、地震・津波以外の情報でカメラを動かさず、
  // 日本全体表示のまま始める。パネルは通常通り更新するので情報自体は
  // 見える(ユーザー要望: 初回は日本全体、地震関連がある時だけ地点ズーム)
  if (!manual && isInitialLoad) {
    syncActiveEventLayers();
    updateWeatherDisplay();
    updateFocusOutline();
    renderEventsPanel();
    return;
  }
  // 集中表示中ではないため，通常の気象巡回へ割り込む．
  const codes = [...weatherSites.keys()];
  const idx = codes.indexOf(code);
  if (idx === -1) return;
  currentPatrolCode = code;
  currentPatrolEventId = null;
  patrolIndex = idx + 1;
  zoomToWeatherCode(code);
  // idleから抜けるタイミングになりうるので、止めていた重いポリゴン塗りを
  // 元に戻す(既にidleでなければisPatrolIdle()がfalseを返すだけで無害)
  syncActiveEventLayers();
  updateWeatherDisplay();
  updateFocusOutline();
  renderEventsPanel();
  schedulePatrolNext(PATROL_DWELL_MS);
}

// 巡回中(または休止中)に新しい/更新された本物のイベントが届いた場合、
// 気象警報の割り込み(interruptPatrolForNewRegion)と同じ方針で、次の
// 巡回の順番を待たずすぐにズームして見せる。見せ終わったら通常の巡回
// (次はまた頭から: patrolIndexを厳密に追跡する複雑さより、多少同じ
// ものを再度見せることになっても安全側に倒す)に戻る
function interruptPatrolForNewEvent(id, manual = false) {
  const record = activeEvents.get(id);
  const isQuakeCategory = !!record && (QUAKE_LOCK_CATEGORY_NOS.has(record.disasterCategoryNo) || isTsunamiRelatedRecord(record) || !!record.jalertKey);
  if (!manual && quakeLockRecords().length) {
    showQuakeLockView();
    const untilNext = displayViewCycle.nextAt - Date.now();
    schedulePatrolNext(Math.max(1, untilNext > 0 ? Math.min(DisplayEvents.ROTATION_MS, untilNext) : DisplayEvents.ROTATION_MS));
    return;
  }
  // 初回読み込み直後は、地震・津波以外の情報でカメラを動かさず、日本
  // 全体表示のまま始める(interruptPatrolForNewRegionと同じ考え方)
  if (!manual && isInitialLoad && !isQuakeCategory) {
    syncActiveEventLayers();
    updateWeatherDisplay();
    updateFocusOutline();
    renderEventsPanel();
    return;
  }
  // 集中表示中ではないため，通常のイベント巡回へ割り込む．
  currentPatrolCode = null;
  currentPatrolTrainingId = null;
  currentPatrolEventId = id;
  patrolIndex = 0;
  updateCameraForActiveEvents(record);
  // idleから抜けるタイミングになりうるので、止めていた重いポリゴン塗りを
  // 元に戻す(既にidleでなければisPatrolIdle()がfalseを返すだけで無害)
  syncActiveEventLayers();
  updateWeatherDisplay();
  updateFocusOutline();
  renderEventsPanel();
  schedulePatrolNext(PATROL_DWELL_MS);
}

// otherReports(降灰など)の楕円をタップしたとき用。これらは巡回/フォーカスの
// 枠組み(activeEvents・focusedEventIds)の外にあるため、巡回フォーカスを
// 解除して全体パネル(otherReportsを含む)に戻したうえで、その通報の範囲へ
// ズームし、対応するパネルのカードを一瞬強調して「どれをタップしたか」を示す
function focusOtherReport(record) {
  currentPatrolCode = null;
  currentPatrolTrainingId = null;
  currentPatrolEventId = null;
  patrolIndex = 0;
  syncActiveEventLayers();
  updateWeatherDisplay();
  updateFocusOutline();
  renderEventsPanel();
  if (record.bounds) flyToBounds(record.bounds);
  highlightPanelCard(record.id);
  schedulePatrolNext(PATROL_DWELL_MS);
}

// パネル内の特定カードをスクロールで見える位置へ運び、一瞬だけ白い輪郭で
// 強調する(タップに対する視覚的なフィードバック)。CSSに依存しないよう
// Web Animations APIで完結させる
function highlightPanelCard(cardKey) {
  if (!cardKey) return;
  requestAnimationFrame(() => {
    const el = document.querySelector(`[data-card-key="${(window.CSS && CSS.escape) ? CSS.escape(cardKey) : cardKey}"]`);
    if (!el) return;
    el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    if (matchMedia('(prefers-reduced-motion:reduce)').matches) return;
    el.animate([
      { boxShadow: '0 0 0 0 rgba(255,255,255,0)' },
      { boxShadow: '0 0 0 3px rgba(255,255,255,0.85)' },
      { boxShadow: '0 0 0 0 rgba(255,255,255,0)' },
    ], { duration: 1200, easing: 'ease-out' });
  });
}

// 震源座標そのものが日本近辺(JAPAN_VICINITY_BOUNDS)から外れているかどうかで
// 海外/遠方の地震を判定する。震源の点だけにズームすると、単なる海上の1点
// しか映らず状況が分かりにくいので、タイトルにも「(海外)」を付けて区別する。
//
// 以前は「eew_forecast_regions_raw/prefectures_rawが無ければ海外」という
// 判定だったが、これらはEEW(緊急地震速報)だけが持つフィールドで、
// 「震源」「震度」種別の通報(disaster_category_no 2, 3)はEEWでない限り
// 国内の地震であっても持たないため、大隅半島東方沖のような普通の国内
// 地震まで「(海外)」と誤表示するバグがあった(実機で確認)。座標そのもの
// で判定するよう修正する
function isForeignOrDistantEarthquake(report) {
  if (![1, 2, 3].includes(report.disaster_category_no)) return false;

  let lon, lat;
  const c = report.coordinates_of_hypocenter;
  if (c && (c.lat_d || c.lat_m || c.lat_s) && (c.lon_d || c.lon_m || c.lon_s)) {
    lat = dmsToDecimal({ d: c.lat_d, m: c.lat_m, s: c.lat_s, negative: c.lat_ns === 1 });
    lon = dmsToDecimal({ d: c.lon_d, m: c.lon_m, s: c.lon_s, negative: c.lon_ew === 1 });
  } else if (typeof report.seismic_epicenter_raw === 'number') {
    const feature = epicenterFeaturesById.get(report.seismic_epicenter_raw);
    const centroid = feature && geometryCentroid(feature.geometry);
    if (centroid) [lon, lat] = centroid;
  }

  if (lon === undefined || lat === undefined) {
    // 座標が全く分からない場合のみ、従来通りEEWの対象地域(都道府県)の
    // 有無をフォールバックの手がかりにする
    const hasDomesticRegions =
      (Array.isArray(report.eew_forecast_regions_raw) && report.eew_forecast_regions_raw.length > 0) ||
      (Array.isArray(report.prefectures_raw) && report.prefectures_raw.length > 0);
    return !hasDomesticRegions;
  }

  const [jMinX, jMinY, jMaxX, jMaxY] = JAPAN_VICINITY_BOUNDS;
  return lon < jMinX || lon > jMaxX || lat < jMinY || lat > jMaxY;
}

// 海外/遠方の地震で日本の対象地域が無い場合に、震源とあわせてズームする
// 「日本本土がだいたい入る」範囲(北海道〜九州、離島は含まない大まかな枠)
const JAPAN_MAINLAND_OVERVIEW_BOUNDS = [129.0, 31.0, 146.0, 45.5];

function eewPrefectureCameraBounds(id, report) {
  if (id === 13) {
    const regions = ReportGeography.tokyoEewWeatherCodes(report.eew_forecast_regions_raw);
    const features = regions.map(code => weatherFeaturesByCode.get(code));
    if (features.length && features.every(Boolean)) return unionBounds(features.map(feature => geometryBounds(feature.geometry)));
  }
  const feature = prefectureFeaturesById.get(id);
  return feature ? mainLandBounds(feature.geometry) : null;
}

function buildEventFromReport(report) {
  const eewBoundsList = [];
  const geo = { hypocenter: null, tsunami: [], prefectures: [] };
  const boundsList = [];

  // 震源座標が直接わかる場合は最優先でそれを使う(震源に関する情報)
  const c = report.coordinates_of_hypocenter;
  if (c && (c.lat_d || c.lat_m || c.lat_s) && (c.lon_d || c.lon_m || c.lon_s)) {
    const lat = dmsToDecimal({ d: c.lat_d, m: c.lat_m, s: c.lat_s, negative: c.lat_ns === 1 });
    const lon = dmsToDecimal({ d: c.lon_d, m: c.lon_m, s: c.lon_s, negative: c.lon_ew === 1 });
    geo.hypocenter = { lon, lat, label: report.seismic_epicenter };
    boundsList.push([lon, lat, lon, lat]);
  } else if (typeof report.seismic_epicenter_raw === 'number') {
    // 緊急地震速報など、震央地名コードのみわかる場合は震央地名ポリゴンの中心を✕マーカーの位置に使う
    // (赤い塗りつぶし自体は下のeew_forecast_regionsで都道府県単位に行う)
    const feature = epicenterFeaturesById.get(report.seismic_epicenter_raw);
    if (feature) {
      const centroid = geometryCentroid(feature.geometry);
      if (centroid) {
        geo.hypocenter = { lon: centroid[0], lat: centroid[1], label: feature.properties.name };
        // 都道府県の塗りつぶし範囲だけでカメラを合わせると、震源が海上等で
        // その範囲の外にある場合に✕マークが画面外へ見切れてしまうため、
        // 震源座標もカメラ範囲の計算に含める
        boundsList.push([centroid[0], centroid[1], centroid[0], centroid[1]]);
      }
    }
  }

  // 緊急地震速報の対象地域(都道府県単位)を赤で塗りつぶす
  if (Array.isArray(report.eew_forecast_regions_raw) && report.eew_forecast_regions_raw.length) {
    const prefIds = new Set();
    for (const code of report.eew_forecast_regions_raw) {
      for (const id of EEW_REGION_TO_PREFECTURE_IDS[code] || []) prefIds.add(id);
    }
    for (const id of prefIds) {
      geo.prefectures.push({ id, color: '#ff2800', label: null, textColor: '#fff' });
      const bounds = eewPrefectureCameraBounds(id, report);
      if (bounds) { boundsList.push(bounds); eewBoundsList.push(bounds); }
    }
  }

  if (Array.isArray(report.tsunami_forecast_regions_raw) && report.tsunami_forecast_regions_raw.length) {
    const color = TSUNAMI_COLORS[report.tsunami_warning_code_raw] || TSUNAMI_DEFAULT_COLOR;
    for (const code of report.tsunami_forecast_regions_raw) {
      geo.tsunami.push({ code, color });
      const feature = tsunamiFeaturesByCode.get(code);
      if (feature) boundsList.push(geometryBounds(feature.geometry));
    }
  }

  if (Array.isArray(report.prefectures_raw) && report.prefectures_raw.length) {
    const intensityCodes = report.seismic_intensities_raw || [];
    report.prefectures_raw.forEach((id, i) => {
      const color = SEISMIC_INTENSITY_COLORS[intensityCodes[i]] || '#999999';
      const label = SEISMIC_INTENSITY_LABELS[intensityCodes[i]] || '?';
      const textColor = SEISMIC_INTENSITY_TEXT_COLORS[intensityCodes[i]] || '#111';
      geo.prefectures.push({ id, color, label, textColor });
      const feature = prefectureFeaturesById.get(id);
      if (feature) boundsList.push(mainLandBounds(feature.geometry));
    });
  }

  const isForeign = isForeignOrDistantEarthquake(report);
  if (isForeign && geo.hypocenter) {
    // 震源(震央マーク)は既にboundsListに入っているので、そこへ日本本土の
    // 概観範囲を合わせてunionし、震源だけでなく日本列島も画面に入るようにする
    boundsList.push(JAPAN_MAINLAND_OVERVIEW_BOUNDS);
  }

  const earthquakeFill = EarthquakeFill.fromReport(report, geo.prefectures);
  if (earthquakeFill.phase === 'eew') {
    if (eewBoundsList.length) earthquakeFill.cameraBounds = unionBounds(eewBoundsList);
    earthquakeFill.tokyoWeatherCodes = ReportGeography.tokyoEewWeatherCodes(report.eew_forecast_regions_raw);
  }
  if ([1, 3].includes(report.disaster_category_no)) geo.prefectures = earthquakeFill.prefectures;

  const tsunamiCoasts = report.disaster_category_no === 5
    ? (report.tsunami_forecast_regions_raw || []).map((code, i) => ({
      code,
      name: report.tsunami_forecast_regions?.[i],
      height: report.tsunami_heights?.[i],
      warningCode: report.tsunami_warning_code_raw,
      warningText: report.tsunami_warning_code?.replace(/：発表$/, ''),
      color: TSUNAMI_COLORS[report.tsunami_warning_code_raw] || TSUNAMI_DEFAULT_COLOR,
    })) : [];

  return {
    epicenterRaw: typeof report.seismic_epicenter_raw === 'number' ? report.seismic_epicenter_raw : null,
    pendingEpicenterCode: !geo.hypocenter && [1, 2, 3].includes(report.disaster_category_no)
      && typeof report.seismic_epicenter_raw === 'number' ? report.seismic_epicenter_raw : null,
    disasterCategoryNo: report.disaster_category_no,
    quakeFocusAt: Date.now() - Math.max(0, Number(report.replay_age_ms) || 0),
    occurrenceTime: report.occurrence_time_of_earthquake || null,
    isTestData: !!report.is_test_data,
    satelliteId: report.satellite_id,
    satellitePrn: report.satellite_prn,
    // 津波警報を目立たせるための専用バナー用の情報
    // (「なし」「解除」は警報中ではないのでバナー/点滅の対象外にする)
    tsunamiWarningText: report.tsunami_warning_code?.replace(/：発表$/, '') || null,
    tsunamiWarningActive: report.tsunami_warning_code_raw != null && ![1, 2].includes(report.tsunami_warning_code_raw),
    tsunamiWarningColor: TSUNAMI_COLORS[report.tsunami_warning_code_raw] || null,
    tsunamiCoasts,
    badgeText: report.disaster_category || report.type,
    badgeClass: 'report-badge ' + severityClass(report),
    // 見出しとバッジが同じ文言(災害種別名)になるため、バッジは非表示にする
    showBadges: false,
    headline: buildTitle(report),
    title: '',
    meta: `受信 ${nowTimeString()}`,
    rows: buildSummary(report),
    geo,
    earthquakeFill,
    expiresAt: Date.now() + ReportTtl.remainingTtlMsForReport(report),
    // 津波の続報で震源・震度の寿命を延長しない．
    earthquakeGeoExpiresAt: [1, 2, 3].includes(report.disaster_category_no)
      ? Date.now() + ReportTtl.remainingTtlMsForReport(report) : null,
    bounds: boundsList.length ? unionBounds(boundsList) : null,
    // 都道府県単位の塗りつぶしは、小さい県だと対象範囲(bbox対角線)が
    // 短く判定され、Lアラートの市区町村向けの上限(11)が誤って適用されて
    // 寄りすぎてしまうことがあるため、県の形が分かる程度の上限に固定する
    boundsMaxZoom: 7.5,
  };
}

// ==================================================
// 複数の通報を同時にアクティブ表示する仕組み
// (取消・警報解除など明示的な信号が来るまで表示し続け、
//  地図は現在アクティブなイベント全部が収まるようにズームアウト/フィットする)
// ==================================================
// 国土地理院ベクトルタイルが存在する下限(zoom4)より下は、
// fallback-landmassレイヤー(prefectures.geojsonによる境界線だけの簡易
// 表示)が肩代わりするため、この程度まで下げても真っ白にはならない。
// 広域プレビューでは地図の外側も見せ，元データの不足を確認する．
// スマホの横幅でも遠地の震源と日本が収まるまで引けるようにする．
const MAP_MIN_ZOOM = -2;

const DEFAULT_VIEW = { center: [135.7671, 35.6812], zoom: 4.15 };
const DEFAULT_VIEW_MOBILE = { center: [136.5, 35.5], zoom: 3.8 };

// デバイスロックモード(?device=拠点ID、kiosk設置向け)で、拠点に割り
// 当てられた地域が判明したら、アイドル時の既定表示をそこに固定する。
// map.cameraForBounds()はmapインスタンスが必要なため、初回のマップ生成
// (initMap内でgetDefaultView()を呼ぶ最初の1回)には間に合わず、そこだけ
// 一瞬全国表示になる。その後applyDeviceRegionLock()で即座に上書きする。
let lockedDefaultView = null; // {center, zoom} | null

function getDefaultView() {
  if (lockedDefaultView) return lockedDefaultView;
  return isMobileLayout() ? DEFAULT_VIEW_MOBILE : DEFAULT_VIEW;
}

let activeEvents = new Map();
let nextEventId = 1;
let reconcilingDisplay = false;
let voiceAnnouncer = null;
const displayStore = new DisplayEvents.EventStore({onChange: change => {
  reconcileDisplayEvents(change);
  voiceAnnouncer?.changed(change);
}});
function receiveDisplayEvent(report) {
  const build = part => applyTrainingLabel(part.type === 'QzssDcxJAlert'
    ? buildEventFromJAlert(part) : buildEventFromReport(part), part);
  const event = build(report);
  if (!isRelevantToTargetRegion(event)) return;
  displayStore.receive(report, build);
}
function reconcileDisplayEvents() {
  if (reconcilingDisplay) return;
  reconcilingDisplay = true;
  try {
    for (const [id, record] of [...activeEvents]) {
      if (record.displayManaged && !displayStore.events.has(id)) removeActiveEvent(id);
    }
    for (const state of displayStore.events.values()) {
      const data = {...state.presentation, displayManaged:true, displayEventId:state.id, displayKind:state.kind,
        receivedAt:state.receivedAt,firstReceivedAt:state.firstReceivedAt,lastReceivedAt:state.lastReceivedAt,
        phaseFirstReceivedAt:state.phaseFirstReceivedAt,expiresAt:state.expiresAt,status:state.status,
        quakeFocusAt:state.kind==='earthquake' ? state.phaseFirstReceivedAt : state.lastReceivedAt,
        meta:'受信 '+new Date(state.lastReceivedAt).toLocaleTimeString('ja-JP',{hour12:false}),
        earthquakeGeoExpiresAt:state.kind==='earthquake' ? state.expiresAt : null};
      if (data.earthquakeFill?.phase==='eew') data.earthquakeFill={...data.earthquakeFill,deadline:state.expiresAt};
      const existing=activeEvents.get(state.id);
      if (!existing) addActiveEvent(data,null);
      else {
        const oldGeo=existing.geo;
        const resolved = !data.geo.hypocenter && existing.pendingEpicenterCode === data.pendingEpicenterCode ? oldGeo.hypocenter : null;
        for(const marker of existing.markers.intensityBadges)marker.remove();
        Object.assign(existing,data,{updatedAt:state.lastReceivedAt,badges:[{text:data.badgeText,class:data.badgeClass}],
          geo:{...data.geo,hypocenter:data.geo.hypocenter || resolved}});
        existing.markers.intensityBadges=createIntensityBadgeMarkers(existing.geo.prefectures);
      }
    }
    syncActiveEventLayers();
    syncIntensityBadgeAnchors();
    renderEventsPanel();
    if (displayStore.events.size) {
      showQuakeLockView();
      const untilNext=displayViewCycle.nextAt-Date.now();
      schedulePatrolNext(Math.max(1,untilNext>0?Math.min(DisplayEvents.ROTATION_MS,untilNext):DisplayEvents.ROTATION_MS));
    } else {
      displayViewCycle.current=null;
      schedulePatrolNext(0);
    }
  } finally {reconcilingDisplay=false;}
}

function hasVisibleEewFill() {
  return [...activeEvents.values()].some((record) =>
    record.earthquakeFill?.phase === 'eew' && record.earthquakeFill.deadline > Date.now());
}

function isTsunamiRelatedRecord(record) {
  return [5, 6].includes(record.disasterCategoryNo)
    || !!record.geo?.tsunami?.length
    || String(record.jalertKey || record.lalertKey || '').startsWith('Tsunami|');
}

function isEarthquakeOrTsunamiRecord(record) {
  return [1, 2, 3].includes(record.disasterCategoryNo) || isTsunamiRelatedRecord(record);
}

function scheduleEewFillExpiry(record) {
  clearTimeout(record.eewFillTimer);
  record.eewFillTimer = null;
  if (record.displayManaged) return;
  const deadline = record.earthquakeFill?.deadline;
  if (!deadline) return;
  record.eewFillTimer = setTimeout(() => {
    if (!activeEvents.has(record.id)) return;
    record.earthquakeFill = EarthquakeFill.expire(record.earthquakeFill);
    record.geo.prefectures = record.earthquakeFill.prefectures;
    record.eewFillTimer = null;
    syncActiveEventLayers();
    updateWeatherDisplay();
    renderEventsPanel();
  }, Math.max(0, deadline - Date.now()));
}

function tsunamiSnapshotForEvent(eventData) {
  return {
    ...eventData,
    geo: { ...eventData.geo, hypocenter: null, prefectures: [] },
  };
}

// サーバーは津波情報を沿岸ごとに保存・再送する．同じ地震のカードへ
// 続報を統合するときも，別沿岸を消さず，同じ沿岸だけを更新する．
function mergeTsunamiCoasts(current, incoming) {
  const byCode = new Map();
  for (const coast of [...(current || []), ...(incoming || [])]) {
    if (coast?.code != null) byCode.set(coast.code, coast);
  }
  return [...byCode.values()];
}

function tsunamiRowsWithCoasts(rows, coasts) {
  const merged = new Map(rows || []);
  const names = [...new Set(coasts.map((coast) => coast.name).filter(Boolean))];
  const heights = [...new Set(coasts.map((coast) => coast.height).filter(Boolean))];
  if (names.length) merged.set('対象沿岸', summarizeList(names));
  if (heights.length) merged.set('津波の高さ', summarizeList(heights));
  return [...merged.entries()];
}

// 2つの範囲がおおむね近い(重なる、またはmarginDeg度以内)かどうか。
// 手がかり(震央コード/発生時刻)を持たない通報(津波警報など)を
// 「同じ地震の続報」として統合してよいかの目安に使う。
function boundsAreNear(a, b, marginDeg = 3) {
  return !(
    a[2] + marginDeg < b[0] ||
    b[2] + marginDeg < a[0] ||
    a[3] + marginDeg < b[1] ||
    b[3] + marginDeg < a[1]
  );
}

// 新しく届いた通報(report/eventData)が、既にアクティブな
// どのイベントと「同一の地震」とみなせるかを探す。
// - 発生時刻(occurrence_time_of_earthquake)が両方にあれば時刻の一致で，欠ける場合は
//   震央コード(seismic_epicenter_raw)の一致で同一の地震として扱う(同一震央でも
//   発生時刻が違えば別の地震。サーバーのreport-state.jsと同じ規則。緊急地震速報→震源→震度と続報が来ても
//   カードを増やさず1枚に統合するため)
// - どちらの手がかりも無い通報(津波警報など)は、直近5分以内に更新された、
//   地理的に近いイベントがあればそこに統合する。手がかりもなく近くもなければ
//   別の地震・別の情報として新しいカードにする(離れた地域の別の地震を誤って上書きしないため)
// record(activeEventsの要素)や {epicenterRaw, occurrenceTime} 同士が同一の地震か
function sameEarthquakeRecord(a, b) {
  return EarthquakeIdentity.sameEarthquake(
    { epicenter: a.epicenterRaw, time: a.occurrenceTime },
    { epicenter: b.epicenterRaw, time: b.occurrenceTime },
    { allowUnknown: true }
  );
}
function reportEarthquakeRecord(report) {
  return {
    epicenterRaw: typeof report.seismic_epicenter_raw === 'number' ? report.seismic_epicenter_raw : null,
    occurrenceTime: report.occurrence_time_of_earthquake || null,
  };
}

function findMatchingGroup(report, eventData) {
  const epicenterRaw = typeof report.seismic_epicenter_raw === 'number' ? report.seismic_epicenter_raw : null;
  const occurrenceTime = report.occurrence_time_of_earthquake || null;

  if (epicenterRaw != null || occurrenceTime != null) {
    for (const record of activeEvents.values()) {
      if (record.isTransientNotice) continue; // 取消・解除などの短時間通知カードには統合しない
      if (!!record.isTestData !== !!eventData.isTestData || !!record.isTraining !== !!eventData.isTraining) continue;
      if (sameEarthquakeRecord(record, { epicenterRaw, occurrenceTime })) return record;
    }
    return null;
  }

  // Lアラート/Jアラートは「災害種別+対象地域」のキー(lalertKey/jalertKey)で
  // 同一アラートかどうかを判定できる。同じ内容が配信終了条件を満たすまで
  // 数分おきに繰り返し配信される仕様のため、下のRECENT_MS(5分)による
  // 「直近・近い範囲」フォールバックだけに頼ると、再送の間隔が5分を
  // 超えた場合に同じアラートなのに別カードとして重複作成されてしまう
  // (実機で確認: 12時間有効なLアラート訓練放送が数分間隔で再送され、
  // 一部だけ統合されず複数カード化していた)
  if (eventData.lalertKey || eventData.jalertKey || eventData.floodRiverKey || eventData.volcanoKey) {
    for (const record of activeEvents.values()) {
      if (record.isTransientNotice) continue;
      if (!!record.isTestData !== !!eventData.isTestData || !!record.isTraining !== !!eventData.isTraining) continue;
      if (eventData.lalertKey && record.lalertKey === eventData.lalertKey) return record;
      if (eventData.jalertKey && record.jalertKey === eventData.jalertKey) return record;
      if (eventData.floodRiverKey && record.floodRiverKey === eventData.floodRiverKey) return record;
      if (eventData.volcanoKey && record.volcanoKey === eventData.volcanoKey) return record;
    }
    return null;
  }

  const RECENT_MS = 5 * 60 * 1000;
  const now = Date.now();
  let best = null;
  for (const record of activeEvents.values()) {
    // 取消・解除・デコードエラーなどの短時間通知カード(isTransientNotice)は
    // 「地震グループ」ではないため統合先にしない。以前これが原因で、
    // EEW取消の直後に届いた津波警報が「取消」通知カードへ統合されて
    // しまい、通知カードの自動消滅タイマー(10秒)と一緒に津波警報の
    // 表示ごと消えるという重大なバグがあった。
    // (以前はこの判定にttlMsの有無を使っていたが、通常の地震・津波
    // イベントにも安全策としてttlMsを持たせるようになったため、
    // 「短時間通知カードかどうか」を表す専用フラグに切り出した)
    if (record.isTransientNotice) continue;
    if (!!record.isTestData !== !!eventData.isTestData || !!record.isTraining !== !!eventData.isTraining) continue;
    if (now - record.updatedAt > RECENT_MS) continue;
    if (eventData.bounds && record.bounds && !boundsAreNear(eventData.bounds, record.bounds)) continue;
    if (!best || record.updatedAt > best.updatedAt) best = record;
  }
  return best;
}

// 同梱のMapLibreではズーム0未満で震源シンボルが表示されないため，
// その画角に限り同じアイコンをDOMマーカーで表示する．
let visibleEpicenters = [];
const wideViewEpicenterMarkers = new Map();
function syncWideViewEpicenterMarkers() {
  const features = map.getZoom() < 0 ? visibleEpicenters : [];
  const ids = new Set();
  for (const { geometry, properties } of features) {
    const id = properties.recordId;
    ids.add(id);
    let marker = wideViewEpicenterMarkers.get(id);
    if (!marker) {
      const image = makeEpicenterCrossImage();
      const icon = document.createElement('canvas');
      icon.className = 'wide-view-epicenter';
      icon.width = image.width;
      icon.height = image.height;
      icon.style.width = `${image.width / 2}px`;
      icon.style.height = `${image.height / 2}px`;
      icon.style.pointerEvents = 'none';
      icon.setAttribute('aria-hidden', 'true');
      icon.getContext('2d').putImageData(image, 0, 0);
      marker = new maplibregl.Marker({ element: icon }).setLngLat(geometry.coordinates).addTo(map);
      wideViewEpicenterMarkers.set(id, marker);
    } else {
      marker.setLngLat(geometry.coordinates);
    }
  }
  for (const [id, marker] of wideViewEpicenterMarkers) {
    if (ids.has(id)) continue;
    marker.remove();
    wideViewEpicenterMarkers.delete(id);
  }
}

// アクティブな全イベントの震源(✕)を、GLシンボルレイヤー(epicenters)へ反映する。
// icon-allow-overlap / icon-ignore-placement を付けているため、複数の震源が
// 重なっても間引かず全部描画され、かつGL描画なのでズームでズレない。
function updateEpicenterLayer() {
  if (!map || !map.getSource('epicenters')) return;
  const features = [];
  const focusedRecords = quakeLockRecords();
  const visibleIds = new Set(focusedRecords.map(r => r.id));
  for (const record of activeEvents.values()) {
    if (visibleIds.size && !visibleIds.has(record.id)) continue;
    const h = record.geo && record.geo.hypocenter;
    if (h && Number.isFinite(h.lon) && Number.isFinite(h.lat)) {
      features.push({
        type: 'Feature',
        properties: { recordId: record.id },
        geometry: { type: 'Point', coordinates: [h.lon, h.lat] },
      });
    }
  }
  if (!IS_NATIVE_RENDERER) {
    visibleEpicenters = features;
    syncWideViewEpicenterMarkers();
  }
  const source = map.getSource('epicenters');
  MapSourceCache.setDataIfChanged(source, JSON.stringify(features), { type: 'FeatureCollection', features });
}

const prefectureAnchorCache = new WeakMap();
function prefectureMarkerAnchor(geometry) {
  if (prefectureAnchorCache.has(geometry)) return prefectureAnchorCache.get(geometry);
  const bounds = mainLandBounds(geometry);
  const polygons = geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates;
  const rings = polygons.find(coordinates => geometryBounds({ type: 'Polygon', coordinates })
    .every((value, i) => value === bounds[i]));
  const land = { type: 'Polygon', coordinates: rings || polygons[0] };
  const center = [(bounds[0] + bounds[2]) / 2, (bounds[1] + bounds[3]) / 2];
  let point = [geometryCentroid(land), center].find(p => p && pointInPolygonGeometry(p, land));
  // 凹形や穴のある地形では，走査線と陸地の交差区間の中央を使う．
  if (!point) {
    let best = null;
    for (let i = 1; i < 20; i++) {
      const y = bounds[1] + (bounds[3] - bounds[1]) * i / 20;
      const xs = [];
      for (const ring of land.coordinates) for (let j = 0, k = ring.length - 1; j < ring.length; k = j++) {
        const a = ring[k], b = ring[j];
        if ((a[1] > y) !== (b[1] > y)) xs.push(a[0] + (y-a[1])*(b[0]-a[0])/(b[1]-a[1]));
      }
      xs.sort((a,b) => a-b);
      for (let j = 0; j + 1 < xs.length; j++) {
        const candidate = [(xs[j] + xs[j+1])/2, y], width = xs[j+1]-xs[j];
        if (width > 0 && pointInPolygonGeometry(candidate, land) && (!best || width > best.width)) best = { point: candidate, width };
      }
    }
    point = best?.point || land.coordinates[0][0];
  }
  prefectureAnchorCache.set(geometry, point);
  return point;
}

function createIntensityBadgeMarkers(prefectures) {
  const markers = [];
  const scale = intensityBadgeScaleForZoom(map.getZoom());
  for (const p of prefectures) {
    if (!p.label) continue; // Jアラート(震度のような段階なし)はバッジを付けない
    const feature = prefectureFeaturesById.get(p.id);
    if (!feature) continue;
    const centroid = prefectureMarkerAnchor(feature.geometry);
    if (!centroid) continue;
    const marker = new MapMarker({ element: createIntensityBadgeElement(p.label, p.color, p.textColor), anchor: 'center' })
      .setLngLat(centroid)
      .addTo(map);
    applyIntensityBadgeScale(marker, scale);
    // ズーム倍率に関係なく，同じ都道府県の基準座標へ固定する．
    marker.__basePos = centroid;
    marker.__prefectureId = p.id;
    markers.push(marker);
  }
  return markers;
}

// 震度バッジは都道府県の基準座標に固定する．
// 重なり回避で画面座標を押しのけてから緯度経度へ戻すと，ズーム中に
// 押しのけ量まで拡大され，ズーム終了時には別の位置へ跳ねてしまう．
// 同じ県に複数の地震の震度が残っている場合，最新の受信情報だけを表示する．
// 古いマーカーは保持し，最新イベントが消えたら次の再配置で復帰させる．
function latestIntensityBadgeMarkers(records) {
  const latestByPrefecture = new Map();
  for (const record of records) {
    for (const marker of record.markers.intensityBadges) {
      const id = marker.__prefectureId;
      if (id == null) continue;
      const previous = latestByPrefecture.get(id);
      if (!previous || (record.updatedAt || 0) >= previous.updatedAt) {
        latestByPrefecture.set(id, { marker, updatedAt: record.updatedAt || 0 });
      }
    }
  }
  return new Set([...latestByPrefecture.values()].map(({ marker }) => marker));
}

function syncIntensityBadgeAnchors() {
  if (!map) return;
  const focusedRecords = quakeLockRecords();
  const visibleBadges = latestIntensityBadgeMarkers(focusedRecords.length ? focusedRecords : activeEvents.values());
  for (const record of activeEvents.values()) {
    for (const marker of record.markers.intensityBadges) {
      marker.getElement().style.display = visibleBadges.has(marker) ? '' : 'none';
      if (marker.__basePos) marker.setLngLat(marker.__basePos);
    }
  }
}

// 警報対象地域の塗りつぶしを先に見せてから、少し遅れてカメラをズーム
// させるまでの間隔(ミリ秒)。0にすると従来通り同時になる
const CAMERA_ZOOM_DELAY_MS = 400;

// 統合カードは絶対期限を比較する．残り時間の最大値を毎回数え直さない．
function scheduleActiveEventExpiry(record, eventData, ttlMs) {
  clearTimeout(record.timer);
  if (record.displayManaged) { record.expiresAt = eventData.expiresAt; record.timer = null; return; }
  if (ttlMs != null) {
    const incomingDeadline = eventData.expiresAt ?? Date.now() + ttlMs;
    record.expiresAt = Math.max(record.expiresAt || 0, incomingDeadline);
  }
  record.timer = record.expiresAt != null
    ? setTimeout(() => removeActiveEvent(record.id), Math.max(0, record.expiresAt - Date.now())) : null;
}

// 震源と震度は津波から独立して失効する．津波のカード・沿岸線は保持する．
function scheduleEarthquakeGeoExpiry(record) {
  clearTimeout(record.earthquakeGeoTimer);
  record.earthquakeGeoTimer = null;
  if (record.displayManaged || record.earthquakeGeoExpiresAt == null) return;
  const expire = () => {
    if (!activeEvents.has(record.id)) return;
    record.geo.hypocenter = null;
    record.geo.prefectures = [];
    record.earthquakeFill = null;
    clearTimeout(record.eewFillTimer);
    for (const marker of record.markers.intensityBadges) marker.remove();
    record.markers.intensityBadges = [];
    record.earthquakeGeoTimer = null;
    syncActiveEventLayers();
    syncIntensityBadgeAnchors();
    renderEventsPanel();
  };
  const remaining = record.earthquakeGeoExpiresAt - Date.now();
  if (remaining <= 0) expire();
  else record.earthquakeGeoTimer = setTimeout(expire, remaining);
}

// ttlMsがnullの通知は明示的な解除まで保持する．0は期限切れを意味する．
function addActiveEvent(eventData, ttlMs = null) {
  const id = eventData.displayEventId ?? nextEventId++;
  const record = {
    id,
    ...eventData,
    badges: [{ text: eventData.badgeText, class: eventData.badgeClass }],
    epicenterRaw: eventData.epicenterRaw ?? null,
    occurrenceTime: eventData.occurrenceTime ?? null,
    updatedAt: Date.now(),
    ttlMs,
    markers: { hypocenter: null, hypocenterLabel: null, intensityBadges: [] },
  };

  if (eventData.disasterCategoryNo === 5) record.tsunamiSnapshot = tsunamiSnapshotForEvent(eventData);

  scheduleActiveEventExpiry(record, eventData, ttlMs);
  activeEvents.set(id, record);
  scheduleEewFillExpiry(record);
  scheduleEarthquakeGeoExpiry(record);
  // 地震・津波・Jアラート・Lアラート等が発生した場合、地図はそちらに
  // ズームするため、それまで気象警報の巡回で表示していた地域の
  // カード/輪郭強調は(カメラが実際にはもうそこを見ていないので)消す
  if (currentPatrolCode !== null || currentPatrolTrainingId !== null) {
    currentPatrolCode = null;
    currentPatrolTrainingId = null;
    updateFocusOutline();
  }
  // 表示の優先順位: 1.警報対象地域の塗りつぶし(最優先、一目で範囲が
  // 分かる) 2.震源(✕)・震度バッジのマーカー 3.カメラズーム(最後、
  // 遅延させて色を見せてから動かす)。マーカー生成(DOM要素の作成・
  // マップへの追加)は塗りより後にすることで、色が先に画面へ反映される
  syncActiveEventLayers(); // この中で updateEpicenterLayer() が震源✕を描画する
  record.markers.intensityBadges = createIntensityBadgeMarkers(record.geo.prefectures);
  syncIntensityBadgeAnchors(); // 対象県の基準位置と最新の震度表示を同期する．
  // 塗りつぶしの反映とカメラのズーム移動を同じフレームで同時に行うと、
  // 色が付いた瞬間が見えないまま(既にズームが始まった状態で)表示されて
  // しまうため、一度そのままの画面で色を見せてから少し遅れてズームする
  // updateCameraForActiveEventsはfocusedEventIds(パネルにどれを表示
  // するか)もここで決めるため、ズームを遅延させた分パネル表示も
  // 遅延後のコールバック内で改めて更新する(遅延前に呼ぶと
  // focusedEventIdsがまだ更新されておらず、パネルが空のまま表示
  // されてしまう)
  requestAnimationFrame(() => setTimeout(() => {
    // 訓練放送も受信直後は対象地域へ寄せ，その後は通常の巡回に戻す．
    interruptPatrolForNewEvent(record.id);
  }, CAMERA_ZOOM_DELAY_MS));
}

// 既にアクティブな同一地震のイベントに、新しい通報の内容を統合する
// (震源位置の更新で✕マーカーが重複しないよう差し替え、都道府県の
//  塗りつぶし・詳細項目は最新の内容で上書きしつつ足りないものは追加する)
// newTtlMs: 今回の通報自体が本来持つべき安全策TTL。例えば震度速報
// (15分)のカードに津波警報(24時間)が統合された場合、より長い方を
// 採用する(短い方に引きずられて津波警報ごと早期に消えないようにする)
function mergeIntoActiveEvent(record, eventData, report, newTtlMs = null) {
  clearTimeout(record.timer);
  // 震度電文にはMが無い．同じ地震として照合済みの速報・震源情報に
  // Mがあれば，元の情報種別を添えて震度パネルに引き継ぐ．
  const priorCategoryNo = record.disasterCategoryNo;
  const priorMagnitude = (record.rows || []).find(([key, value]) => key === 'マグニチュード' && /^M\d/.test(String(value)));
  if (report.disaster_category_no === 3 && !report.magnitude && priorMagnitude) {
    const source = priorCategoryNo === 1 ? '緊急地震速報の推定値' : '震源情報';
    const magnitudeText = priorCategoryNo === 3 ? priorMagnitude[1]
      : `${priorMagnitude[1].replace(/（.*）$/, '')}（${source}）`;
    eventData.rows = eventData.rows.map(([key, value]) => key === 'マグニチュード'
      ? [key, magnitudeText] : [key, value]);
  }
  if (newTtlMs != null) record.ttlMs = newTtlMs;
  if (eventData.earthquakeGeoExpiresAt != null) {
    record.earthquakeGeoExpiresAt = Math.max(record.earthquakeGeoExpiresAt || 0, eventData.earthquakeGeoExpiresAt);
  }

  // 表示の優先順位: 1.警報対象地域の塗りつぶし 2.震源・震度バッジの
  // マーカー 3.カメラズーム。まずマーカーに関わるデータだけ更新し
  // (DOM操作はまだしない)、塗りつぶし(syncActiveEventLayers)を
  // 先に反映してから、その後でマーカーのDOM要素を作り直す
  const hypocenterChanged = !!eventData.geo.hypocenter;
  if (hypocenterChanged) {
    record.geo.hypocenter = eventData.geo.hypocenter;
    record.pendingEpicenterCode = null;
  } else if (!record.geo.hypocenter && eventData.pendingEpicenterCode != null) {
    record.pendingEpicenterCode = eventData.pendingEpicenterCode;
  }

  // 都道府県の塗りつぶしは「統合」ではなく「置き換え」にする。
  // 例えば緊急地震速報(予報区ベースの広い赤塗り)のあとに震度速報
  // (実際に観測された震度)が来た場合、震度速報の対象外の県にまで
  // 赤塗りが残り続けるのを防ぐため、新しい情報を持つ通報が来たら
  // 都道府県リストはその内容で丸ごと置き換える(情報を持たない
  // 通報、例えば震源に関する情報は何もしない=前の表示を維持する)
  let prefecturesChanged = !!eventData.geo.prefectures.length;
  if ([1, 3].includes(report.disaster_category_no)) {
    record.earthquakeFill = EarthquakeFill.merge(record.earthquakeFill, eventData.earthquakeFill);
    record.geo.prefectures = record.earthquakeFill.prefectures;
    prefecturesChanged = true; // 震度の対象県が空でも赤塗りを全解除する
    scheduleEewFillExpiry(record);
  } else if (report.disaster_category_no === 2) {
    record.earthquakeFill = eventData.earthquakeFill;
    record.geo.prefectures = eventData.geo.prefectures;
    prefecturesChanged = true;
    scheduleEewFillExpiry(record);
  } else if (prefecturesChanged) record.geo.prefectures = eventData.geo.prefectures;

  let mergedTsunamiCoasts = null;
  if (report.disaster_category_no === 5 && eventData.tsunamiCoasts?.length) {
    mergedTsunamiCoasts = mergeTsunamiCoasts(record.tsunamiCoasts, eventData.tsunamiCoasts);
    record.tsunamiCoasts = mergedTsunamiCoasts;
    record.geo.tsunami = mergedTsunamiCoasts.map(({ code, color }) => ({ code, color }));
    const snapshotRows = tsunamiRowsWithCoasts(eventData.rows, mergedTsunamiCoasts);
    const oldBounds = record.tsunamiSnapshot?.bounds;
    record.tsunamiSnapshot = tsunamiSnapshotForEvent({
      ...eventData,
      tsunamiCoasts: mergedTsunamiCoasts,
      rows: snapshotRows,
      geo: { ...eventData.geo, tsunami: record.geo.tsunami },
      bounds: oldBounds && eventData.bounds ? unionBounds([oldBounds, eventData.bounds]) : (eventData.bounds || oldBounds),
    });
  } else if (eventData.geo.tsunami.length) {
    record.geo.tsunami = eventData.geo.tsunami;
  }

  if (eventData.geo.floodRivers && eventData.geo.floodRivers.length) {
    record.geo.floodRivers = eventData.geo.floodRivers;
  }

  if (eventData.tsunamiWarningText) {
    record.tsunamiWarningText = eventData.tsunamiWarningText;
    record.tsunamiWarningActive = eventData.tsunamiWarningActive;
    record.tsunamiWarningColor = eventData.tsunamiWarningColor;
  }

  record.bounds = record.bounds && eventData.bounds
    ? unionBounds([record.bounds, eventData.bounds])
    : (eventData.bounds || record.bounds);

  // 通報の種類ごとのバッジ(緊急地震速報/震源/震度/津波)を統合する。
  if ([1, 2, 3].includes(report.disaster_category_no)) {
    if ([1, 2, 3].includes(record.disasterCategoryNo) && report.disaster_category_no > record.disasterCategoryNo) {
      record.badges = record.badges.filter(b => !['緊急地震速報', '震源情報', '震度情報', '震源', '震度'].includes(b.text));
      record.rows = record.tsunamiSnapshot?.rows ? [...record.tsunamiSnapshot.rows] : [];
    }
    record.disasterCategoryNo = report.disaster_category_no;
  }
  // 同じ種類の続報が来た場合は内容を更新し、新しい種類なら追加する
  const badgeIdx = record.badges.findIndex((b) => b.text === eventData.badgeText);
  if (badgeIdx >= 0) record.badges[badgeIdx] = { text: eventData.badgeText, class: eventData.badgeClass };
  else record.badges.push({ text: eventData.badgeText, class: eventData.badgeClass });

  // 詳細項目(rows)を統合。同じ項目名は最新の値で上書きし、新しい項目は追加する
  const rowsMap = new Map(record.rows);
  for (const [k, v] of eventData.rows) rowsMap.set(k, v);
  if (mergedTsunamiCoasts) {
    for (const [k, v] of tsunamiRowsWithCoasts([], mergedTsunamiCoasts)) rowsMap.set(k, v);
  }
  record.rows = [...rowsMap.entries()];

  record.title = eventData.title;
  record.headline = eventData.headline;
  if (mergedTsunamiCoasts) {
    const priority = (coast) => [4, 5].includes(coast.warningCode) ? 3 : coast.warningCode === 3 ? 2 : 1;
    const strongest = mergedTsunamiCoasts.reduce((best, coast) => priority(coast) > priority(best) ? coast : best);
    record.headline = strongest.warningText || record.headline;
    record.tsunamiWarningText = strongest.warningText || record.tsunamiWarningText;
    record.tsunamiWarningColor = strongest.color;
  }
  record.showBadges = eventData.showBadges;
  record.message = eventData.message;
  record.meta = eventData.meta;
  record.satelliteId = eventData.satelliteId;
  record.satellitePrn = eventData.satellitePrn;
  record.isTestData = record.isTestData || eventData.isTestData;
  record.isTraining = record.isTraining || eventData.isTraining;
  if (isEarthquakeOrTsunamiRecord(record)) record.quakeFocusAt = eventData.quakeFocusAt || Date.now();
  if (typeof report.seismic_epicenter_raw === 'number') record.epicenterRaw = report.seismic_epicenter_raw;
  if (report.occurrence_time_of_earthquake) record.occurrenceTime = report.occurrence_time_of_earthquake;
  record.updatedAt = Date.now();

  scheduleActiveEventExpiry(record, eventData, newTtlMs);
  scheduleEarthquakeGeoExpiry(record);
  syncActiveEventLayers(); // 震源✕はこの中の updateEpicenterLayer() で最新化される
  updateWeatherDisplay();
  // 塗りつぶしを反映した後で、変化があった分だけ震度バッジ(DOM)を作り直す
  if (prefecturesChanged) {
    for (const marker of record.markers.intensityBadges) marker.remove();
    record.markers.intensityBadges = createIntensityBadgeMarkers(record.geo.prefectures);
  }
  syncIntensityBadgeAnchors(); // 続報で対象県が変わった場合も，基準位置を維持する．
  // 更新された(続報が来た)イベントも「新しく発表された方」として扱い、
  // そちらを優先してズームする(気象警報の巡回フォーカスは解除する)
  if (currentPatrolCode !== null || currentPatrolTrainingId !== null) {
    currentPatrolCode = null;
    currentPatrolTrainingId = null;
    updateFocusOutline();
  }
  // updateCameraForActiveEventsはfocusedEventIds(パネルにどれを表示
  // するか)もここで決めるため、ズームを遅延させた分パネル表示も
  // 遅延後のコールバック内で改めて更新する(遅延前に呼ぶと
  // focusedEventIdsがまだ更新されておらず、パネルが空のまま表示
  // されてしまう)
  requestAnimationFrame(() => setTimeout(() => {
    // 続報でも訓練対象地域へ寄せ，表示後は通常の巡回に戻す．
    interruptPatrolForNewEvent(record.id);
  }, CAMERA_ZOOM_DELAY_MS));
}

function removeActiveEvent(id) {
  if (typeof displayStore !== 'undefined' && !reconcilingDisplay && displayStore.events.has(id)) {
    displayStore.remove(id);
    return;
  }
  const record = activeEvents.get(id);
  if (!record) return;
  clearTimeout(record.eewFillTimer);
  clearTimeout(record.earthquakeGeoTimer);
  clearTimeout(record.timer);
  for (const marker of record.markers.intensityBadges) marker.remove();
  activeEvents.delete(id);
  syncActiveEventLayers(); // 削除後に updateEpicenterLayer() が震源✕からも取り除く
  updateWeatherDisplay(); // EEW終了時に一時的に隠していた気象警報を戻す
  syncIntensityBadgeAnchors(); // 古い震度バッジの表示状態を更新する．
  // 巡回が今まさにこのイベントを表示していた場合は、次の巡回の順番を
  // 待たずすぐ次の対象へ進める(気象警報のremovedFocusedRegionと同じ
  // 考え方)。
  // 地震・津波ロック対象のイベントが消えた場合は専用の後処理をする:
  // 他にも該当イベントが残っていれば合成ビューを更新し直し、これが
  // 最後の1件だった場合はロックが解けるので、次の巡回の順番を待たず
  // すぐ通常の巡回に戻す(patrolStep側のisQuakeLockActive()ガードだけに
  // 任せると、最大PATROL_DWELL_MS(40秒)気づかないまま止まって見える)
  if (QUAKE_LOCK_CATEGORY_NOS.has(record.disasterCategoryNo)) {
    if (isQuakeLockActive()) {
      showQuakeLockView();
    } else {
      currentPatrolEventId = null;
      schedulePatrolNext(0);
    }
  } else if (currentPatrolEventId === id) {
    currentPatrolEventId = null;
    schedulePatrolNext(0);
  } else if (!isInitialLoad && currentPatrolCode === null && currentPatrolTrainingId === null && currentPatrolEventId === null) {
    // 何を優先すべきか特に無い(消えた側なので)。残っている中で直近の
    // ものを見せるか、何も残っていなければ通常の待機表示に戻す。
    // ただし気象警報/訓練放送/本物のイベントの巡回・割り込みがカメラを
    // 持っている間は横取りしない(巡回が終われば patrolStep が復帰させる)。
    // 初回読み込み中は、地震・津波以外でカメラを動かさない抑制と揃える
    updateCameraForActiveEvents(null);
  }
  renderEventsPanel();
}

// WebSocket接続(再接続含む)のたびに呼ぶ。サーバーは接続直後に
// 「現在アクティブな」通報一覧を送り直してくれるが、それだけでは
// 取消(キャンセル)によってサーバー側では既に消えている通報が、
// クライアント側にはそのまま残り続けてしまう(取消メッセージ自体は
// 再送されないため)。再接続のたびにローカル状態を一旦空にし、
// サーバーから届く内容だけで組み直すことで、複数端末間の表示が
// 常に一致するようにする。
function clearAllActiveEvents() {
  lalertManager.clear();
  if (typeof displayStore !== 'undefined') displayStore.clear();
  for (const id of [...activeEvents.keys()]) removeActiveEvent(id);
  for (const site of weatherSites.values()) clearTimeout(site.timer);
  for (const record of otherReports.values()) clearTimeout(record.timer);
  weatherSites.clear();
  otherReports.clear();
  deferredGeoReports.clear();
  syncActiveEventLayers();
  currentPatrolCode = null;
  currentPatrolTrainingId = null;
  currentPatrolEventId = null;
  patrolIndex = 0;
  updateWeatherDisplay();
  updateFocusOutline();
  renderEventsPanel();
}

// 津波警報が出ている間、沿岸ラインを点滅させて目立たせる
// (パネルのバナー自体は点滅させない、常時表示のみ)
let tsunamiBlinkTimer = null;

function applyTsunamiBlinkVisual(visible) {
  if (map && map.getLayer('tsunami-line')) {
    map.setPaintProperty('tsunami-line', 'line-opacity', visible ? 1 : 0.25);
  }
}

function startTsunamiBlink() {
  if (tsunamiBlinkTimer) return; // 既に点滅中
  let visible = true;
  applyTsunamiBlinkVisual(true);
  tsunamiBlinkTimer = setInterval(() => {
    visible = !visible;
    applyTsunamiBlinkVisual(visible);
  }, 450);
}
function stopTsunamiBlink() {
  if (!tsunamiBlinkTimer) return;
  clearInterval(tsunamiBlinkTimer);
  tsunamiBlinkTimer = null;
  applyTsunamiBlinkVisual(true);
}

// アクティブな全イベントを合算して、レイヤーのフィルタ/色と
// ズーム範囲(併記表示のためのズームアウト)を再計算する
// レイヤーの塗り/フィルタだけを更新する(カメラは動かさない)。
// 「同時に複数箇所が発表されていても、新しく発表された方を優先して
// ズーム表示する」ため、カメラ移動は呼び出し側(addActiveEvent等)が
// updateCameraForActiveEvents で個別に指示する形にしている。
// Map.set()で同じidを2回書き込むと、深刻度に関わらず単に「後から処理
// された方」の色で上書きされてしまう(例: 緊急地震速報で塗られた東京都に、
// 後からその都道府県を含むJアラートが来ると、たとえ緊急地震速報の方が
// 深刻度が高くても、Jアラート側の色に置き換わって見えていた=「色が
// 重なって(意図しない方が)勝ってしまう」不具合)。既存の値より深刻度が
// 低い場合は上書きしない、というガード付きのsetを使う
function setIfMoreSevere(map, key, color, rank) {
  const existing = map.get(key);
  if (!existing || rank >= existing.rank) map.set(key, { color, rank });
}

// 巡回がどこにもズームしていない(日本全体表示・idle)かどうか。
// この間は「今どこを見せているか」の制約が無いぶん、通常は全アクティブ
// イベントの塗りが一気に画面内に収まってしまう(ラズパイのクラッシュ
// 原因、returnToWholeJapanSafely参照)。巡回でどこかに寄っている間は
// 元々そこしかカメラに映らないため、重いポリゴン塗りを維持していても
// 実害は無い(画面外は実質レンダリングされない)
function isPatrolIdle() {
  return currentPatrolCode === null && currentPatrolTrainingId === null && currentPatrolEventId === null;
}

// 非力なラズパイ実機での表示かどうか。ローカルオフラインkiosk
// (IS_LOCAL_KIOSK)に加えて、Cloud Run経由でも拠点キオスクは
// ?device=<拠点ID>付きURLでアクセスする(LOCKED_DEVICE_ID参照)ため、
// どちらか一方でもラズパイ実機とみなす。それ以外(?deviceの付かない
// eq.shum10.comへの通常のブラウザアクセス=Web版)はPCやスマホなので、
// 軽量マーカーへの切り替えは行わずポリゴン表示を維持してよい
function isKioskDisplay() {
  return IS_LOCAL_KIOSK || !!LOCKED_DEVICE_ID;
}

// 軽量アイドル表示(日本全体表示中，重い全国ポリゴンを最大MAX_IDLE_OVERVIEW_MARKERS
// 個のマーカーへ置き換える)は，端末判定ではなく明示設定で切り替える．
//   URLに ?lightweight=1 (有効) / ?lightweight=0 (無効) を付けると，その値を
//   localStorage(qzss.lightweightIdle)へ保存して次回以降も使う．
//   設定が無ければ無効(=Web版・キオスクとも従来どおり全ポリゴンを描画)．
// 採否(既定を有効にするか)はPi実機のベンチマークで決める(PERFORMANCE_REPORT.md
// 「Pi向け軽量描画の実機ベンチマーク手順」参照)．推測では既定を変えない．
// 外観差: 有効時は日本全体表示の間だけポリゴン塗りが小さな色付きマーカーになる
// (ズームインすると通常のポリゴン表示に戻る)．
function readLightweightIdleSetting() {
  try {
    const q = new URLSearchParams(location.search).get('lightweight');
    if (q === '1' || q === '0') {
      try { localStorage.setItem('qzss.lightweightIdle', q); } catch (e) { /* 保存できなくても今回は有効 */ }
      return q === '1';
    }
    return localStorage.getItem('qzss.lightweightIdle') === '1';
  } catch (e) {
    return false;
  }
}
const LIGHTWEIGHT_IDLE_ENABLED = readLightweightIdleSetting();
function shouldUseLightweightIdleView() {
  return LIGHTWEIGHT_IDLE_ENABLED;
}

// 日本全体表示(idle)の間は、都道府県・市区町村・河川等の重いポリゴン
// 塗りを全部やめて、代わりにこの軽量マーカー(DOM要素のピンだけなので
// MapLibreにポリゴンをラスタライズさせるより遥かに軽い)で「だいたいの
// 場所と深刻度」だけ示す。同時にアクティブな警報が多い日でもマーカーの
// 数を絞ることで、ラズパイでもクラッシュしにくくする
const MAX_IDLE_OVERVIEW_MARKERS = 12; // 上限を変えて比較する場合はここを書き換える(ベンチマーク手順参照)
let idleOverviewMarkers = [];
let idleOverviewOmittedCount = 0;

function clearIdleOverviewMarkers() {
  idleMarkerBuildToken++; // 分割生成が進行中なら次のフレームで自然に止まる
  for (const m of idleOverviewMarkers) m.remove();
  idleOverviewMarkers = [];
}

function createOverviewDotElement(color) {
  const el = document.createElement('div');
  el.style.width = '14px';
  el.style.height = '14px';
  el.style.borderRadius = '50%';
  el.style.background = color;
  el.style.border = '2px solid rgba(255,255,255,0.9)';
  el.style.boxShadow = '0 0 4px rgba(0,0,0,0.6)';
  return el;
}

// activeEventsの1件について、マーカーを置くのに使う代表座標を
// 手がかりの精度が高い順に探す(震源 > 楕円 > 市区町村 > 都道府県 >
// 津波区域 > 河川)。どれも無ければnull(=マーカーを出せない)
function representativePointForRecord(record) {
  if (record.geo.hypocenter) return [record.geo.hypocenter.lon, record.geo.hypocenter.lat];
  if (record.geo.ellipse) {
    const c = geometryCentroid(record.geo.ellipse.polygon);
    if (c) return c;
  }
  if (record.geo.municipality) {
    const f = municipalityFeaturesByCode.get(record.geo.municipality.code);
    const c = f && geometryCentroid(f.geometry);
    if (c) return c;
  }
  if (record.geo.prefectures && record.geo.prefectures.length) {
    const f = prefectureFeaturesById.get(record.geo.prefectures[0].id);
    const c = f && geometryCentroid(f.geometry);
    if (c) return c;
  }
  if (record.geo.tsunami && record.geo.tsunami.length) {
    const f = tsunamiFeaturesByCode.get(record.geo.tsunami[0].code);
    const c = f && geometryCentroid(f.geometry);
    if (c) return c;
  }
  if (record.geo.floodRivers && record.geo.floodRivers.length) {
    const f = floodRiverFeaturesByCode10.get(record.geo.floodRivers[0].code);
    const c = f && geometryCentroid(f.geometry);
    if (c) return c;
  }
  return null;
}

function representativePointForWeatherSite(site) {
  if (!site.bounds) return null;
  const [minX, minY, maxX, maxY] = site.bounds;
  return [(minX + maxX) / 2, (minY + maxY) / 2];
}

// マーカー自体は軽いとはいえ、DOM要素の生成+MapLibreへの登録
// (addTo内部でmove/zoomイベントの購読等が走る)を最大12件まとめて
// 同じフレームで行うと、それでも非力なラズパイでは1フレームに処理が
// 集中してしまう。「一斉に画面内へ入り、一気に処理させられる」のが
// そもそもの原因だったので、マーカーの追加も1フレームあたり数件ずつに
// 分割し、複数フレームに分けて順番に処理する
const IDLE_MARKERS_PER_FRAME = 3;
let idleMarkerBuildToken = 0;

function updateIdleOverviewMarkers() {
  clearIdleOverviewMarkers();
  // 進行中の分割生成があれば無効化する(同じ描画世代のマーカーだけが
  // 追加されるようにする。トークンが変われば古いrequestAnimationFrameの
  // continueは何もしない)
  const token = ++idleMarkerBuildToken;

  const candidates = [];
  for (const site of hasVisibleEewFill() ? [] : weatherSites.values()) {
    const point = representativePointForWeatherSite(site);
    if (!point) continue;
    const cls = extractSevClass(weatherSeverityBadgeClass(worstSubCategory(site.subCategories)));
    candidates.push({ point, color: SEVERITY_CLASS_COLOR[cls] || WEATHER_WARNING_COLOR, rank: SEVERITY_RANK[cls] ?? 2, updatedAt: site.updatedAt || 0 });
  }
  for (const record of activeEvents.values()) {
    if (record.isTraining) continue;
    if (hasVisibleEewFill() && !isEarthquakeOrTsunamiRecord(record)) continue;
    const point = representativePointForRecord(record);
    if (!point) continue;
    const cls = cardSeverityClass(recordBadges(record));
    candidates.push({ point, color: SEVERITY_CLASS_COLOR[cls] || '#999999', rank: SEVERITY_RANK[cls] ?? 0, updatedAt: record.updatedAt || 0 });
  }
  // 深刻度が高い順、同じ深刻度なら新しい順(=一番気にすべきものを優先)
  candidates.sort((a, b) => (b.rank - a.rank) || (b.updatedAt - a.updatedAt));
  const shown = candidates.slice(0, MAX_IDLE_OVERVIEW_MARKERS);
  idleOverviewOmittedCount = Math.max(0, candidates.length - shown.length);
  // 件数が確定した時点で通知バナーは即座に出す(マーカー自体は後から
  // 順に増えていく)
  updateIdleOverviewNotice();

  let i = 0;
  function addNextBatch() {
    if (token !== idleMarkerBuildToken) return; // 途中で別の描画世代に切り替わった
    const end = Math.min(i + IDLE_MARKERS_PER_FRAME, shown.length);
    for (; i < end; i++) {
      const c = shown[i];
      const marker = new MapMarker({ element: createOverviewDotElement(c.color), anchor: 'center' })
        .setLngLat(c.point)
        .addTo(map);
      idleOverviewMarkers.push(marker);
    }
    if (i < shown.length) requestAnimationFrame(addNextBatch);
  }
  requestAnimationFrame(addNextBatch);
}

function updateIdleOverviewNotice() {
  const el = document.getElementById('idle_overview_notice');
  if (!el) return;
  if (shouldUseLightweightIdleView() && idleOverviewOmittedCount > 0) {
    el.textContent = `⚠️ 同時に多数の警報が発生しているため、地図には深刻度の高い${MAX_IDLE_OVERVIEW_MARKERS}件のみ表示しています(他${idleOverviewOmittedCount}件はパネルの一覧のみ)`;
    el.hidden = false;
  } else {
    el.hidden = true;
  }
}

function syncActiveEventLayers() {
  if (!map || !map.getLayer('prefecture-fill')) return;

  // 日本全体表示(idle)の間、ラズパイ実機(kiosk)なら重いポリゴン塗り
  // (都道府県・市区町村・河川・楕円)を全部やめて軽量マーカー
  // (updateIdleOverviewMarkers)に任せる。Web版(通常のブラウザ)は
  // 非力なハードウェアの制約が無いためポリゴンのまま出し続ける。
  // 津波(tsunami-line)だけは対象数が元々少なく命に関わる重要度が
  // 高いため、kiosk/idleでも通常通り描画する(意図的に対象外)
  const focusedRecords = quakeLockRecords();
  const visibleIds = new Set(focusedRecords.map(r => r.id));
  const focusedQuake = focusedRecords[0];
  const idle = shouldUseLightweightIdleView() && !focusedQuake;

  const tsunamiColorByCode = new Map();
  const prefColorById = new Map();
  const tokyoParts = new Set();
  let wholeTokyo = false;
  const municipalityColorByCode = new Map();
  const floodRiverColorByCode = new Map();
  const ellipseFeatures = [];
  let tsunamiActive = false;

  // otherReports(南海トラフ/火山/降灰/洪水のうち流路データが無い河川)は
  // activeEventsとは別のMapだが、同じ塗りつぶし処理に混ぜて扱う
  // (実際には常にgeo.prefectures/tsunami/floodRiversが空なので実害は無い。
  // 流路データがある洪水の河川はactiveEvents側でfloodRiverKeyを持つ
  // 「実イベント」として扱われる。handleFloodReport参照)
  const eewPriority = hasVisibleEewFill();
  for (const record of [...activeEvents.values(), ...(eewPriority || focusedQuake ? [] : otherReports.values())]) {
    if (visibleIds.size && !visibleIds.has(record.id)) continue;
    if (eewPriority && !isEarthquakeOrTsunamiRecord(record) && !record.jalertKey) continue;
    const rank = record.jalertKey ? 100 : (SEVERITY_RANK[cardSeverityClass(record.badges || [{ class: record.badgeClass }])] ?? 0);
    for (const t of record.geo.tsunami) setIfMoreSevere(tsunamiColorByCode, t.code, t.color, rank);
    const prefectures = record.earthquakeFill?.phase === 'eew' && record.earthquakeFill.deadline <= Date.now()
      ? [] : record.geo.prefectures;
    for (const p of prefectures) {
      setIfMoreSevere(prefColorById, p.id, p.color, rank);
      if (p.id === 13) {
        const codes = record.earthquakeFill?.phase === 'eew' ? record.earthquakeFill.tokyoWeatherCodes : null;
        if (codes?.length) for (const code of codes) tokyoParts.add(code);
        else wholeTokyo = true;
      }
    }
    if (record.geo.floodRivers) {
      for (const r of record.geo.floodRivers) setIfMoreSevere(floodRiverColorByCode, r.code, r.color, rank);
    }
    if (record.geo.municipality) {
      setIfMoreSevere(municipalityColorByCode, record.geo.municipality.code, record.geo.municipality.color, rank);
    }
    if (record.geo.ellipse) {
      ellipseFeatures.push({
        type: 'Feature',
        properties: { color: record.geo.ellipse.color, recordId: record.id },
        geometry: record.geo.ellipse.polygon,
      });
    }
    if (record.tsunamiWarningActive) tsunamiActive = true;
  }

  if (map.getLayer('flood-river-line')) {
    if (!idle && floodRiverColorByCode.size) {
      const matchExpr = ['match', ['get', 'code10']];
      for (const [code10, entry] of floodRiverColorByCode) matchExpr.push(code10, entry.color);
      matchExpr.push(FLOOD_WARNING_LEVEL_COLOR[2]);
      MapSourceCache.setFilterIfChanged(map, 'flood-river-line', ['in', ['get', 'code10'], ['literal', [...floodRiverColorByCode.keys()]]]);
      MapSourceCache.setPaintIfChanged(map, 'flood-river-line', 'line-color', matchExpr);
    } else {
      MapSourceCache.setFilterIfChanged(map, 'flood-river-line', ['in', ['get', 'code10'], ['literal', []]]);
    }
  }

  if (map.getSource('lalert-ellipses')) {
    const data = { type: 'FeatureCollection', features: idle ? [] : ellipseFeatures };
    MapSourceCache.setDataIfChanged(map.getSource('lalert-ellipses'), JSON.stringify(data), data);
  }

  if (tsunamiColorByCode.size) {
    const matchExpr = ['match', ['get', 'code']];
    for (const [code, entry] of tsunamiColorByCode) matchExpr.push(code, entry.color);
    matchExpr.push(TSUNAMI_DEFAULT_COLOR);
    MapSourceCache.setFilterIfChanged(map, 'tsunami-line', ['in', ['get', 'code'], ['literal', [...tsunamiColorByCode.keys()]]]);
    MapSourceCache.setPaintIfChanged(map, 'tsunami-line', 'line-color', matchExpr);
    if (tsunamiActive) startTsunamiBlink(); else stopTsunamiBlink();
  } else {
    MapSourceCache.setFilterIfChanged(map, 'tsunami-line', ['in', ['get', 'code'], ['literal', []]]);
    stopTsunamiBlink();
  }

  const tokyoCodes = wholeTokyo ? [] : [...tokyoParts].sort((a,b) => a-b);
  const tokyoFeatures = tokyoCodes.map(code => weatherFeaturesByCode.get(code));
  const useTokyoParts = tokyoFeatures.length && tokyoFeatures.every(Boolean);
  MapSourceCache.setDataIfChanged(map.getSource('prefecture-regions'), JSON.stringify(useTokyoParts ? tokyoCodes : []), () => ({
    type: 'FeatureCollection',
    features: [...prefectureFeaturesById.values()].map(feature => feature.properties.id === 13 && useTokyoParts
      ? { ...feature, geometry: { type: 'MultiPolygon', coordinates: tokyoFeatures.flatMap(part =>
        part.geometry.type === 'Polygon' ? [part.geometry.coordinates] : part.geometry.coordinates) } } : feature),
  }));

  if (!idle && prefColorById.size) {
    const matchExpr = ['match', ['get', 'id']];
    for (const [id, entry] of prefColorById) matchExpr.push(id, entry.color);
    matchExpr.push('rgba(0,0,0,0)');
    MapSourceCache.setFilterIfChanged(map, 'prefecture-fill', ['in', ['get', 'id'], ['literal', [...prefColorById.keys()]]]);
    MapSourceCache.setFilterIfChanged(map, 'prefecture-outline', ['in', ['get', 'id'], ['literal', [...prefColorById.keys()]]]);
    MapSourceCache.setPaintIfChanged(map, 'prefecture-fill', 'fill-color', matchExpr);
  } else {
    MapSourceCache.setFilterIfChanged(map, 'prefecture-fill', ['in', ['get', 'id'], ['literal', []]]);
    MapSourceCache.setFilterIfChanged(map, 'prefecture-outline', ['in', ['get', 'id'], ['literal', []]]);
  }

  // 市区町村ポリゴン(約1900件、一番重いレイヤー)はkiosk表示の初期
  // 描画を軽くするため起動時に読み込まず、Lアラート(市区町村指定)が
  // 実際に届いた時にバックグラウンドで読み込む(ensureMunicipalityLayer)。
  // まだ読み込まれていない間は何もしない(読み込み完了後に改めて
  // syncActiveEventLayersが呼ばれる)
  if (map.getLayer('municipality-fill')) {
    // ソースには今アクティブな市区町村の分だけを入れる(全国約1900件を
    // 常時保持しない。詳細はensureMunicipalityLayer参照)
    const codes = idle ? [] : [...municipalityColorByCode.keys()];
    MapSourceCache.setDataIfChanged(map.getSource('municipality-regions'), JSON.stringify(codes), () => ({
      type: 'FeatureCollection',
      features: codes.map((code) => municipalityFeaturesByCode.get(code)).filter(Boolean),
    }));
    // レイヤー作成時のフィルターは(まだ何もアクティブでない)空リストの
    // ままなので、ここで実際に塗るべきコードに更新しないと永久に何も
    // 描画されない(weather-fill/weather-outlineのupdateWeatherDisplayと
    // 同じパターンだが、こちらは元々setFilterの呼び出し自体が無く、
    // 市区町村単位のLアラートが常に「対象地域は文字では出るのに地図には
    // 一切塗られない」状態になっていた)
    MapSourceCache.setFilterIfChanged(map, 'municipality-fill', ['in', ['get', 'code'], ['literal', codes]]);
    MapSourceCache.setFilterIfChanged(map, 'municipality-outline', ['in', ['get', 'code'], ['literal', codes]]);
    if (!idle && municipalityColorByCode.size) {
      const matchExpr = ['match', ['get', 'code']];
      for (const [code, entry] of municipalityColorByCode) matchExpr.push(code, entry.color);
      matchExpr.push('rgba(0,0,0,0)');
      MapSourceCache.setPaintIfChanged(map, 'municipality-fill', 'fill-color', matchExpr);
    }
  }

  // 震源(✕)のGLシンボルレイヤーを最新のアクティブイベントに合わせて更新する
  updateEpicenterLayer();

  if (idle) updateIdleOverviewMarkers();
  else { clearIdleOverviewMarkers(); updateIdleOverviewNotice(); }
}

// カメラ位置を決める。preferredRecord を渡すと「今まさに新規追加/更新された
// イベント」を最優先でズーム表示する(複数箇所が同時にアクティブでも、
// 新しく発表された方が見える、という挙動のため)。ただし津波警報が
// 出ている間は、何が新しく届いたかによらず津波の対象沿岸を最優先で見せる
// (人命に関わる優先度が最も高いため)。
// パネルは「地図が今まさにズームして見せている対象」だけを表示する
// (無関係な場所の情報が並んで混乱するのを防ぐため)。activeEventsの
// うち、実際にカメラがズームインしている記録のidをここに追跡し、
// renderEventsPanelがこれを見て表示するカードを絞り込む
let focusedEventIds = new Set();

function updateCameraForActiveEvents(preferredRecord) {
  if (!map) return;
  if (typeof quakeLockRecords === 'function' && quakeLockRecords().length) { showQuakeLockView(); return; }

  // 明示的な優先イベントが指定されていない場合(再接続時の一括再送や、
  // 市区町村データの遅延読み込み完了時など)は、直近に更新されたイベントを
  // 優先候補として補う。これが無いと「誰が新しいか分からないので全部
  // union fitする」しかできず、例えば札幌と那覇のLアラートが両方
  // 保留から同時に解決した時に、日本全体を映す中途半端なズームになって
  // しまう(実際に発生を確認して修正した)。
  //
  // 震度と津波が同じ事象にまとまっている場合は，両方の対象地域を
  // earthquakeDisplayBoundsで合成し，全域が入るようにする．
  if (!preferredRecord) {
    // 訓練放送はカメラを占有しない方針(addActiveEvent/mergeIntoActiveEvent
    // の呼び出し元では既に除外しているが、removeActiveEvent等から
    // preferredRecord無しで呼ばれた時のこのフォールバック選択でも同様に
    // 除外しないと、訓練放送だけがactiveEventsに残っている状況で
    // 「一番新しいもの」として選ばれてしまい、巡回ズームがそちらに
    // 奪われ続ける不具合になる(実機で確認)。テストデータは対象外
    // (本番と同様に選ばれてよい)
    let latest = null;
    for (const record of activeEvents.values()) {
      if (record.isTraining) continue;
      if (record.bounds && (!latest || record.updatedAt > latest.updatedAt)) latest = record;
    }
    preferredRecord = latest;
  }

  if (preferredRecord && preferredRecord.bounds) {
    const bounds = isEarthquakeOrTsunamiRecord(preferredRecord)
      ? earthquakeDisplayBounds(preferredRecord) : preferredRecord.bounds;
    flyToBounds(bounds, 24, preferredRecord.boundsMaxZoom ?? null, false,
      isDistantHypocenter(preferredRecord.geo.hypocenter));
    focusedEventIds = new Set([preferredRecord.id]);
    return;
  }

  // 位置情報を持たないイベント(取消・解除の短時間通知カード、
  // デコードエラー、対象地域を特定できないJアラート等)。カメラは
  // 残っている他のイベント(あれば直近のもの)に合わせつつ、パネルには
  // この通知も表示する(bounds有無でフォーカスを決めると、これらの
  // 通知カードが一切表示されない不具合になる)
  if (preferredRecord) {
    let latest = null;
    for (const record of activeEvents.values()) {
      if (record.bounds && (!latest || record.updatedAt > latest.updatedAt)) latest = record;
    }
    if (latest) {
      const bounds = isEarthquakeOrTsunamiRecord(latest) ? earthquakeDisplayBounds(latest) : latest.bounds;
      flyToBounds(bounds, 24, latest.boundsMaxZoom ?? null, false, isDistantHypocenter(latest.geo.hypocenter));
      focusedEventIds = new Set([preferredRecord.id, latest.id]);
    } else {
      focusedEventIds = new Set([preferredRecord.id]);
      if (currentPatrolCode === null && currentPatrolTrainingId === null) {
        const view = getDefaultView();
        lastCameraFit = null;
        map.jumpTo({ center: view.center, zoom: view.zoom }); // 急ぐ必要が無いので瞬時に戻す(軽量化)
      }
    }
    return;
  }

  // 気象警報(weatherSites)はここには含めない。気象警報のカメラ制御は
  // 巡回(patrolStep/interruptPatrolForNewRegion)が専任で行うため、
  // ここで一緒にunion fitしてしまうと、巡回とカメラを取り合ってしまう。
  // (ここに到達するのは、活動中のイベントが1件もboundsを持たない
  // 稀なケースのみ)
  // ここでも訓練放送は除外する(実機で確認: 上のフォールバック選択では
  // 除外していたが、この「全イベントのboundsを合成してズーム」する経路
  // では除外し忘れており、訓練放送だけが残っている時に結局そこへ
  // ズームしてしまっていた)。テストデータは対象外(本番と同様でよい)
  const boundsList = [];
  const idsWithBounds = [];
  for (const record of activeEvents.values()) {
    if (record.isTraining) continue;
    if (record.bounds) {
      boundsList.push(record.bounds);
      idsWithBounds.push(record.id);
    }
  }
  if (boundsList.length) {
    // オートズーム: アクティブな全イベントが収まるようにズームアウト/フィット
    // (パディングを詰めて、対象地域によりズームインする)
    flyToBounds(unionBounds(boundsList), 24);
    focusedEventIds = new Set(idsWithBounds);
  } else if (currentPatrolCode === null && currentPatrolTrainingId === null) {
    // 何もアクティブでなく、気象警報/訓練放送の巡回もしていなければ
    // 日本全体表示に戻す。巡回中(currentPatrolCode/currentPatrolTrainingId
    // 有り)は、そちらがカメラを管理しているのでここでは何もしない
    // (勝手にリセットして巡回とカメラの取り合いにならないようにする)
    const view = getDefaultView();
    lastCameraFit = null;
    map.jumpTo({ center: view.center, zoom: view.zoom }); // 急ぐ必要が無いので瞬時に戻す(軽量化)
    focusedEventIds = new Set();
  } else {
    focusedEventIds = new Set();
  }
}

// 気象警報の地域コード(一次細分区域)の上位2桁が都道府県ID
// (regionDisplayName・受信機側read_legacy_dual.pyのis_in_scopeと同じ導出方法)
function weatherPrefectureId(code) {
  return Math.floor(code / 10000);
}

// 同じ都県の気象警報をまとめる．東京都は本土と遠方離島を巻き込まないよう
// 一次細分区域ごとに巡回・パネル・強調範囲を揃える．
function weatherSitesForSamePrefecture(code) {
  const group = ReportGeography.weatherPatrolGroup(code);
  return [...weatherSites.values()].filter(s => ReportGeography.weatherPatrolGroup(s.code) === group);
}

// 都道府県が属する地方(東北・関東等)のグループIDを返す。/region-groups
// の読み込みが間に合っていない、またはテーブルに無い都道府県の場合は
// 都道府県ID自体をキーにする(=その都道府県だけの1件グループとして
// フォールバックする。誤って無関係の都道府県まで巻き込むより安全)
function weatherRegionId(code) {
  const prefId = weatherPrefectureId(code);
  const group = prefectureIdToRegion.get(prefId);
  return group ? `region:${group.id}` : `pref:${prefId}`;
}

// 同じ地方(関東・東北等)であっても、種別や距離を無視して常に1枚の
// カードにまとめると、例えば大雨特別警報が千葉県だけに出ている状況でも
// 「関東地方」の1枚に統合され、あたかも関東全域に特別警報が出ている
// かのような誤解を招く表示になっていた(指摘を受けた)。地方単位の統合
// (weatherRegionCard)は、その地方の中でもさらに「発表されている種別が
// 完全に一致」かつ「対象地域が地理的に近い」都道府県どうしだけに限定する。
//
// 「近い」の判定にはbounding boxの重なり(緩衝込み)を使う。都道府県
// ポリゴンの単純なbounding boxだと東京都(小笠原)・鹿児島県(奄美)の
// ような遠方の属島に引っ張られて破綻するため、mainLandBounds(本土のみ)
// を使う。緩衝は東京湾を挟んだ隣接県(例: 千葉県・神奈川県)程度の
// 隙間を許容しつつ、同じ地方内でも本当に離れた県どうし(例: 千葉県・
// 群馬県)は結合しない値として0.4度(おおよそ40〜45km)を採用する
const WEATHER_MERGE_PROXIMITY_DEG = 0.4;

function prefectureMainLandBounds(prefId) {
  const feature = prefectureFeaturesById.get(prefId);
  return feature ? mainLandBounds(feature.geometry) : null;
}

function boundsAreClose(a, b, bufferDeg) {
  if (!a || !b) return false;
  return !(a[2] + bufferDeg < b[0] || b[2] + bufferDeg < a[0] || a[3] + bufferDeg < b[1] || b[3] + bufferDeg < a[1]);
}

// 都道府県単位の候補(種別セット・bounding boxを持つ)どうしを、
// 「種別が完全一致」かつ「地理的に近い」場合だけ推移的にまとめる
// (clusterOverlappingRecordsと同じ考え方の総当たりマージ)
function clusterWeatherPrefectureEntries(entries) {
  const sameSubs = (a, b) =>
    a.subs.length === b.subs.length && a.subs.every((v, i) => v === b.subs[i]);
  const mergeable = (a, b) => sameSubs(a, b) && boundsAreClose(a.bounds, b.bounds, WEATHER_MERGE_PROXIMITY_DEG);

  const groups = entries.map((e) => [e]);
  let merged = true;
  while (merged) {
    merged = false;
    outer: for (let i = 0; i < groups.length; i++) {
      for (let j = i + 1; j < groups.length; j++) {
        if (groups[i].some((a) => groups[j].some((b) => mergeable(a, b)))) {
          groups[i] = groups[i].concat(groups[j]);
          groups.splice(j, 1);
          merged = true;
          break outer;
        }
      }
    }
  }
  return groups;
}

// 都道府県単位にまとめた気象警報カードを作る。1都道府県内の複数の
// 一次細分区域(例: 道北・道東など)をバラバラのカードにせず、1枚に
// 統合する(ユーザー要望: 日本全体表示中は都道府県単位でまとめ、巡回
// ズーム・タップされたらその都道府県だけの情報を見せる)。区域が1つ
// だけならそのまま既存のweatherSiteCardと同じ内容になる
function weatherPrefectureCard(sites) {
  if (sites.length === 1) return weatherSiteCard(sites[0]);
  const allSubs = [...new Set(sites.flatMap((s) => s.subCategories))]
    .sort((a, b) => weatherSeverityRank(b) - weatherSeverityRank(a));
  const prefId = weatherPrefectureId(sites[0].code);
  const prefFeature = prefectureFeaturesById.get(prefId);
  const prefName = prefFeature ? prefFeature.properties.name : sites[0].name;
  const latestReportTime = sites.reduce(
    (max, s) => (s.reportTime && (!max || s.reportTime > max) ? s.reportTime : max), null
  );
  const latestUpdatedAt = Math.max(...sites.map((s) => s.updatedAt));
  const rows = [];
  if (latestReportTime) rows.push(['発表時刻', formatDateTime(latestReportTime)]);
  // 区域ごとの種別をまとめ、深刻度の高い区域から列挙する
  const siteEntries = [...sites]
    .map((s) => ({ name: s.name, subs: [...new Set(s.subCategories)].sort((x, y) => weatherSeverityRank(y) - weatherSeverityRank(x)) }))
    .sort((a, b) => weatherSeverityRank(b.subs[0]) - weatherSeverityRank(a.subs[0]));
  // 全区域が全く同じ種別の組み合わせなら、見出し(headline)で既に種別が
  // 分かっているので、本文では「区域名だけ」を列挙する(weatherRegionCard
  // と同じ考え方)
  const allSameSubs = siteEntries.every(
    (s) => s.subs.length === siteEntries[0].subs.length && s.subs.every((v, i) => v === siteEntries[0].subs[i])
  );
  const regionLines = allSameSubs
    ? siteEntries.map((s) => s.name).join('、')
    : siteEntries.map((s) => `${s.name}: ${s.subs.join('・')}`).join('\n');
  return {
    isTestData: sites.some((s) => s.isTestData),
    satelliteId: sites[0].satelliteId,
    satellitePrn: sites[0].satellitePrn,
    badges: [{ text: allSubs[0] || '気象', class: weatherSeverityBadgeClass(allSubs[0]) }],
    showBadges: false,
    headline: allSubs.length ? allSubs : ['気象'],
    title: prefName,
    meta: `更新 ${nowTimeString()}`,
    message: regionLines,
    rows,
    updatedAt: latestUpdatedAt,
  };
}

// 地方(東北・関東等)単位にまとめた気象警報カードを作る。ユーザー要望:
// 日本全体表示中は、同じ地方の複数の都道府県にまたがって発表されている
// 場合もバラバラのカードにせず1枚にまとめる(例: 東北6県で同じ大雨警報が
// 出ている状況で6枚並ぶのを防ぐ)。都道府県内の統合(weatherPrefectureCard)
// と同じ考え方を、地方という1段上の単位に適用する。1つの都道府県しか
// 対象が無ければweatherPrefectureCard(実質weatherSiteCard)と同じ内容になる
function weatherRegionCard(sites) {
  const byPrefecture = new Map();
  for (const site of sites) {
    const prefId = weatherPrefectureId(site.code);
    if (!byPrefecture.has(prefId)) byPrefecture.set(prefId, []);
    byPrefecture.get(prefId).push(site);
  }
  if (byPrefecture.size === 1) return weatherPrefectureCard(sites);

  const allSubs = [...new Set(sites.flatMap((s) => s.subCategories))]
    .sort((a, b) => weatherSeverityRank(b) - weatherSeverityRank(a));
  const firstPrefId = weatherPrefectureId(sites[0].code);
  const group = prefectureIdToRegion.get(firstPrefId);
  // buildWeatherIdleCards側で種別・距離が揃う都道府県だけに絞り込んで
  // 呼ばれるため、渡されたsitesがその地方の全都道府県を含むとは限らない。
  // 一部の都道府県だけなのに「XX地方」と名乗ると、その地方全域に警報が
  // 出ているかのような誤解を招くため、地方の全都道府県を含む場合だけ
  // 地方名を使い、一部だけの場合は該当する都道府県名を直接列挙する
  const isFullRegion = !!group && group.prefectureIds.length === byPrefecture.size;
  const regionName = isFullRegion
    ? `${group.name}地方`
    : [...byPrefecture.keys()].map((prefId) => {
        const f = prefectureFeaturesById.get(prefId);
        return f ? f.properties.name : sites.find((s) => weatherPrefectureId(s.code) === prefId).name;
      }).join('・');
  const latestReportTime = sites.reduce(
    (max, s) => (s.reportTime && (!max || s.reportTime > max) ? s.reportTime : max), null
  );
  const latestUpdatedAt = Math.max(...sites.map((s) => s.updatedAt));
  const rows = [];
  if (latestReportTime) rows.push(['発表時刻', formatDateTime(latestReportTime)]);
  // 都道府県ごとの種別をまとめる
  const prefEntries = [...byPrefecture.entries()]
    .map(([prefId, pSites]) => {
      const prefFeature = prefectureFeaturesById.get(prefId);
      const prefName = prefFeature ? prefFeature.properties.name : pSites[0].name;
      const subs = [...new Set(pSites.flatMap((s) => s.subCategories))].sort(
        (a, b) => weatherSeverityRank(b) - weatherSeverityRank(a)
      );
      const worstRank = weatherSeverityRank(subs[0]);
      return { prefName, subs, worstRank };
    })
    .sort((a, b) => b.worstRank - a.worstRank);
  // 全都道府県が全く同じ種別の組み合わせなら、見出し(headline)で既に
  // 種別が分かっているので、本文では「県名だけ」を列挙する(種別名を
  // 何度も繰り返さない)。都道府県によって種別が違う場合だけ、これまで
  // 通り「県名: 種別」で内訳を示す
  const allSameSubs = prefEntries.every(
    (p) => p.subs.length === prefEntries[0].subs.length && p.subs.every((s, i) => s === prefEntries[0].subs[i])
  );
  const prefLines = allSameSubs
    ? prefEntries.map((p) => p.prefName).join('、')
    : prefEntries.map((p) => `${p.prefName}: ${p.subs.join('・')}`).join('\n');
  return {
    isTestData: sites.some((s) => s.isTestData),
    satelliteId: sites[0].satelliteId,
    satellitePrn: sites[0].satellitePrn,
    badges: [{ text: allSubs[0] || '気象', class: weatherSeverityBadgeClass(allSubs[0]) }],
    showBadges: false,
    headline: allSubs.length ? allSubs : ['気象'],
    title: regionName,
    meta: `更新 ${nowTimeString()}`,
    message: prefLines,
    rows,
    updatedAt: latestUpdatedAt,
  };
}

// 日本全体表示(idle)中の気象警報カードを組み立てる。まず地方
// (東北・関東等)単位に大まかに分け、その中でさらに「発表されている
// 種別が完全に一致」かつ「対象地域が地理的に近い」都道府県どうしだけを
// クラスタリングしてからカード化する(clusterWeatherPrefectureEntries
// 参照)。地方に属さない都道府県(/region-groups未読込・未定義)は
// weatherRegionId側で1件ずつの独立グループになるためそのまま渡す
function buildWeatherIdleCards() {
  const weatherByRegion = new Map();
  for (const site of weatherSites.values()) {
    const rid = weatherRegionId(site.code);
    if (!weatherByRegion.has(rid)) weatherByRegion.set(rid, []);
    weatherByRegion.get(rid).push(site);
  }

  const cards = [];
  for (const regionSites of weatherByRegion.values()) {
    const byPrefecture = new Map();
    for (const site of regionSites) {
      const prefId = weatherPrefectureId(site.code);
      if (!byPrefecture.has(prefId)) byPrefecture.set(prefId, []);
      byPrefecture.get(prefId).push(site);
    }
    const entries = [...byPrefecture.entries()].map(([prefId, pSites]) => ({
      prefId,
      sites: pSites,
      subs: [...new Set(pSites.flatMap((s) => s.subCategories))].sort(),
      bounds: prefectureMainLandBounds(prefId),
    }));
    for (const cluster of clusterWeatherPrefectureEntries(entries)) {
      cards.push(weatherRegionCard(cluster.flatMap((e) => e.sites)));
    }
  }
  return cards;
}

// 気象警報(weatherSites)・その他(otherReports)は
// activeEventsとは別のMapで管理している。気象警報は同時に何十件も
// アクティブになりうるため、他の通報と違って「常時全件表示」にはせず、
// 地図が実際にズームインして見せている(=巡回中の)地域のカードだけを
// パネルにも表示する(地図はどこか別の場所を見ているのに、パネルには
// 無関係な地域の情報が並んでいる、という食い違いを防ぐため)
function weatherSiteCard(site) {
  // 同じ地域に複数の災害副種別(例: 記録的短時間大雨情報 + 土砂災害警戒情報)が
  // 同時に出ることがある。以前は最も重い1件だけを見出し(丸角四角形)にし、
  // 残りを「その他の種別」の1行にまとめていたが、2件目以降が目立たず
  // 分かりにくいという指摘を受け、副種別ごとに丸角四角形の見出しを深刻度の
  // 高い順に並べる(統合カードmergedCardForRecordsが見出しを配列で複数
  // 表示できる仕組みをそのまま流用する)
  const subs = [...new Set(site.subCategories)].sort((a, b) => weatherSeverityRank(b) - weatherSeverityRank(a));
  const worst = subs[0];
  const rows = [];
  if (site.reportTime) rows.push(['発表時刻', formatDateTime(site.reportTime)]);
  return {
    isTestData: site.isTestData,
    isTraining: site.isTraining,
    satelliteId: site.satelliteId,
    satellitePrn: site.satellitePrn,
    // 「記録的短時間大雨情報」等、丸ピルのバッジには収まりきらない長さの
    // 種別名を見出しとして大きく表示するため、バッジ自体は非表示にする
    // (badgesは深刻度クラス計算のためだけに残す)
    badges: [{ text: worst || '気象', class: weatherSeverityBadgeClass(worst) }],
    showBadges: false,
    headline: subs.length ? subs : ['気象'],
    title: site.name,
    meta: `更新 ${nowTimeString()}`,
    rows,
    updatedAt: site.updatedAt,
  };
}

function otherReportCard(rec) {
  return {
    cardKey: rec.id,
    isTestData: rec.isTestData,
    isTraining: rec.isTraining,
    satelliteId: rec.satelliteId,
    satellitePrn: rec.satellitePrn,
    badges: [{ text: rec.badgeText, class: rec.badgeClass }],
    showBadges: rec.showBadges,
    headline: rec.headline,
    title: rec.title,
    meta: rec.meta,
    message: rec.message,
    rows: rec.rows,
    updatedAt: rec.updatedAt,
  };
}

function buildReportCardHtml(record) {
  const headlineList = Array.isArray(record.headline) ? record.headline : (record.headline ? [record.headline] : []);
  // Jアラートの試験電文では見出しの「Test alert(訓練)」だけで試験と分かる．
  // 訓練ラベルと種別バッジを重ねると，狭いスマホ画面を占有してしまう．
  const isJAlertTest = headlineList.some((h) => /^Test alert/i.test(h));
  const testBanner = record.isTestData && !record.isTraining ? '<div class="test-data-banner">🧪 テストデータ</div>' : '';
  const trainingBanner = record.isTraining && !isJAlertTest
    ? `<div class="training-data-banner">${record.isTestData ? '訓練・試験放送（ローカルテスト）' : '訓練・試験放送'}</div>`
    : '';
  const tsunamiColor = record.tsunamiWarningColor || TSUNAMI_DEFAULT_COLOR;
  const tsunamiBanner = record.tsunamiWarningActive
    ? `<div class="tsunami-alert-banner" style="background:var(--tsunami-warning-color)">${escapeHtml(record.tsunamiWarningText)}</div>`
    : '';
  const satelliteTag = (record.satellitePrn !== undefined && record.satellitePrn !== null)
    ? `<span class="satellite-tag">${escapeHtml(SATELLITE_NAMES[record.satelliteId] || `PRN${record.satellitePrn}`)}</span>`
    : '';
  // headline(見出し)が種別名を既に大きく表示している場合、同じ文言の
  // バッジを重ねて出す必要は無い(weatherSiteCard参照)。showBadges===false
  // の時だけ非表示にし、badges自体はcardSeverityClassの深刻度判定に引き続き使う
  // 見出しを持たないカード(取消・解除・エラー等)は，バッジの文言を見出しとして出す
  const badgeAsHeadline = !headlineList.length && record.showBadges !== false;
  const badgesHtml = badgeAsHeadline || record.showBadges === false || isJAlertTest ? '' : (record.badges || [{ text: record.badgeText, class: record.badgeClass }])
    .map((b) => `<div class="${escapeHtml(b.class)}">${escapeHtml(b.text)}</div>`)
    .join('');
  const mobileRows = typeof window !== 'undefined' && window.matchMedia('(max-width: 700px)').matches;
  // 一目で読み取ってほしい値(震度・規模・震源・津波の高さ・警戒レベルなど)の行は，
  // 値を太字にしてラベルとの差をつける(style.cssの.report-key)．
  const EMPHASIZED_ROW_LABELS = new Set(['最大震度', '震度', 'マグニチュード', '震央', '深さ', '震源情報',
    '津波の高さ', '到達予想', '警戒レベル', '警報', '深刻度']);
  const rowsHtml = record.rows
    .map(([k, v]) => {
      const shown = mobileRows && ['対象', '対象地域', '予報地域'].includes(k) ? compactCompleteRegions(v) : v;
      const key = EMPHASIZED_ROW_LABELS.has(k) ? ' class="report-key"' : '';
      return `<dt${key}>${escapeHtml(k)}</dt><dd${key}>${escapeHtml(shown)}</dd>`;
    })
    .join('');
  const cardClass = cardSeverityClass(record.badges || [{ class: record.badgeClass }]);
  // 見出し(丸角の四角): 「記録的短時間大雨情報」等、バッジの丸ピルには
  // 収まりきらない長さの災害種別名を、一番目立つ位置に大きく置く
  // (weatherSiteCard等、対応するカードだけが設定する任意フィールド)。
  // 津波警報中は既に全幅の専用バナー(tsunamiBanner)が同じ文言
  // (buildTitleがtsunami_warning_codeをそのまま返すため)を表示して
  // いるため、見出しは重ねて出さない
  // 統合カード(mergedCardForRecords)ではheadlineが配列(種別ごと)に
  // なっていることがあるため、両方に対応する。それぞれ同じ色(cardClass=
  // 統合後の最高深刻度)の丸角四角形として並べ、「地震 + ミサイル発射」の
  // ような1本の文字列への結合はしない
  const shownHeadlines = badgeAsHeadline
    ? (record.badges || [{ text: record.badgeText }]).map((b) => b.text).filter(Boolean)
    : headlineList;
  const headlineHtml = (shownHeadlines.length && !tsunamiBanner)
    ? shownHeadlines.map((h) => `<div class="report-headline ${escapeHtml(cardClass)}">${escapeHtml(h)}</div>`).join('')
    : '';
  const headingHtml = trainingBanner && (tsunamiBanner || headlineHtml)
    ? `<div class="report-heading-row"><div class="report-heading-type">${tsunamiBanner}${headlineHtml}</div>${trainingBanner}</div>`
    : `${trainingBanner}${tsunamiBanner}${headlineHtml}`;
  // メッセージ(指示・案内文): 「河口から離れてください」のような自由文を
  // dt/ddの1行に埋もれさせず、独立したブロックとして目立たせる。吹き出し
  // (コメント)っぽく見えないようアイコン・背景ボックスは無し。カード
  // 左端の色帯と重なって二重線に見えないよう、色付きの罫線も使わず
  // 字下げだけのシンプルな引用スタイルにする
  const messageHtml = record.message
    ? `<div class="report-message">${escapeHtml(record.message)}</div>`
    : '';
  // 日本全国表示中のLアラート統合パネル(buildLalertNationwideCard)専用。
  // 都道府県→種別→深刻度の階層をmessage(プレーンテキストのみ)では
  // 表現しきれないため、あらかじめエスケープ済みのHTMLをそのまま
  // 差し込む(このフィールドは常に自前のbuildLalertNationwideCard内で
  // escapeHtmlを通した値だけを組み立てており、通報の生テキストを
  // 未エスケープで渡すことは無い)
  const customBodyHtml = record.customBodyHtml || '';
  const titleHtml = record.title ? `<div class="report-title">${escapeHtml(record.title)}</div>` : '';
  const groupIndicator = record.panelGroupCount > 1
    ? `<button class="panel-group-next" type="button" data-group-next="${escapeHtml(record.panelGroupKey)}" aria-label="同じ災害種別の次の地域を表示">同種の情報 ${record.panelGroupIndex + 1}/${record.panelGroupCount} ›</button>`
    : '';
  // 訓練色や他の警報の深刻度で，上書きされない共通の津波色を使う．
  const tsunamiColorAttr = tsunamiBanner
    ? ` style="--tsunami-warning-color:${escapeHtml(tsunamiColor)};border-left-color:var(--tsunami-warning-color)"` : '';
  const cardKeyAttr = record.cardKey ? ` data-card-key="${escapeHtml(record.cardKey)}"` : '';
  return `
    <div class="report-card ${escapeHtml(cardClass)}"${cardKeyAttr}${tsunamiColorAttr}>
      ${testBanner}
      ${headingHtml}
      <div class="report-badge-row">
        <div class="badges-list">${badgesHtml}</div>
        ${satelliteTag}
      </div>
      ${titleHtml}
      <div class="report-meta">${escapeHtml(record.meta)}</div>
      ${messageHtml}
      ${customBodyHtml}
      <dl class="report-summary">${rowsHtml}</dl>
      ${groupIndicator}
    </div>`;
}

// デスクトップWeb版はスクロール可能．スマホは1件ずつ，キオスクは3件ずつ
// 自動でページを切り替える．
const PANEL_MAX_CARDS = 3;
const PANEL_PAGE_ROTATE_MS = 10000;
let panelPageIndex = 0;
let panelPageTimer = null;

// activeEventsのレコードのバッジ配列を取得する共通ヘルパー(badges配列を
// 持つものと、badgeText/badgeClassの1件だけのものが混在しているため)
function recordBadges(record) {
  return record.badges || [{ text: record.badgeText, class: record.badgeClass }];
}

function recordSeverityRank(record) {
  return SEVERITY_RANK[cardSeverityClass(recordBadges(record))] ?? 0;
}

// 同じ種別の通報は，全国の対象地域を1枚のパネルで順番に見せる．
// 内容を1件に混ぜると震源・時刻・深刻度が別地域の値と誤って結び付くため，
// 元のカードを保持し，パネル内の表示対象だけ切り替える．
const panelGroupSlideIndices = new Map();

// 大津波警報・津波警報・その他が混在するときは，沿岸ごとのカードを
// 「津波情報」1枚にまとめ，その中で最も深刻な色にする．区分が1つなら変えない．
function mergeTsunamiPanelCards(cards) {
  const scopeOf = (card) => `${!!card.isTraining}|${!!card.isTestData}`;
  const isCoastCard = (card) => card.disasterCategoryNo === 5 && card.tsunamiCoasts?.length;
  const levelOf = (coast) => String(coast.warningText || '津波情報');
  const groups = new Map();
  for (const card of cards.filter(isCoastCard)) {
    if (!groups.has(scopeOf(card))) groups.set(scopeOf(card), []);
    groups.get(scopeOf(card)).push(card);
  }
  const mixed = new Set([...groups].filter(([, records]) =>
    new Set(records.flatMap((record) => record.tsunamiCoasts.map(levelOf))).size > 1).map(([key]) => key));
  const inserted = new Set();
  return cards.flatMap((card) => {
    if (!isCoastCard(card) || !mixed.has(scopeOf(card))) return [card];
    if (inserted.has(scopeOf(card))) return [];
    inserted.add(scopeOf(card));
    return [buildTsunamiSummaryCard(groups.get(scopeOf(card)))];
  });
}

function buildTsunamiSummaryCard(records) {
  // 警報コード 4/5=大津波警報，3=津波警報，それ以外は一番下に置く．
  const rankOf = (code) => ([4, 5].includes(code) ? 2 : code === 3 ? 1 : 0);
  const levels = new Map(); // 区分名 -> { rank, heights: Map(高さ -> 沿岸名Set) }
  const coasts = mergeTsunamiCoasts([], records.flatMap((record) => record.tsunamiCoasts));
  for (const coast of coasts) {
    const title = String(coast.warningText || '津波情報');
    if (!levels.has(title)) levels.set(title, { rank: rankOf(coast.warningCode), heights: new Map() });
    const heights = levels.get(title).heights;
    if (!heights.has(coast.height || '')) heights.set(coast.height || '', new Set());
    heights.get(coast.height || '').add(coast.name);
  }
  const customBodyHtml = [...levels.entries()].sort((a, b) => b[1].rank - a[1].rank).map(([title, level]) => {
    const sevClass = ['sev-caution', 'sev-warning', 'sev-emergency'][level.rank];
    const lines = [...level.heights.entries()].map(([height, names], index) => `
      <div class="lalert-summary-sev tsunami-summary-line ${sevClass}">
        ${index === 0 ? `<strong>${escapeHtml(title)}</strong>` : ''}
        ${height ? `<span class="lalert-summary-sev-label">${escapeHtml(height)}</span>` : ''}
        <span class="tsunami-summary-names">${[...names]
    .map((name) => `<span>${escapeHtml(name)}</span>`).join('、')}</span>
      </div>`).join('');
    return `<div class="tsunami-summary-level">${lines}</div>`;
  }).join('');

  const newest = [...records].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
  const strength = (record) => Math.max(...record.tsunamiCoasts.map((coast) => rankOf(coast.warningCode)));
  const strongest = [...records].sort((a, b) => strength(b) - strength(a))[0];
  const rowOf = (record, key) => (record.rows || []).find(([k]) => k === key)?.[1];
  return {
    ...strongest,
    tsunamiWarningText: '津波情報',
    headline: '津波情報',
    message: rowOf(strongest, 'お知らせ') || '',
    customBodyHtml,
    rows: rowOf(newest, '発表時刻') ? [['発表時刻', rowOf(newest, '発表時刻')]] : [],
    meta: newest.meta,
    updatedAt: newest.updatedAt,
  };
}

function groupSameTypePanelCards(cards) {
  const groups = new Map();
  for (const card of cards) {
    const headlines = Array.isArray(card.headline) ? card.headline : (card.headline ? [card.headline] : []);
    // 複数種別を含む統合カードや専用HTMLを持つカードは分解しない．
    if (headlines.length !== 1 || card.customBodyHtml) continue;
    const key = `${card.isTraining ? 'training' : 'live'}|${card.isTestData ? 'test' : 'official'}|${headlines[0]}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(card);
  }
  const inserted = new Set();
  return cards.flatMap((card) => {
    const headlines = Array.isArray(card.headline) ? card.headline : (card.headline ? [card.headline] : []);
    if (headlines.length !== 1 || card.customBodyHtml) return [card];
    const key = `${card.isTraining ? 'training' : 'live'}|${card.isTestData ? 'test' : 'official'}|${headlines[0]}`;
    const members = groups.get(key);
    if (!members || members.length < 2) return [card];
    if (inserted.has(key)) return [];
    inserted.add(key);
    members.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    return [{ ...members[0], panelGroupKey: key, panelGroupRecords: members,
      updatedAt: members[0].updatedAt }];
  });
}

function panelRecordForDisplay(record) {
  if (!record.panelGroupRecords) return record;
  const index = (panelGroupSlideIndices.get(record.panelGroupKey) || 0) % record.panelGroupRecords.length;
  return { ...record.panelGroupRecords[index], panelGroupKey: record.panelGroupKey,
    panelGroupIndex: index, panelGroupCount: record.panelGroupRecords.length };
}

// 2つのactiveEventsレコードが同じ対象地域(都道府県・市区町村・津波区域の
// いずれか)を含んでいるかどうか。緊急地震速報とJアラートのように種別が
// 違っても、同じ地域を対象にしていれば「関連がある」とみなす
//
// 例外: 地震(緊急地震速報・震源・震度速報、disaster_category_no 1/2/3)
// どうしは、同じ地震(同じ震央 or 同じ発生時刻)でない限り、対象県が
// たまたま1つでも重なっていても統合しない。群発地震・余震で短時間に
// 別々の地震が続けて発生し、対象県が一部重なるケース(実機で確認: 熊本県
// 天草・芦北地方の地震と熊本県熊本地方の別の地震が両方「熊本県」を含んで
// いたため1枚のカードに混ざり、震源・最大震度等の内容が一方の地震の
// 値のまま、バッジだけもう一方の分も混在するという紛らわしい表示になった)
// への対策
function recordsOverlapGeographically(a, b) {
  const aIsEarthquake = [1, 2, 3].includes(a.disasterCategoryNo);
  const bIsEarthquake = [1, 2, 3].includes(b.disasterCategoryNo);
  if (aIsEarthquake && bIsEarthquake) {
    if (!sameEarthquakeRecord(a, b)) return false;
  }
  if (a.geo.prefectures.length && b.geo.prefectures.length) {
    const bIds = new Set(b.geo.prefectures.map((p) => p.id));
    if (a.geo.prefectures.some((p) => bIds.has(p.id))) return true;
  }
  if (a.geo.municipality && b.geo.municipality && a.geo.municipality.code === b.geo.municipality.code) return true;
  if (a.geo.tsunami.length && b.geo.tsunami.length) {
    const bCodes = new Set(b.geo.tsunami.map((t) => t.code));
    if (a.geo.tsunami.some((t) => bCodes.has(t.code))) return true;
  }
  // 洪水予報河川(floodRiverKey)は同じ河川でも上流・下流など複数の細分
  // 区間(code10の末尾2桁)に分かれて別々の通報として届くことがある。
  // 区間ごとにバラバラのカードになり「同じ河川のパネルが2枚出る」という
  // 指摘を受け、末尾2桁を除いた河川本体のIDが同じなら同一河川として
  // まとめる
  if (a.floodRiverKey && b.floodRiverKey) {
    const baseA = a.floodRiverKey.slice(0, -2);
    const baseB = b.floodRiverKey.slice(0, -2);
    if (baseA === baseB) return true;
  }
  return false;
}

// 同じ地域を対象にした複数の警報(例: 緊急地震速報+Jアラート)は、
// パネルに別々のカードとして並べるのではなく1枚に統合する。色(カード
// 左端の帯・見出しの背景)は統合した中で一番深刻なものに揃える(以前は
// 個々のカードがそれぞれ自分自身の深刻度で表示されるため、同じ地域を
// 指しているのに片方が控えめな色に見えて紛らわしいという指摘を受けた)
function mergedCardForRecords(records) {
  if (records.length === 1) return records[0];
  const ranked = [...records].sort((a, b) => recordSeverityRank(b) - recordSeverityRank(a));
  const primary = ranked[0];
  // 統合パネルでも，最も強い津波警報の見出しと色を保持する．
  const tsunami = records.filter((r) => r.tsunamiWarningActive).sort((a, b) => {
    const rank = (r) => r.tsunamiWarningColor === '#c800c8' ? 3 : r.tsunamiWarningColor === '#ff2800' ? 2 : 1;
    return rank(b) - rank(a);
  })[0];
  // 「地震 + ミサイル発射」のように1つの文字列へ結合すると、種別ごとの
  // 見出しが読みにくくなる(指摘を受けて修正)。代わりに配列のまま持たせ、
  // buildReportCardHtmlで種別ごとに別々の丸角四角形として並べて表示する
  const headline = [...new Set(records.map((r) => r.headline || r.title).filter(Boolean))];
  const message = [...new Set(records.map((r) => r.message).filter(Boolean))].join('\n\n');
  const rowsMap = new Map();
  for (const r of ranked) for (const [k, v] of r.rows || []) if (!rowsMap.has(k)) rowsMap.set(k, v);
  // バッジは同じ文字列につき1つまでにする。例えばLアラートはbadgeTextが
  // 種別によらず常に「Lアラート」(具体的な災害種別はtitle側)なので、
  // 同じ市区町村に複数種別のLアラートが出ていると、以前は区別できない
  // 「Lアラート」の丸角しかくバッジが件数分そのまま並んでしまっていた
  // (千葉県印西市の実例で指摘を受けた)。同じテキストが重複する場合は、
  // その中で最も深刻な(色の濃い)ものだけを残す
  const badgesByText = new Map();
  for (const badge of records.flatMap(recordBadges)) {
    const existing = badgesByText.get(badge.text);
    if (!existing || SEVERITY_RANK[extractSevClass(badge.class)] > SEVERITY_RANK[extractSevClass(existing.class)]) {
      badgesByText.set(badge.text, badge);
    }
  }
  const badges = [...badgesByText.values()];
  return {
    ...(tsunami ? { tsunamiWarningActive: true, tsunamiWarningText: tsunami.tsunamiWarningText,
      tsunamiWarningColor: tsunami.tsunamiWarningColor } : {}),
    isTestData: records.some((r) => r.isTestData),
    isTraining: records.some((r) => r.isTraining),
    satelliteId: primary.satelliteId,
    satellitePrn: primary.satellitePrn,
    badges,
    showBadges: true,
    headline,
    title: '',
    meta: primary.meta,
    message,
    rows: [...rowsMap.entries()],
    updatedAt: Math.max(...records.map((r) => r.updatedAt || 0)),
  };
}

// 与えられたレコード群を、地理的に重なっているもの同士でグループ化する
// (AがBと重なり、BがCと重なるがAとCは直接重ならない、という連鎖も
// 1つのグループとしてまとめられるよう、重なりが無くなるまで繰り返す)。
// まだ1枚のカードには統合しない(どのグループに誰が属するかを先に
// 知りたい場面があるため、統合はmergedCardForRecordsで別途行う)
function clusterOverlappingRecords(records) {
  const groups = records.map((r) => [r]);
  let merged = true;
  while (merged) {
    merged = false;
    outer: for (let i = 0; i < groups.length; i++) {
      for (let j = i + 1; j < groups.length; j++) {
        if (!!groups[i][0].isTraining !== !!groups[j][0].isTraining
          || !!groups[i][0].isTestData !== !!groups[j][0].isTestData) continue;
        if (groups[i].some((a) => groups[j].some((b) => recordsOverlapGeographically(a, b)))) {
          groups[i] = groups[i].concat(groups[j]);
          groups.splice(j, 1);
          merged = true;
          break outer;
        }
      }
    }
  }
  return groups;
}

function groupOverlappingRecords(records) {
  return clusterOverlappingRecords(records).map(mergedCardForRecords);
}

// buildEventFromLAlertのrows「対象地域」(例: 「千葉県印西市」)から、
// 都道府県名を取り出す。市区町村コードでの数値換算より、実際の47都道府県
// 名のどれかで前方一致するかを見る方が、ポリゴン未解決(pendingMunicipalityCode)
// のケースでも取りこぼしなく判定できる(都道府県名どうしで前方一致が
// 衝突することは無い)
function prefectureNameFromAreaText(text) {
  if (!text) return null;
  for (const name of prefectureFeaturesByName.keys()) {
    if (text.startsWith(name)) return name;
  }
  return null;
}

// 日本全国表示(idle)中、Lアラートは対象の市区町村ごとにバラバラの
// カードで並べると件数が多い時に把握しづらいという指摘を受け、1枚の
// パネルに統合する。都道府県→種別(災害の種類)→深刻度の3階層で整理し、
// どこに何が起きているか一目で追えるようにする。並び順はいずれの階層も
// 深刻度が高いものを上にする(一番見てほしい情報を優先する)
function buildLalertNationwideCard(records) {
  if (!records.length) return null;

  const prefs = new Map(); // 都道府県名 -> { worstRank, hazards: Map(種別名 -> {worstRank, sevs: Map(深刻度名 -> {rank, class, names:[]})}) }
  let worstOverallRank = -Infinity;
  let worstOverallClass = 'sev-info';

  for (const r of records) {
    const areaRow = (r.rows || []).find(([k]) => k === '対象地域');
    const overlapRow = (r.rows || []).find(([k]) => k === '参考(重なる都道府県)');
    const prefName = prefectureNameFromAreaText(areaRow ? areaRow[1] : null)
      || (overlapRow ? overlapRow[1].split('・')[0] : null)
      || '対象地域不明';
    // 都道府県セクションの下に市区町村名を並べるため、既に見出しに出ている
    // 県名が頭に付いたまま(例: 「千葉県流山市」)だと二重に見えて冗長。
    // prefNameが実際に前方一致していた場合だけ、その部分を取り除く
    const rawAreaLabel = areaRow ? areaRow[1] : (r.rows || []).find(([k]) => k === '対象範囲')?.[1] || prefName;
    const areaLabel = rawAreaLabel.startsWith(prefName) ? rawAreaLabel.slice(prefName.length) || prefName : rawAreaLabel;
    const sevRow = (r.rows || []).find(([k]) => k === '深刻度');
    const sevLabel = sevRow ? sevRow[1] : '不明';
    const sevClass = extractSevClass(r.badgeClass);
    const rank = SEVERITY_RANK[sevClass] ?? 0;
    const hazardTitle = r.title || 'Lアラート';
    if (rank > worstOverallRank) { worstOverallRank = rank; worstOverallClass = sevClass; }

    if (!prefs.has(prefName)) prefs.set(prefName, { worstRank: -Infinity, hazards: new Map() });
    const prefEntry = prefs.get(prefName);
    if (rank > prefEntry.worstRank) prefEntry.worstRank = rank;

    if (!prefEntry.hazards.has(hazardTitle)) prefEntry.hazards.set(hazardTitle, { worstRank: -Infinity, sevs: new Map() });
    const hazardEntry = prefEntry.hazards.get(hazardTitle);
    if (rank > hazardEntry.worstRank) hazardEntry.worstRank = rank;

    if (!hazardEntry.sevs.has(sevLabel)) hazardEntry.sevs.set(sevLabel, { rank, class: sevClass, names: [] });
    hazardEntry.sevs.get(sevLabel).names.push(areaLabel);
  }

  const bySevDesc = (a, b) => b[1].worstRank - a[1].worstRank;
  const prefSectionsHtml = [...prefs.entries()].sort(bySevDesc).map(([prefName, prefEntry]) => {
    const hazardsHtml = [...prefEntry.hazards.entries()].sort(bySevDesc).map(([hazardTitle, hazardEntry]) => {
      const sevsHtml = [...hazardEntry.sevs.entries()].sort((a, b) => b[1].rank - a[1].rank).map(([sevLabel, sevEntry]) => `
        <div class="lalert-summary-sev ${escapeHtml(sevEntry.class)}">
          <span class="lalert-summary-sev-label">${escapeHtml(sevLabel)}</span>
          <span class="lalert-summary-sev-names">${escapeHtml(sevEntry.names.join('・'))}</span>
        </div>`).join('');
      return `
        <div class="lalert-summary-hazard">
          <div class="lalert-summary-hazard-title">${escapeHtml(hazardTitle)}</div>
          ${sevsHtml}
        </div>`;
    }).join('');
    return `
      <div class="lalert-summary-pref">
        <div class="lalert-summary-pref-title">${escapeHtml(prefName)}</div>
        ${hazardsHtml}
      </div>`;
  }).join('');

  return {
    isTestData: records.some((r) => r.isTestData),
    satelliteId: records[0].satelliteId,
    satellitePrn: records[0].satellitePrn,
    badgeText: 'Lアラート',
    badgeClass: 'report-badge ' + worstOverallClass,
    showBadges: false,
    headline: ['Lアラート'],
    title: '',
    meta: `更新 ${nowTimeString()}(${records.length}件)`,
    message: '',
    customBodyHtml: prefSectionsHtml,
    rows: [],
    updatedAt: Math.max(...records.map((r) => r.updatedAt || 0)),
  };
}

function renderEventsPanel() {
  const container = document.getElementById('events_container');
  if (!container) return;
  if (!container.__panelGroupClickInstalled) {
    container.addEventListener('click', (event) => {
      const button = event.target.closest?.('[data-group-next]');
      if (!button) return;
      const key = button.dataset.groupNext;
      panelGroupSlideIndices.set(key, (panelGroupSlideIndices.get(key) || 0) + 1);
      renderEventsPanel();
    });
    container.__panelGroupClickInstalled = true;
  }

  // パネルの主役は「地図が今まさにズームして見せている対象」。
  // currentPatrolCode/currentPatrolTrainingIdが立っている間は巡回
  // (または新規気象警報への割り込み)がカメラを持っているので、その
  // 対象地域を単独表示する。そうでなければズームフォーカス中の
  // activeEvents(地震・津波・Jアラート・Lアラート等)、どちらでも無い
  // (=全体表示に戻っている)時は、アクティブな気象警報・本物のイベント・
  // 訓練放送を全てまとめて表示する。
  //
  // その他の通報(otherReports: 南海トラフ/火山/降灰/洪水のうち地図に
  // 描く場所が無いもの)は、特定の位置にズームする仕組みが無い。
  // 巡回が何かにズームしている間は「今どこの話をしているか」を
  // 迷わせないよう単独表示のままにし、日本全体表示に戻っている
  // (=idle)時にだけ、アクティブな気象警報等と一緒に常に追加で表示する
  // (訓練放送と同じ考え方)。以前は「他に何も無い時だけ」出す判定に
  // なっており、常にどこかの気象警報が巡回中の実運用ではidle状態でも
  // 他のカードがある限りずっと出てこない(実質握りつぶされる)不具合が
  // あったため、idle時は無条件に追加するよう直した
  const focusedWeatherSite = currentPatrolCode !== null ? weatherSites.get(currentPatrolCode) : null;
  const focusedTrainingEvent = currentPatrolTrainingId !== null ? activeEvents.get(currentPatrolTrainingId) : null;
  const focusedRealEvent = currentPatrolEventId !== null ? activeEvents.get(currentPatrolEventId) : null;

  let visibleRecords;
  const focusedRecords = quakeLockRecords();
  if (focusedRecords.length) {
    visibleRecords = focusedRecords;
  } else if (hasVisibleEewFill()) {
    // 速報の赤塗りを表示中は，竜巻など他の警報カードも一時的に退ける．
    // 津波は沿岸線とカードの両方を引き続き表示する．
    visibleRecords = [
      ...groupOverlappingRecords([...activeEvents.values()].filter(isEarthquakeOrTsunamiRecord)),
      ...(otherReports.has(6) ? [otherReportCard(otherReports.get(6))] : []),
    ];
  } else if (focusedWeatherSite) {
    // 巡回ズーム・タップされた地域と同じ都道府県の区域を1枚に統合する
    visibleRecords = [weatherPrefectureCard(weatherSitesForSamePrefecture(currentPatrolCode))];
  } else if (focusedTrainingEvent) {
    visibleRecords = [focusedTrainingEvent];
  } else if (focusedRealEvent) {
    // 同じ地域を対象にした複数の情報(例: 緊急地震速報+Jアラート)が
    // 同時にアクティブな場合、バラバラの複数カードではなく1枚の統合
    // カードにまとめて見せる(色・見出しは最も深刻な方を採用)
    const nonTraining = [...activeEvents.values()].filter((r) => !r.isTraining);
    const clusters = clusterOverlappingRecords(nonTraining);
    const myCluster = clusters.find((g) => g.includes(focusedRealEvent)) || [focusedRealEvent];
    visibleRecords = [mergedCardForRecords(myCluster)];
  } else {
    // 巡回がどこにもズームしていない(日本全体表示に戻っている)状態。
    // PANEL_MAX_CARDSまでは並べて表示し、それ以上はweb版のスクロール/
    // キオスクのページ送りに任せる。ここでも地理的に重なるイベント同士
    // は1枚の統合カードにまとめる。気象警報も同様に地方単位でまとめる
    // (東北6県など、同じ地方の複数都道府県にまたがっていても、日本全体
    // 表示ではバラバラのカードで埋め尽くさない)。ただし種別・距離を
    // 無視して常に地方全体を1枚にまとめると、大雨特別警報が1県だけに
    // 出ている状況でも地方全体に出ているかのような誤解を招くため、
    // 地方の中でもさらに同じ種別・近い地域どうしだけをまとめる
    // (buildWeatherIdleCards参照)。巡回ズーム・タップされた時は
    // weatherPrefectureCardの都道府県単位に絞り込まれる
    const weatherCards = buildWeatherIdleCards();
    // Lアラートは対象の市区町村ごとに件数が多くなりやすく、他のイベントと
    // 同じ「地理的に重なるものだけ統合」のルールだとバラバラのカードが
    // 並びすぎて把握しづらいという指摘を受けた。日本全国表示中だけは
    // Lアラート全体を都道府県→種別→深刻度の階層で1枚にまとめる
    // (buildLalertNationwideCard)。地震・津波・Jアラート・洪水・火山等は
    // 従来通りgroupOverlappingRecords(地理的重なりでの統合)のまま
    const nonTraining = [...activeEvents.values()].filter((r) => !r.isTraining);
    const lalertRecords = nonTraining.filter((r) => r.lalertKey);
    const otherActiveRecords = nonTraining.filter((r) => !r.lalertKey);
    const eventCards = groupOverlappingRecords(otherActiveRecords);
    const lalertSummaryCard = buildLalertNationwideCard(lalertRecords);
    const trainingCards = [...activeEvents.values()].filter((r) => r.isTraining);
    const otherCards = [...otherReports.values()].map(otherReportCard);
    visibleRecords = [
      ...weatherCards,
      ...eventCards,
      ...(lalertSummaryCard ? [lalertSummaryCard] : []),
      ...trainingCards,
      ...otherCards,
    ];
  }

  clearInterval(panelPageTimer);
  panelPageTimer = null;

  if (!visibleRecords.length) {
    // 初期HTMLと同じ待機表示を維持し，通報の終了後も空白にしない．
    container.innerHTML = '<div class="report-card is-waiting"><div class="report-badge">待機中</div><div class="report-title">受信を待っています…</div></div>';
    return;
  }

  const sorted = groupSameTypePanelCards(mergeTsunamiPanelCards(visibleRecords))
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)); // 新しい順

  const isMobile = typeof window !== 'undefined' && window.matchMedia('(max-width: 700px)').matches;
  const cardsPerPage = isMobile ? 1 : PANEL_MAX_CARDS;
  const hasGroup = sorted.some((r) => r.panelGroupRecords);
  if ((IS_LOCAL_KIOSK || isMobile) && sorted.length > cardsPerPage) {
    // スマホとキオスクではパネルを内部スクロールさせず，カードを順番に表示する．
    const pageCount = Math.ceil(sorted.length / cardsPerPage);
    if (panelPageIndex >= pageCount) panelPageIndex = 0;
    const renderPage = () => {
      const start = panelPageIndex * cardsPerPage;
      const cardsHtml = sorted.slice(start, start + cardsPerPage).map(panelRecordForDisplay).map(buildReportCardHtml).join('');
      const indicatorHtml = `<div class="panel-page-indicator">${panelPageIndex + 1} / ${pageCount}</div>`;
      container.innerHTML = cardsHtml + indicatorHtml;
    };
    renderPage();
    panelPageTimer = setInterval(() => {
      for (const group of sorted.slice(panelPageIndex * cardsPerPage, (panelPageIndex + 1) * cardsPerPage)) {
        if (group.panelGroupRecords) panelGroupSlideIndices.set(group.panelGroupKey, (panelGroupSlideIndices.get(group.panelGroupKey) || 0) + 1);
      }
      panelPageIndex = (panelPageIndex + 1) % pageCount;
      renderPage();
    }, PANEL_PAGE_ROTATE_MS);
  } else {
    // デスクトップWeb版は全件描画し，CSSでスクロールできる．
    panelPageIndex = 0;
    const renderAll = () => { container.innerHTML = sorted.map(panelRecordForDisplay).map(buildReportCardHtml).join(''); };
    renderAll();
    if (hasGroup) panelPageTimer = setInterval(() => {
      for (const group of sorted) {
        if (group.panelGroupRecords) panelGroupSlideIndices.set(group.panelGroupKey, (panelGroupSlideIndices.get(group.panelGroupKey) || 0) + 1);
      }
      renderAll();
    }, PANEL_PAGE_ROTATE_MS);
  }
}

// ==================================================
// 受信した災危通報(JSON)を画面と地図に反映する
// ==================================================
// 取消・解除信号が来れば従来通りそれを最優先で使う(このセクションの
// 各TTLは「取消・解除が何らかの理由で届かなかった場合」の安全策)。
// 緊急地震速報は本質的に速報性の高い情報のため短め、震源・震度速報は
// 事実情報でそもそも取消の仕組みが無いため「最後の更新から」の猶予、
// 津波・警報系は安全側に倒して長めに設定している。
// 各TTLの値は public/report-ttl.js(サーバーと共有)が唯一の定義
const TTL_HYPOCENTER_INTENSITY_MS = ReportTtl.TTL.HYPOCENTER_INTENSITY;
// 気象警報・注意報・Lアラート(継続時間不明の場合)の安全策TTL。
// 以前は24時間だったが、実際には24時間も更新が無いまま居座ることは
// 珍しくなく「長すぎる」との指摘を受けて3時間に短縮した
const TTL_WEATHER_MS = ReportTtl.TTL.WEATHER;
const TTL_LALERT_UNKNOWN_MS = ReportTtl.TTL.LALERT_UNKNOWN;
const TTL_OTHER_CATEGORY_MS = ReportTtl.TTL.OTHER;
// 北西太平洋津波情報(6)は他の「その他カテゴリ」と違い、解除(取消/
// 可能性なし)を示す最後の1通を受信し損ねたまま衛星からの再送そのものが
// 静かに止まるケースが実機で確認された(熊本地震: 最後の受信から
// 24時間TTLの期限までまだ13時間以上残っているのに、既に10時間以上
// 新規受信が無く「もう発表されていないはずなのに表示され続けている」
// と指摘された)。気象警報・Lアラート(継続時間不明)と同じ3時間に
// 短縮し、「最後の更新から3時間新しい受信が無ければ自動的に消す」
// 安全策にする(解除信号が届けばそれより前に即座に消えるのは変わらない)
const TTL_TSUNAMI_INFO_MS = ReportTtl.TTL.TSUNAMI_INFO;

// Lアラートはa8_hazard_duration(CAP標準の継続時間、azarashi定義で
// 4値のみ)を持っていればそれを上限として使う。HAZARD_DURATION_JA
// (623行目付近)と同じキーで揃えてある。値が無い(Unknown/未設定)場合は
// TTL_LALERT_UNKNOWN_MS(3時間)を使う
function lalertTtlMs(report) {
  return ReportTtl.ttlMsForReport({ ...report, type: 'QzssDcxLAlert', is_test_data: false });
}

// テストデータ(is_test_data)は動作確認用の一時的な表示なので、
// 本物の警報と同じ長いTTLを待たず、短時間(1分)で自動的に消す
function ttlMsForReport(report) {
  if (report.is_test_data || [2, 3, 5].includes(report.disaster_category_no)) {
    return ReportTtl.remainingTtlMsForReport(report);
  }
  return null;
}

// キャンセル報(取消): 気象庁が既に発表した通報を取り下げるもの。
// 同じ震央のアクティブな表示を即座に取り下げ、代わりに短時間だけ「取消」を通知する
// (表示地域の絞り込みで元の通報自体が表示されていなかった場合は、
//  取り下げるものが無いので「取消」の通知も出さない=絞り込みが全ての
//  情報種別に一貫して効くようにする)
function handleCancellation(report) {
  let removedAny = false;
  for (const [id, record] of activeEvents) {
    if (TrainingReportFilter.sameDisplayScope(record, report)
      && sameEarthquakeRecord(record, reportEarthquakeRecord(report))) {
      removeActiveEvent(id);
      removedAny = true;
    }
  }
  if (!removedAny) return;

  addActiveEvent(
    {
      isTestData: !!report.is_test_data,
      satelliteId: report.satellite_id,
      satellitePrn: report.satellite_prn,
      badgeText: '取消',
      badgeClass: `report-badge ${TrainingReportFilter.isOfficialTraining(report) ? 'sev-training' : 'sev-cancel'}`,
      title: `${TrainingReportFilter.isOfficialTraining(report) ? '[訓練] ' : ''}${report.disaster_category || report.type}(取消)`,
      isTraining: TrainingReportFilter.isOfficialTraining(report),
      meta: `受信 ${nowTimeString()}`,
      rows: [['対象', report.seismic_epicenter || '']].filter(([, v]) => v),
      geo: { hypocenter: null, tsunami: [], prefectures: [] },
      bounds: null,
      isTransientNotice: true, // findMatchingGroupの統合対象から除外する
    },
    10000 // 取消の通知は短めに表示する
  );
}

// 津波警報の解除・「津波なし」(tsunami_warning_code_raw が 1 or 2)を受信した場合、
// 危険な状況が収束したとみなして画面をリセットする(津波を含んでいた
// アクティブなイベントを消し、短時間だけ「解除」の通知を出す)
// こちらも表示地域の絞り込みで元の津波警報自体が表示されていなかった
// 場合は、解除の通知も出さない
function handleTsunamiResolution(report) {
  let removedAny = false;
  for (const [id, record] of activeEvents) {
    if (TrainingReportFilter.sameDisplayScope(record, report) && record.geo.tsunami.length) {
      removeActiveEvent(id);
      removedAny = true;
    }
  }
  if (!removedAny) return;

  addActiveEvent(
    {
      isTestData: !!report.is_test_data,
      satelliteId: report.satellite_id,
      satellitePrn: report.satellite_prn,
      badgeText: report.tsunami_warning_code || '津波警報解除',
      badgeClass: `report-badge ${TrainingReportFilter.isOfficialTraining(report) ? 'sev-training' : 'sev-resolved'}`,
      title: `${TrainingReportFilter.isOfficialTraining(report) ? '[訓練] ' : ''}${report.tsunami_warning_code || '津波警報解除'}`,
      isTraining: TrainingReportFilter.isOfficialTraining(report),
      meta: `受信 ${nowTimeString()}`,
      rows: [],
      geo: { hypocenter: null, tsunami: [], prefectures: [] },
      bounds: null,
      isTransientNotice: true,
    },
    10000
  );
}

// ==================================================
// デバイスロックモード(?device=拠点ID)
//
// サイネージ/kiosk設置向け。URLに ?device=<拠点ID> が付いている場合のみ、
// 管理サイト(device-admin)でその拠点に割り当てられた都道府県+周辺地方
// (/device-region/:deviceId、サーバー側で展開済み)に表示を固定する。
// パラメータが無い通常の閲覧(一般公開ビュー)は今まで通り絞り込みなし・
// 全国巡回のまま。
// ==================================================
const LOCKED_DEVICE_ID = new URLSearchParams(location.search).get('device');
let lockedPrefectureIds = null; // Set<number> | null(拠点に地域が割り当てられている場合のみ)

async function applyDeviceRegionLock() {
  if (!LOCKED_DEVICE_ID) return;
  try {
    const res = await fetch(`/device-region/${encodeURIComponent(LOCKED_DEVICE_ID)}`);
    const data = await res.json();
    if (!Array.isArray(data.prefectureIds) || !data.prefectureIds.length) return; // 未割り当て=絞り込みなしのまま
    lockedPrefectureIds = new Set(data.prefectureIds);
    const boundsList = [...lockedPrefectureIds]
      .map((id) => prefectureFeaturesById.get(id))
      .filter(Boolean)
      .map((f) => mainLandBounds(f.geometry));
    if (!boundsList.length) return;
    const [minX, minY, maxX, maxY] = unionBounds(boundsList);
    lockedDefaultView = map.cameraForBounds([[minX, minY], [maxX, maxY]], { padding: 40 });
    lastCameraFit = null;
    map.jumpTo(lockedDefaultView);
  } catch (err) {
    console.warn('拠点の地域設定の取得に失敗しました(絞り込みなしで続行):', err);
  }
}

// 未割り当て(null)なら絞り込みなし。対象都道府県が判別できない通報
// (震源のみの情報・津波情報など geo.prefectures が空のもの)は
// 絞り込み対象外として常に表示する。
function getTargetPrefectureIds() {
  return lockedPrefectureIds;
}

function isRelevantToTargetRegion(eventData) {
  const targetIds = getTargetPrefectureIds();
  if (!targetIds) return true; // 絞り込み未設定
  if (!eventData.geo.prefectures.length) return true; // 対象都道府県が不明な通報は常に表示
  return eventData.geo.prefectures.some((p) => targetIds.has(p.id));
}

// 訓練/試験放送(DCRはreport_classification_no===7、Jアラート/Lアラートは
// a1_message_type==='Test')の見出しに「[訓練]」を付与する。色
// (sev-training)はseverityClass/otherBadgeClassForReport/
// jalertSeverityClassが既に対応済みなので、ここではテキストのみ扱う。
// event.title(activeEvents・otherReports)/event.name(weatherSites)の
// どちらか存在する方に付ける。
// isTrainingフラグは巡回ズームがブロックされないようにするために使う
// (訓練放送1件が本番の警報と同列にカメラを占有し続け、何時間も巡回が
// 始まらなくなる不具合が実機で発生したため)
function applyTrainingLabel(event, report) {
  const isTraining = TrainingReportFilter.isOfficialTraining(report);
  if (isTraining) event.isTraining = true;
  if (report.report_classification_no !== 7) return event;
  if (event.title) event.title = `[訓練] ${event.title}`;
  if (event.name) event.name = `[訓練] ${event.name}`;
  return event;
}

// 画素の表示時刻とは区別し，通報が表示データへ反映されたかを記録する．
const lalertFullscreenEligible = IS_LOCAL_KIOSK
  || location.hostname === 'oracle-review.eq.shum10.com';
const lalertManager = new LAlertDisplay.Manager({ fullscreenEligible: lalertFullscreenEligible,
  onChange: () => renderLAlertDisplay() });
let lalertWasFullscreen = false;
let lalertRenderedId = null;
let lalertRenderedRevision = -1;
let lalertRenderedListKey = '';
function hasOtherDisasters() {
  return activeEvents.size > 0 || weatherSites.size > 0 || otherReports.size > 0;
}
function lalertTime(ms) {
  return new Date(ms).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit', hour12: false });
}
function renderLAlertDisplay() {
  const records = lalertManager.visible();
  const banner = document.getElementById('lalert_banner');
  const overlay = document.getElementById('lalert_fullscreen_overlay');
  banner.hidden = !lalertEnabled || lalertManager.mode === 'list';
  banner.classList.toggle('is-empty', records.length === 0);
  const record = records[lalertManager.bannerIndex % Math.max(1, records.length)];
  if (record && !banner.hidden && (lalertRenderedId !== record.id || lalertRenderedRevision !== lalertManager.revision)) {
    document.getElementById('lalert_badge_source').textContent = record.source;
    const sev = document.getElementById('lalert_badge_severity');
    sev.textContent = `${record.hazardNameJa}（${{ Extreme: '緊急', Urgent: '緊急', Severe: '警戒', Moderate: '注意', Minor: '情報', Unknown: '情報' }[record.severity]}）`;
    sev.className = `lalert-badge-sev sev-${record.severityRank === 1 ? 'urgent' : record.severityRank === 2 ? 'severe' : record.severityRank === 3 ? 'moderate' : 'minor'}`;
    document.getElementById('lalert_area_name').textContent = record.areaName;
    document.getElementById('lalert_counter').textContent = `${lalertManager.bannerIndex % records.length + 1} / ${records.length}`;
    document.getElementById('lalert_time').textContent = `${lalertTime(record.receivedAt)} 受信`;
    document.getElementById('lalert_message').textContent = record.message;
    document.getElementById('lalert_message_row').hidden = !record.message;
    banner.classList.remove('is-switching');
    void banner.offsetWidth;
    banner.classList.add('is-switching');
    lalertRenderedId = record.id;
    lalertRenderedRevision = lalertManager.revision;
  }
  overlay.hidden = lalertManager.mode !== 'list';
  if (overlay.hidden) {
    if (lalertWasFullscreen && map && typeof map.resumeRendering === 'function') map.resumeRendering();
    lalertWasFullscreen = false;
    lalertRenderedListKey = '';
    return;
  }
  if (!lalertWasFullscreen && map && typeof map.pauseRendering === 'function') map.pauseRendering();
  lalertWasFullscreen = true;
  document.getElementById('lalert_fullscreen_clock').textContent = document.getElementById('now_time').textContent;
  document.getElementById('lalert_fullscreen_status').textContent = document.getElementById('status').textContent;
  document.getElementById('lalert_fullscreen_satellite').textContent = document.getElementById('satellite_info')?.textContent || '';
  const totalPages = Math.max(1, Math.ceil(records.length / lalertManager.pageSize));
  const page = lalertManager.pageIndex % totalPages;
  document.getElementById('lalert_fullscreen_title').textContent = `自治体情報 発令状況（全${records.length}件）`;
  document.getElementById('lalert_fullscreen_page').textContent = `${page + 1} / ${totalPages}頁`;
  const pageRecords = records.slice(page * lalertManager.pageSize, (page + 1) * lalertManager.pageSize);
  const listKey = JSON.stringify(pageRecords.map(item => [item.id, item.message, item.receivedAt, item.severityRank]));
  if (lalertRenderedListKey === listKey) return;
  lalertRenderedListKey = listKey;
  const cards = document.getElementById('lalert_fullscreen_cards');
  cards.replaceChildren(...pageRecords.map(item => {
    const card = document.createElement('article');
    card.className = `lalert-list-card sev-${item.severityRank === 1 ? 'urgent' : item.severityRank === 3 ? 'moderate' : 'severe'}`;
    const meta = document.createElement('div'); meta.className = 'lalert-list-meta';
    const level = document.createElement('span'); level.textContent = `${item.source}・${item.severity === 'Extreme' || item.severity === 'Urgent' ? '緊急' : item.severity === 'Severe' ? '警戒' : '情報'}`;
    const time = document.createElement('span'); time.textContent = `${lalertTime(item.receivedAt)} 受信`;
    meta.append(level, time);
    const title = document.createElement('h2'); title.textContent = `${item.areaName}　${item.hazardNameJa}`;
    card.append(meta, title);
    if (item.message) {
      const message = document.createElement('p');
      message.textContent = item.message;
      card.append(message);
    }
    return card;
  }));
}
setInterval(() => {
  lalertManager.setDisasterActive(hasOtherDisasters());
  lalertManager.tick();
  if (lalertManager.mode === 'list') {
    document.getElementById('lalert_fullscreen_clock').textContent = document.getElementById('now_time').textContent;
    document.getElementById('lalert_fullscreen_status').textContent = document.getElementById('status').textContent;
    document.getElementById('lalert_fullscreen_satellite').textContent = document.getElementById('satellite_info').textContent;
  }
}, 1000);

function displayStateSnapshot() {
  const summarize = record => [record.updatedAt, record.headline, record.rows, record.bounds,
    record.geo?.hypocenter, record.geo?.prefectures, record.geo?.tsunami, !!record.geo?.ellipse];
  return JSON.stringify([
    [...activeEvents].map(([id, record]) => [id, summarize(record)]),
    [...weatherSites].map(([code, site]) => [code, site.updatedAt, site.subCategories]),
    [...otherReports].map(([key, record]) => [key, summarize(record)]),
    lalertManager.revision,
  ]);
}
function renderReport(report) {
  if (LAlertDisplay.isLAlert(report)) {
    if (LAlertDisplay.isTraining(report)) return { status: 'skipped', reason: 'training-lalert' };
    if (LAlertDisplay.hasUndefinedHazard(report)) return { status: 'skipped', reason: 'undefined-lalert-hazard' };
    if (!lalertEnabled) return { status: 'skipped', reason: 'lalert-off' };
    const decorated = { ...report, hazardNameJa: LALERT_HAZARD_JA[report.a4_hazard_type] || report.a4_hazard_type };
    return { status: lalertManager.receive(decorated) ? 'applied' : 'unchanged', reason: 'lalert-banner' };
  }
  if (typeof DisplayEvents !== 'undefined' && DisplayEvents.kind(report) && DisplayEvents.cancelled(report)) {
    const removed = displayStore.receive(report);
    return {status: removed.length ? 'applied' : 'unchanged', reason:'cancel'};
  }
  let reason = null;
  if (!InformationSettings.isEnabled(report, informationCategorySettings)) reason = displaySettingsAvailable ? 'category-off' : 'settings-unavailable';
  else if (Number.isFinite(report.replay_age_ms) && ReportTtl.remainingTtlMsForReport(report) <= 0) reason = 'expired';
  else if (TrainingReportFilter.isOfficialTraining(report) && !showTrainingBroadcasts) reason = displaySettingsAvailable ? 'training-off' : 'settings-unavailable';
  else if (!TrainingReportFilter.shouldProcess(report)) reason = 'filtered';
  if (reason) return { status: 'skipped', reason };
  if (lalertManager.mode === 'list' && report.type !== 'DecodeError'
    && report.information_type_no !== 2 && report.a1_message_type !== 'All Clear') {
    lalertManager.setDisasterActive(true);
  }
  const before = displayStateSnapshot();
  renderReportContent(report);
  lalertManager.setDisasterActive(hasOtherDisasters());
  return before === displayStateSnapshot()
    ? { status: 'unchanged', reason: 'no-change' } : { status: 'applied', reason: 'updated' };
}
function renderReportContent(report) {
  if (typeof DisplayEvents !== 'undefined' && DisplayEvents.kind(report)) {
    receiveDisplayEvent(report);
    return;
  }
  if (report.type === 'DecodeError') {
    addActiveEvent({
      isTestData: !!report.is_test_data,
      badgeText: 'エラー',
      badgeClass: 'report-badge sev-error',
      title: '⚠️ デコードに失敗しました',
      meta: report.sentence || '',
      rows: [],
      geo: { hypocenter: null, tsunami: [], prefectures: [] },
      bounds: null,
      isTransientNotice: true,
    }, 10000); // 技術的なエラー通知なので短時間で消す
    return;
  }

  if (report.type === 'QzssDcxLAlert' || report.type === 'QzssDcxMTInfo') {
    // renderReportの入口で専用バナーへ振り分ける．ここは従来経路への安全弁．
    return;
  }

  // 気象警報・注意報(10): 1通報に複数の地域コードが同時に含まれ、かつ
  // 地域ごとに個別解除されうるため、activeEventsとは別のMapで地域コード
  // 単位に管理する
  if (report.disaster_category_no === 10) {
    const areas = ReportGeography.weatherAreas(report);
    const codes = areas.map(area => area.code);
    const names = areas.map(area => area.name || weatherFeaturesByCode.get(area.code)?.properties.name || String(area.code));
    const subCats = areas.map(area => area.subCategory);
    const resolved = report.information_type_no === 2 || report.weather_warning_state === '解除';
    const newlyAddedCodes = [];
    let removedFocusedRegion = false;
    codes.forEach((code, i) => {
      if (resolved) {
        const existing = weatherSites.get(code);
        if (!existing) return;
        if (existing.timer) clearTimeout(existing.timer);
        const subCategory = subCats[i];
        // 解除は本来「その地域の警報が全て無くなった」とは限らない。
        // 例えば「全ての気象特別警報(解除)」は特別警報(ランク3)が
        // 警報へ引き下げられたことを意味するだけで、同じ地域に出ている
        // 土砂災害警戒情報など特別警報以外の項目は対象外。以前はcode単位で
        // 丸ごと削除しており、無関係の警報まで一緒に地図から消えてしまう
        // バグがあった(実機で確認: 大雨特別警報の解除で富山県の
        // 土砂災害警戒情報まで消えた)。種別が特定できる場合はその種別
        // だけをsubCategoriesから取り除き、種別が不明な場合のみ従来通り
        // 地域ごと丸ごと消す
        const remaining = !subCategory
          ? []
          : subCategory === '全ての気象特別警報'
            ? existing.subCategories.filter((c) => weatherSeverityRank(c) !== 3)
            : existing.subCategories.filter((c) => c !== subCategory);
        if (remaining.length) {
          weatherSites.set(code, {
            ...existing,
            subCategories: remaining,
            updatedAt: Date.now(),
            timer: setTimeout(() => expireWeatherSite(code), TTL_WEATHER_MS),
          });
        } else if (weatherSites.delete(code) && currentPatrolCode === code) {
          removedFocusedRegion = true;
        }
        return;
      }
      // デバイスロックモードでは、地域コード上位2桁(都道府県ID、
      // regionDisplayNameと同じ導出方法)が対象地域外なら追加しない
      if (lockedPrefectureIds && !lockedPrefectureIds.has(Math.floor(code / 10000))) return;
      const existing = weatherSites.get(code);
      if (!existing) newlyAddedCodes.push(code);
      if (existing && existing.timer) clearTimeout(existing.timer);
      const subCategory = subCats[i];
      const mergedSubCategories = existing
        ? [...new Set([...existing.subCategories, subCategory].filter(Boolean))]
        : [subCategory].filter(Boolean);
      const rawName = names[i] || (existing && existing.rawName) || String(code);
      const feature = weatherFeaturesByCode.get(code);
      weatherSites.set(code, {
        code,
        rawName, // 地域名の無い再送時に existing.rawName で引き継ぐため保存必須
        name: (report.report_classification_no === 7 ? '[訓練] ' : '') + regionDisplayName(code, rawName),
        subCategories: mergedSubCategories,
        reportTime: report.report_time || (existing && existing.reportTime) || null,
        bounds: feature ? geometryBounds(feature.geometry) : (existing && existing.bounds) || null,
        isTestData: !!report.is_test_data,
        isTraining: report.report_classification_no === 7,
        satelliteId: report.satellite_id,
        satellitePrn: report.satellite_prn,
        updatedAt: Date.now(),
        // 解除信号が届かなかった場合の安全策。更新の度にリセットされる
        timer: setTimeout(() => expireWeatherSite(code), TTL_WEATHER_MS),
      });
    });
    updateWeatherDisplay();
    syncActiveEventLayers();
    renderEventsPanel();
    // 新しい地域が増えた場合: 巡回が休止中ならすぐ起動し、既に巡回中なら
    // 順番を待たずその新しい地域へ割り込んでズームする(複数箇所が
    // 同時にアクティブでも、新しく発表された方を優先して見せるため)
    // 新しい地域の警報は、巡回中・休止中・重要イベント表示中を問わず
    // すぐ割り込みズームで見せる(その後は通常の巡回/重要イベントに復帰)
    if (newlyAddedCodes.length) interruptPatrolForNewRegion(newlyAddedCodes[0]);
    // 巡回中に表示していた地域が解除された場合は、すぐ次の地域へ進める
    if (removedFocusedRegion) schedulePatrolNext(0);
    return;
  }

  // 台風(12)は表示しない(暴風域を正確に描く手がかりが無く、取消信号も
  // 来ないため、表示し続けると誤解を招く懸念がある)

  // 洪水(11): 河川ごとに主要河川/それ以外で扱いが分かれるため専用関数へ
  // (handleFloodReport参照。取消(information_type_no===2)は河川ごとの
  // レベルでは表現されないので、来た場合は関連するactiveEvents/
  // otherReportsを丸ごと片付ける)
  if (report.disaster_category_no === 11) {
    if (report.information_type_no === 2) {
      const codes = (report.flood_forecast_regions_raw || []).map(floodRiverCode10);
      for (const [id, record] of activeEvents) {
        if (record.floodRiverKey && (!codes.length || codes.includes(record.floodRiverKey))) removeActiveEvent(id);
      }
      for (const [key, record] of otherReports) {
        if (String(key).startsWith('flood:') && (!codes.length || codes.includes(String(key).slice(6)))) {
          if (record.timer) clearTimeout(record.timer);
          otherReports.delete(key);
        }
      }
      for (const code of codes.length ? codes : [...deferredGeoReports.keys()].filter(k => k.startsWith('flood:')).map(k => k.slice(6))) {
        deferredGeoReports.delete(`flood:${code}`);
      }
      syncActiveEventLayers();
    } else {
      // 流路データが未取得のうちに届いた通報は，取得後に描画し直すため控えておく
      if (!floodDataLoaded) for (const code of (report.flood_forecast_regions_raw || []).map(floodRiverCode10)) deferredGeoReports.set(`flood:${code}`, report);
      handleFloodReport(report);
    }
    renderEventsPanel();
    return;
  }

  // 火山(8): 座標が分かる火山は実イベントとして円を描き巡回ズームの
  // 対象にする専用関数へ(handleVolcanoReport参照。洪水(11)と同じ考え方)
  if (report.disaster_category_no === 8) {
    const volcanoDeferKey = `volcano:${report.volcano_name || 'unknown'}`;
    if (report.information_type_no === 2) deferredGeoReports.delete(volcanoDeferKey);
    else if (!volcanoDataLoaded) deferredGeoReports.set(volcanoDeferKey, report);
    handleVolcanoReport(report);
    renderEventsPanel();
    return;
  }

  // 南海トラフ地震(4)・北西太平洋津波(6)・降灰(9)
  if ([4, 6, 9].includes(report.disaster_category_no)) {
    // 北西太平洋津波(6)は「取消(情報形態=取消)」による解除だけでなく、
    // JMAが状況を再評価して tsunamigenic_potential=0「津波発生の可能性なし」
    // を発表することでも実質的に解除される(azarashiのqzss_dcr_jma_
    // tsunamigenic_potential定義: 0だけが「なし」、1/2/3/4/7は全て何らかの
    // 津波発生可能性ありを意味する)。取消と同様にカードを消す
    const isTsunamiResolved = report.disaster_category_no === 6 && report.tsunamigenic_potential_raw === 0;
    const isCancel = report.information_type_no === 2 || isTsunamiResolved;
    // 沿岸域・高さ・到達予想時刻が全て不明な北西太平洋津波情報は、地図に
    // 何も描けないうえテキストでも「津波情報が出ています」以上の意味の
    // ある情報を伝えられないため、パネル表示自体をしない(取消・解除は
    // 既存カードを片付ける必要があるので対象外にする)。既存カードに
    // 実際の位置情報が入っていた場合、そのカードは触らずそのまま残す
    if (!isCancel && report.disaster_category_no === 6 && !tsunamiInfoHasLocation(report)) return;
    const otherKey = report.disaster_category_no === 9
      ? ashDisplayKey(report)
      : report.disaster_category_no;
    const existing = otherReports.get(otherKey);
    if (isCancel) {
      if (report.disaster_category_no === 9 && existing && report.activity_time && report.report_time) {
        const oldStamp = [existing.ashActivityTime || '', existing.ashReportTime || ''];
        const cancelStamp = [report.activity_time || '', report.report_time || ''];
        if (cancelStamp[0].localeCompare(oldStamp[0]) < 0 ||
            (cancelStamp[0] === oldStamp[0] && cancelStamp[1].localeCompare(oldStamp[1]) < 0)) return;
      }
      if (existing?.timer) clearTimeout(existing.timer);
      otherReports.delete(otherKey);
    } else {
      let displayReport = report;
      let fragments = null;
      if (report.disaster_category_no === 9) {
        const activityTime = report.activity_time || '';
        const reportTime = report.report_time || '';
        // 同じ火山の新しい噴火・発表は古い予報を置き換える．再接続時に
        // 古い電文が後から再送されても描画を巻き戻さない．
        if (existing) {
          const oldStamp = [existing.ashActivityTime || '', existing.ashReportTime || ''];
          const newStamp = [activityTime, reportTime];
          const comparison = newStamp[0].localeCompare(oldStamp[0]) || newStamp[1].localeCompare(oldStamp[1]);
          if (comparison < 0) return;
          if (comparison === 0) fragments = new Map(existing.ashFragments);
        }
        if (!fragments) fragments = new Map();
        fragments.set(ashFragmentKey(report), report);
        displayReport = combineAshFragments(fragments);
      }
      if (existing?.timer) clearTimeout(existing.timer);
      const event = applyTrainingLabel(buildEventFromOtherCategory(displayReport), displayReport);
      event.id = `other:${otherKey}`;
      if (fragments) {
        event.ashFragments = fragments;
        event.ashActivityTime = report.activity_time || '';
        event.ashReportTime = report.report_time || '';
      }
      // 解除信号が届かなかった場合の安全策。更新の度にリセットされる
      const ttl = report.disaster_category_no === 6 ? TTL_TSUNAMI_INFO_MS : TTL_OTHER_CATEGORY_MS;
      event.timer = setTimeout(() => {
        otherReports.delete(otherKey);
        syncActiveEventLayers();
        renderEventsPanel();
      }, ttl);
      otherReports.set(otherKey, event);
    }
    // 降灰の統合楕円を更新する．取消時も描画を消す．
    syncActiveEventLayers();
    renderEventsPanel();
    return;
  }

  // キャンセル報(取消)は種別を問わず優先的に処理する(絞り込みの影響を受けない)
  if (report.information_type_no === 2) {
    handleCancellation(report);
    return;
  }


}

// ==================================================
// 地図初期化
// ==================================================
// ==================================================
// 地図初期化(段階的ロード)
//
// ラズパイ等の非力な端末でも「表示可能になるまで」を短くするため、
// 全データを1つのPromise.allで待ってから一気に描画するのではなく、
// 優先度順に3段階に分けて読み込む:
//   段階0: style.json だけ(地図を作るのに必須。これ以外は待たない)
//   段階1: 警報エリアの描画に直結するデータ(都道府県・津波沿岸・
//          気象警報区域の3つ)だけを待つ。ここまでで「警報が出たら
//          塗って見せる」が一通り揃う
//   段階2: 使用頻度が低い/無くても致命的ではないデータ(震央地名の
//          座標変換テーブル、地方グループ、洪水河川の流路(約824KB)、
//          火山座標、市区町村ポリゴン)。地図表示後にバックグラウンドで
//          個別に読み込み(失敗しても他へ影響しない)，揃い次第反映する。
//          取得前に届いた洪水・火山の通報はテキスト表示を維持し，
//          取得後に描き直す。各段階の完了時刻は markInitialLoad が
//          Performance APIのmark(qzss:*)とコンソールへ記録する
// ==================================================
async function initMap() {
  if (!IS_NATIVE_RENDERER) {
    const protocol = new pmtiles.Protocol();
    maplibregl.addProtocol('pmtiles', protocol.tile);
  }

  // 段階0: 地図の生成に必須なstyle.jsonだけを待つ
  const style = await fetch('./style.json').then(res => {
    if (!res.ok) throw new Error('style.json の読み込みに失敗');
    return res.json();
  });

  const initialView = getDefaultView();
  map = new (IS_NATIVE_RENDERER ? QzssNativeMap : maplibregl.Map)({
    container: 'map',
    style: style,
    center: initialView.center,
    zoom: initialView.zoom,
    minZoom: MAP_MIN_ZOOM,
    // 対象地域の把握にそこまでの拡大は不要なため上限を下げる
    // (ローカルキオスク・公開Web版どちらも実機/実際の操作感で確認した値)
    maxZoom: 9,
    // Pi 3等の非力なGPU向けの描画負荷軽減。見た目への影響はほぼ無い
    // (フェード遷移が無くなる程度)が、毎フレームの合成コストを削れる
    fadeDuration: 0,
    refreshExpiredTiles: false,
    // ラズパイのkiosk表示にはマウス・タッチ操作をする人がいないため、
    // ドラッグ/ズーム/回転等の操作ハンドラ自体を無効化し、イベント
    // リスナー登録・ジェスチャー判定のオーバーヘッドを無くす。
    // 一般公開ページ(eq.shum10.com)の閲覧者には影響しない
    interactive: !IS_LOCAL_KIOSK,
  });

  // タイルの取得・形式に問題がある端末では，旧方式へ自動で切り替える．
  if (IS_NATIVE_RENDERER) map.on('error', () => {
    const fallback = new URL(location.href);
    fallback.searchParams.set('renderer', 'maplibre');
    location.replace(fallback.href);
  });

  await new Promise(resolve => map.on('load', resolve));

  // モバイルではアドレスバー/ツールバーの表示・非表示で実際のビューポート高さが
  // 変わるが、maplibre-glはコンテナのCSSサイズ変更を自動検知しないため、
  // canvas自体が古いサイズのまま残り下部が空白になることがある。
  // ResizeObserverでコンテナのサイズ変化を検知し、明示的にresize()する。
  const mapContainer = document.getElementById('map');
  if (mapContainer && 'ResizeObserver' in window) {
    new ResizeObserver(() => { map.resize(); schedulePanelCameraRefit(); }).observe(mapContainer);
    const panel = document.querySelector('.panel');
    if (panel) new ResizeObserver(schedulePanelCameraRefit).observe(panel);
  }

  // ズーム後も対象イベントの表示状態だけを同期し，基準座標は動かさない．
  map.on('zoomend', syncIntensityBadgeAnchors);
  if (!IS_NATIVE_RENDERER) map.on('zoom', syncWideViewEpicenterMarkers);

  // 段階1: 警報エリアの表示に直結するデータを並行取得(3つ合計でも
  // 市区町村データ1つより軽い)。届き次第すぐにレイヤーを追加する
  markInitialLoad('stage1-start');
  const fetchJson = (url) => fetch(url).then(res => {
    if (!res.ok) throw new Error(`${url} の読み込みに失敗 (${res.status})`);
    return res.json();
  });
  const [tsunamiGeoJSON, prefectureGeoJSON, weatherRegionsGeoJSON] = await Promise.all([
    fetchJson('./data/tsunami_regions.geojson'),
    fetchJson('./data/prefectures.geojson'),
    fetchJson('./data/weather_regions.geojson'),
  ]);
  markInitialLoad('stage1-data');

  for (const f of tsunamiGeoJSON.features) tsunamiFeaturesByCode.set(f.properties.code, f);
  for (const f of prefectureGeoJSON.features) {
    prefectureFeaturesById.set(f.properties.id, f);
    prefectureFeaturesByName.set(f.properties.name, f);
  }
  for (const f of weatherRegionsGeoJSON.features) weatherFeaturesByCode.set(f.properties.code, f);

  // 国土地理院のベクトルタイルはzoom4未満だとタイルデータ自体が存在せず
  // 真っ白になる。都道府県ポリゴン(prefectures.geojson)を使った境界線
  // だけの簡易表示を「行政区画」レイヤーの直下に挿入しておくことで、
  // タイルが無いズームレベルでも最低限の日本の形は表示され続けるように
  // する(地名・道路・鉄道等は一切載せない)。
  map.addSource('fallback-landmass', { type: 'geojson', data: prefectureGeoJSON });
  map.addLayer(
    {
      id: 'fallback-landmass-fill',
      type: 'fill',
      source: 'fallback-landmass',
      // 注意: 以前ここに maxzoom:5(本物のタイルに隠れて見えないので
      // 打ち切る)という「軽量化」を入れたが、実際には下地のpmtiles
      // (base_slim_final.pmtiles)自体の実データがzoom7までしか無く、
      // それを超えるズームでオーバーズーム表示が効かない/効きが悪い
      // ケースがあり、結果としてzoom5〜7超で背景が何も描画されない
      // (対象エリア以外が真っ暗)不具合を起こした。塗り自体は軽い
      // 処理なので、無効化はせず常時描画に戻す
      paint: { 'fill-color': 'rgba(140,140,140,1)' },
    },
    '行政区画'
  );

  // 下地の湖(water.geojson)．区域境界より下に置き，警報の塗りはこの上に
  // 重ねる．データは表示後に取得する．河川は平常時は描かない(洪水情報の
  // 対象だけをflood-river-lineで色付けする)
  map.addSource('water', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  map.addLayer({
    id: 'water-lake-fill',
    type: 'fill',
    source: 'water',
    filter: ['==', ['get', 'kind'], 'lake'],
    paint: { 'fill-color': BASE_WATER_COLOR },
  }, '行政区画界線');

  map.addSource('tsunami-regions', { type: 'geojson', data: tsunamiGeoJSON });
  map.addLayer({
    id: 'tsunami-line',
    type: 'line',
    source: 'tsunami-regions',
    filter: ['in', ['get', 'code'], ['literal', []]],
    paint: {
      'line-color': TSUNAMI_DEFAULT_COLOR,
      'line-width': 8,
    },
  });

  // 洪水予報河川の流路データ(主要109水系相当、flood_rivers.geojson参照)は
  // ここでソースだけ登録する。レイヤー自体は他の面塗り(都道府県・気象警報・
  // Lアラート)より上に描画したいため、それらを追加した後(weather-focus-
  // outlineの直後)でmap.addLayerする(下記参照)。塗りに隠れて見えなく
  // なる指摘を受けての対応
  // 流路データ本体は表示後にバックグラウンドで取得し，空のソースへsetDataする
  map.addSource('flood-rivers', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });

  map.addSource('prefecture-regions', { type: 'geojson', data: prefectureGeoJSON });
  map.addLayer({
    id: 'prefecture-fill',
    type: 'fill',
    source: 'prefecture-regions',
    filter: ['in', ['get', 'id'], ['literal', []]],
    paint: { 'fill-color': '#999999', 'fill-opacity': 0.6 },
  });
  map.addLayer({
    id: 'prefecture-outline',
    type: 'line',
    source: 'prefecture-regions',
    filter: ['in', ['get', 'id'], ['literal', []]],
    paint: { 'line-color': 'rgba(0,0,0,0.6)', 'line-width': 1.5 },
  });

  // Lアラート用: 都道府県よりも精密な円/楕円形の対象範囲(中心緯度経度+
  // 半径)を描画する。都道府県名で塗れないケース(市区町村単位・任意の
  // 円形範囲)に対応するため、prefecture-fillとは別のGeoJSONソースにする。
  // 中身は空でも軽いので、警報エリア系のレイヤーと一緒にここで追加する
  map.addSource('lalert-ellipses', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  map.addLayer({
    id: 'lalert-ellipse-fill',
    type: 'fill',
    source: 'lalert-ellipses',
    paint: { 'fill-color': ['get', 'color'], 'fill-opacity': 0.35 },
  });
  map.addLayer({
    id: 'lalert-ellipse-line',
    type: 'line',
    source: 'lalert-ellipses',
    paint: { 'line-color': ['get', 'color'], 'line-width': 2 },
  });

  // 気象警報・注意報の対象地域(一次細分区域)
  map.addSource('weather-regions', { type: 'geojson', data: weatherRegionsGeoJSON });
  map.addLayer({
    id: 'weather-fill',
    type: 'fill',
    source: 'weather-regions',
    filter: ['in', ['get', 'code'], ['literal', []]],
    paint: { 'fill-color': WEATHER_WARNING_COLOR, 'fill-opacity': 0.5 },
  });
  map.addLayer({
    id: 'weather-outline',
    type: 'line',
    source: 'weather-regions',
    filter: ['in', ['get', 'code'], ['literal', []]],
    paint: { 'line-color': WEATHER_WARNING_COLOR, 'line-width': 1.5 },
  });
  // 巡回でズームインしている対象地域の輪郭を白い太線で強調する
  // (どこの話をしているのかが一目で分かるように)
  map.addLayer({
    id: 'weather-focus-outline',
    type: 'line',
    source: 'weather-regions',
    filter: ['in', ['get', 'code'], ['literal', []]],
    paint: { 'line-color': '#ffffff', 'line-width': 4 },
  });

  // 洪水予報河川の流路。都道府県・気象警報・Lアラートの塗りより上に
  // 描画することで、対象地域の塗りに重なっても河川の線が隠れないように
  // する(震源✕より下にはしておく。✕は個々の地震そのものを指す最重要
  // マーカーのため、常に最前面を保つ)
  map.addLayer({
    id: 'flood-river-line',
    type: 'line',
    source: 'flood-rivers',
    filter: ['in', ['get', 'code10'], ['literal', []]],
    paint: {
      'line-color': FLOOD_WARNING_LEVEL_COLOR[2],
      'line-width': ['interpolate', ['linear'], ['zoom'], 4, 3, 10, 8],
    },
  });

  // 震源(✕)。DOMマーカーはズーム中に泳いで見えた(特に複数の震源が同時に
  // ある時)ため、GLシンボルレイヤーで描く。塗りより前面に出したいので気象
  // レイヤーの後(最前面)に追加する。allow-overlap/ignore-placementで、
  // 複数の震源が重なっても間引かず全部描画する
  if (!map.hasImage('epicenter-cross')) {
    map.addImage('epicenter-cross', makeEpicenterCrossImage(), { pixelRatio: 2 });
  }
  map.addSource('epicenters', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  map.addLayer({
    id: 'epicenter-layer',
    type: 'symbol',
    source: 'epicenters',
    layout: {
      'icon-image': 'epicenter-cross',
      'icon-allow-overlap': true,
      'icon-ignore-placement': true,
      'icon-size': 1,
      'icon-pitch-alignment': 'viewport',
      'icon-rotation-alignment': 'viewport',
    },
  });

  // 塗られている地域(気象警報・市区町村単位のLアラート・都道府県単位の
  // 地震/津波/Jアラート等)をタップ/クリックすると、巡回ズームが順番に
  // 見せる時と同じようにその対象へズームしてパネル表示する。ラズパイの
  // kiosk表示はinteractive:falseで操作する人がいない前提のため対象外
  // (スマホ・一般公開Webページのみ)
  if (!IS_LOCAL_KIOSK) {
    map.on('click', (e) => {
      // 震源(✕)を最優先で拾う。アイコンは小さいので、クリック点を中心にした
      // 小さな矩形(±13px)で当たり判定し、その地震の情報をパネルに表示する
      if (map.getLayer('epicenter-layer')) {
        const r = 13;
        const box = [[e.point.x - r, e.point.y - r], [e.point.x + r, e.point.y + r]];
        const epis = map.queryRenderedFeatures(box, { layers: ['epicenter-layer'] });
        if (epis.length) {
          const rid = epis[0].properties.recordId;
          if (activeEvents.has(rid)) { interruptPatrolForNewEvent(rid, true); return; }
        }
      }
      // lalert-ellipse-fill(Lアラートの円形指定・火山の警報円・降灰の楕円)は
      // 震源✕と同じく、他の面塗り(気象警報・市区町村・都道府県)より優先して
      // 拾う。描画順(z-order)ではweather-fill等の方が上に乗ることがあり、
      // 同じ場所に気象警報等が重なっていると、queryRenderedFeaturesが
      // weather-fill側を先に返してしまい、楕円(火山等)をタップしたつもりが
      // 気象警報のパネルに変わってしまう不具合があったため、面積の小さい
      // 楕円系を別途先読みして最優先する
      if (map.getLayer('lalert-ellipse-fill')) {
        const ellipseFeatures = map.queryRenderedFeatures(e.point, { layers: ['lalert-ellipse-fill'] });
        if (ellipseFeatures.length) {
          const rid = ellipseFeatures[0].properties.recordId;
          if (activeEvents.has(rid)) {
            interruptPatrolForNewEvent(rid, true);
          } else {
            // 降灰(9)など otherReports の楕円。activeEventsの巡回フォーカス
            // 機構には載らないので専用のズーム+パネル強調で対応する
            const other = [...otherReports.values()].find((r) => r.id === rid);
            if (other) focusOtherReport(other);
          }
          return;
        }
      }
      // 津波の沿岸ライン・洪水予報河川も、震源✕・楕円と同じ理由(細い線や
      // 小さい図形は、下にある気象警報等の面塗りにタップを吸われやすい)
      // で、広い面塗り(weather-fill等)より先に優先して拾う。面ではなく
      // 線なので、点そのものではなくクリック位置を中心にした小さな
      // 矩形(±6px)で探すことで、線の近くをタップ/クリックすれば拾える
      // ようにする
      if (map.getLayer('tsunami-line')) {
        const r = 6;
        const box = [[e.point.x - r, e.point.y - r], [e.point.x + r, e.point.y + r]];
        const tsunamiFeatures = map.queryRenderedFeatures(box, { layers: ['tsunami-line'] });
        if (tsunamiFeatures.length) {
          const code = tsunamiFeatures[0].properties.code;
          const record = [...activeEvents.values()].find((rec) => rec.geo.tsunami.some((t) => t.code === code));
          if (record) { interruptPatrolForNewEvent(record.id, true); return; }
        }
      }
      if (map.getLayer('flood-river-line')) {
        const r = 6;
        const box = [[e.point.x - r, e.point.y - r], [e.point.x + r, e.point.y + r]];
        const floodFeatures = map.queryRenderedFeatures(box, { layers: ['flood-river-line'] });
        if (floodFeatures.length) {
          const code10 = floodFeatures[0].properties.code10;
          const record = [...activeEvents.values()].find((rec) => rec.floodRiverKey === code10);
          if (record) { interruptPatrolForNewEvent(record.id, true); return; }
        }
      }
      const fillLayers = ['weather-fill', 'municipality-fill', 'prefecture-fill']
        .filter((id) => map.getLayer(id));
      if (fillLayers.length) {
        const features = map.queryRenderedFeatures(e.point, { layers: fillLayers });
        if (features.length) {
          const feature = features[0];
          if (feature.layer.id === 'weather-fill') {
            if (weatherSites.has(feature.properties.code)) interruptPatrolForNewRegion(feature.properties.code, true);
          } else if (feature.layer.id === 'municipality-fill') {
            const record = [...activeEvents.values()].find(
              (r) => r.geo.municipality && r.geo.municipality.code === feature.properties.code
            );
            if (record) interruptPatrolForNewEvent(record.id, true);
          } else if (feature.layer.id === 'prefecture-fill') {
            const record = [...activeEvents.values()].find(
              (r) => r.geo.prefectures.some((p) => p.id === feature.properties.id)
            );
            if (record) interruptPatrolForNewEvent(record.id, true);
          }
          return;
        }
      }
    });
    // 塗られている場所の上ではカーソルをポインターにして、タップ/クリック
    // できることが分かるようにする
    for (const id of ['epicenter-layer', 'weather-fill', 'municipality-fill', 'prefecture-fill', 'lalert-ellipse-fill', 'tsunami-line', 'flood-river-line']) {
      map.on('mouseenter', id, () => { map.getCanvas().style.cursor = 'pointer'; });
      map.on('mouseleave', id, () => { map.getCanvas().style.cursor = ''; });
    }
  }

  // ここまでで地図本体(日本の形・警報エリアを塗れる状態)の描画が
  // 完了している。デバイスロック・訓練放送設定は地図の見た目そのもの
  // ではなく付随設定なので、地図が画面に出た後に読み込む(体感の
  // 起動速度優先: 「まず地図、その後にパネル/設定」の順にする)
  await applyDeviceRegionLock();
  await loadShowTrainingBroadcastsSetting();

  // 地図と通報処理は待たせない．参照表の取得後に未解決の震源だけを補う．
  loadEpicenterLookupTable();

  // 段階2: 使用頻度が低い/主要な情報表示に必須ではないデータは、ここまでの
  // 「警報エリアを塗れる」状態が整った後に、バックグラウンドで読み込む。
  // await しない(=呼び出し元のinitMap完了を待たせない)ことで、地図の
  // 初回表示・操作可能になるタイミングを優先する。
  markInitialLoad('map-ready');
  loadRegionGroups();
  loadWater();
  loadFloodRivers();
  loadVolcanoes();

  // 市区町村ポリゴン(一番重いデータ、約1.9MB)は、キオスク版は通信量
  // 節約のため従来通りオンデマンド(市区町村指定のLアラートが実際に
  // 届いた時)にしか読み込まない。一方Web版は、オンデマンド読み込みだと
  // 「Lアラート受信→読み込み完了」より前に解除(All Clear)が届くと、
  // 地図に一度も塗りが反映されないまま消えてしまう競合が起きる(ユーザー
  // 報告: 最上町・花巻市宛の市区町村指定Lアラートで発生したとみられる)。
  // パネルのテキストは塗りとは独立に出るため気づきにくいが、地図上は
  // 「解除だけ来て何も描画されていない」ように見えてしまう。Web版は
  // 多くの利用者がブラウザで見るぶん通信量より正確さを優先し、ここで
  // 先読みしておくことでこの競合をほぼ無くす
  if (!isKioskDisplay()) loadMunicipalityLayer();

  // 気象警報の巡回ループを開始する(最初は警報が無いはずなので、
  // 実質的に「定期的に確認するだけ」の待機状態から始まる)
  schedulePatrolNext(PATROL_DWELL_MS);
}

// 初期表示の計測(Performance API)。performance.getEntriesByType('mark')や
// コンソールの [qzss-perf] ログで，表示可能時刻と各データ完了時刻を比較できる．
function markInitialLoad(name) {
  try {
    performance.mark(`qzss:${name}`);
    console.log(`[qzss-perf] ${name}: ${Math.round(performance.now())}ms`);
  } catch (e) { /* 計測は失敗しても動作に影響させない */ }
}

// 低頻度データの取得．個別に失敗を分離し，失敗しても地図・主要警報の表示は継続する．
async function fetchLowPriorityJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url} の読み込みに失敗 (${res.status})`);
  return res.json();
}

// 都道府県→地方のグルーピング表(server.jsのregion_groups.jsonを返すAPI)．
// 未取得の間はweatherRegionIdが都道府県単位へフォールバックするため，
// 取得後に既存の気象表示を再計算する
async function loadRegionGroups() {
  try {
    for (const group of await fetchLowPriorityJson('/region-groups')) {
      for (const id of group.prefectureIds) prefectureIdToRegion.set(id, group);
    }
    markInitialLoad('region-groups-data');
    if (typeof renderEventsPanel === 'function') renderEventsPanel();
  } catch (err) {
    console.error('地方グループの読み込みに失敗しました(都道府県単位で表示を継続):', err);
  }
}

// 下地の湖．失敗しても地図と警報の表示は続ける
async function loadWater() {
  try {
    const geojson = await fetchLowPriorityJson('./data/water.geojson');
    const source = map.getSource('water');
    if (source) source.setData(geojson);
    markInitialLoad('water-data');
  } catch (err) {
    console.error('湖の下地データの読み込みに失敗しました:', err);
  }
}

// 洪水予報河川のうち主要な109水系相当(152河川コード)の流路(約824KB)．
// 対応していない河川はテキストのみ表示する．取得前に届いた通報は取得後に描き直す．
async function loadFloodRivers() {
  try {
    const geojson = await fetchLowPriorityJson('./data/flood_rivers.geojson');
    for (const f of geojson.features) floodRiverFeaturesByCode10.set(f.properties.code10, f);
    const source = map.getSource('flood-rivers');
    if (source) source.setData(geojson);
    floodDataLoaded = true;
    markInitialLoad('flood-rivers-data');
    replayDeferredGeoReports('flood:');
  } catch (err) {
    console.error('洪水河川データの読み込みに失敗しました(洪水はテキスト表示のまま継続):', err);
  }
}

// 日本の火山(Wikidata由来，223件)の座標．volcano_nameが一致する火山だけ火口の円を描く．
async function loadVolcanoes() {
  try {
    const json = await fetchLowPriorityJson('./data/volcanoes.json');
    for (const [name, coord] of Object.entries(json)) volcanoesByName.set(name, coord);
    volcanoDataLoaded = true;
    markInitialLoad('volcanoes-data');
    replayDeferredGeoReports('volcano:');
  } catch (err) {
    console.error('火山データの読み込みに失敗しました(火山はテキスト表示のまま継続):', err);
  }
}

// 取得前に届いていた洪水・火山の通報を，取得したデータで描き直す．
function replayDeferredGeoReports(prefix) {
  const reports = new Set();
  for (const [key, report] of deferredGeoReports) {
    if (key.startsWith(prefix)) { reports.add(report); deferredGeoReports.delete(key); }
  }
  if (!reports.size) return;
  for (const report of reports) {
    if (prefix === 'flood:') handleFloodReport(report);
    else handleVolcanoReport(report);
  }
  syncActiveEventLayers();
  renderEventsPanel();
  if (!isInitialLoad) updateCameraForActiveEvents(null);
}

// 震央地名コード→中心座標のルックアップテーブル。EEW速報等で座標が
// 直接含まれない場合の✕マーカー位置決めにのみ使う(地図レイヤーとしては
// 描画しない)。ほとんどの実際の通報はcoordinates_of_hypocenterに生の
// 座標を持つため、これが無くても大半のケースは表示できる=優先度低
let epicenterLookupLoading = false;
let epicenterLookupRetry = null;
function resolvePendingEpicenters() {
  let changed = false;
  for (const record of activeEvents.values()) {
    if (record.pendingEpicenterCode == null || record.geo.hypocenter) continue;
    if (record.earthquakeGeoExpiresAt == null || record.earthquakeGeoExpiresAt <= Date.now()) {
      record.pendingEpicenterCode = null;
      continue;
    }
    const feature = epicenterFeaturesById.get(record.pendingEpicenterCode);
    const point = feature && geometryCentroid(feature.geometry);
    if (!point) continue;
    record.geo.hypocenter = { lon: point[0], lat: point[1], label: feature.properties.name };
    record.pendingEpicenterCode = null;
    const bounds = [point[0], point[1], point[0], point[1]];
    record.bounds = record.bounds ? unionBounds([record.bounds, bounds]) : bounds;
    changed = true;
  }
  if (changed) {
    syncActiveEventLayers();
    // 初回表示の抑制中でも，地震へ追加した震源は画角に直ちに含める．
    updateCameraForActiveEvents(null);
  }
}
async function loadEpicenterLookupTable() {
  if (epicenterLookupLoading) return;
  epicenterLookupLoading = true;
  clearTimeout(epicenterLookupRetry);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch('./data/epicenter_regions.geojson', { signal: controller.signal });
    if (!res.ok) throw new Error(`epicenter HTTP ${res.status}`);
    const data = await res.json();
    for (const feature of data.features) epicenterFeaturesById.set(feature.properties.id, feature);
    resolvePendingEpicenters();
  } catch (err) {
    console.warn('震央地名データを再取得します．', err);
    epicenterLookupRetry = setTimeout(loadEpicenterLookupTable, 30000);
  } finally {
    clearTimeout(timeout);
    epicenterLookupLoading = false;
  }
}

let municipalityLayerLoaded = false;

async function loadMunicipalityLayer() {
  if (municipalityLayerLoaded) return;
  try {
    // 以前はローカルキオスク専用にさらに簡略化したデータ(25%)を使って
    // いたが、市区町村単位のLアラート(例: 奈良県十津川村のような小さい
    // 村)がまともに描画できなくなる/歪むことが実機で確認されたため、
    // 公開版と同じ精度のデータに統一する(ファイルサイズよりも正確な
    // 表示を優先する)
    const res = await fetch('./data/municipalities.geojson');
    const municipalityGeoJSON = await res.json();
    // Lアラートの市区町村コード(ex1)は「全国地方公共団体コード」(JIS X0402、
    // 先頭0埋め5桁)そのものなので、国土数値情報(N03)の行政区域データを
    // 同じコードで直接紐付けられる(名前でのあいまい一致は不要)
    for (const f of municipalityGeoJSON.features) municipalityFeaturesByCode.set(f.properties.code, f);
    if (!map.getSource('municipality-regions')) {
      // 全国約1900件をまるごとソースに入れるとMapLibre内部でのタイル化
      // コストが常時かかり続けるため、ソース自体は空で作り、実際に
      // 対象になった市区町村だけをsyncActiveEventLayersがsetDataで
      // 都度入れる(ルックアップ用のmunicipalityFeaturesByCodeとは別)
      map.addSource('municipality-regions', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
      map.addLayer({
        id: 'municipality-fill',
        type: 'fill',
        source: 'municipality-regions',
        filter: ['in', ['get', 'code'], ['literal', []]],
        paint: { 'fill-color': '#999999', 'fill-opacity': 0.6 },
      });
      map.addLayer({
        id: 'municipality-outline',
        type: 'line',
        source: 'municipality-regions',
        filter: ['in', ['get', 'code'], ['literal', []]],
        paint: { 'line-color': 'rgba(0,0,0,0.6)', 'line-width': 1.5 },
      });
      // 巡回でズームインしている対象の市区町村の輪郭を白い太線で強調する
      // (weather-focus-outlineと同じ考え方)。ただし市区町村は気象警報の
      // 対象地域より遥かに小さく入り組んだ形(隣接する区同士がすぐ近くに
      // 並ぶ等)になりやすいため、weather-focus-outline(4px)ほど太くすると
      // 形が潰れて見えてしまう。市区町村用は控えめな太さに留める
      map.addLayer({
        id: 'municipality-focus-outline',
        type: 'line',
        source: 'municipality-regions',
        filter: ['in', ['get', 'code'], ['literal', []]],
        paint: { 'line-color': '#ffffff', 'line-width': 2.5 },
      });
      // municipality-fill等はここ(非同期読み込み完了後)で末尾に追加される
      // ため、同期処理の初期化時点で先に追加していたflood-river-line
      // (震源✕の直前に配置済み)より上に来てしまい、結果的に市区町村単位の
      // Lアラート(避難指示等、最もよく使われるLアラートの形)の塗りが
      // 河川の線より上に乗って隠してしまっていた。municipality-fill/
      // outline/focus-outlineの3枚をflood-river-lineの直前まで下げ、
      // 河川(→震源✕)が常に一番上になるようにする
      if (map.getLayer('flood-river-line')) {
        for (const id of ['municipality-fill', 'municipality-outline', 'municipality-focus-outline']) {
          if (map.getLayer(id)) map.moveLayer(id, 'flood-river-line');
        }
      }
    }
    municipalityLayerLoaded = true;
    // 読み込み完了より前にLアラート(市区町村指定)が届いていた場合、
    // その時点ではポリゴンが見つからず塗りを諦めていたので、今読み
    // 込んだデータで改めて解決を試みる
    for (const record of activeEvents.values()) {
      if (!record.pendingMunicipalityCode || record.geo.municipality) continue;
      const feature = municipalityFeaturesByCode.get(record.pendingMunicipalityCode);
      if (!feature) continue;
      record.geo.municipality = { code: record.pendingMunicipalityCode, color: record.lalertColor };
      const featureBounds = geometryBounds(feature.geometry);
      record.bounds = record.bounds ? unionBounds([record.bounds, featureBounds]) : featureBounds;
      record.pendingMunicipalityCode = null;
    }
    // 降灰(9)の楕円は火山+対象市区町村を囲んで計算するため、市区町村
    // ポリゴンが未読込のうちは火山や一部の位置だけで暫定的に描いていた。
    // 読み込みが完了したここで、全対象地点を使ったより正確な楕円へ更新する
    for (const record of otherReports.values()) {
      if (!record.ashReport) continue;
      const res = computeAshFallEllipse(record.ashReport);
      if (res.ellipse) {
        record.geo.ellipse = res.ellipse;
        record.bounds = res.bounds;
      }
      if (!res.pending) record.ashReport = null;
    }
    syncActiveEventLayers();
    // 初回読み込み中(WebSocket接続直後の再送処理の途中)は、市区町村
    // ポリゴンの非同期読み込みが完了したこのタイミングで無条件にカメラを
    // 動かしてしまうと、地震・津波以外の情報でも日本全体表示から動いて
    // しまう抜け穴になる。isInitialLoadの抑制と同じ方針に揃える
    if (!isInitialLoad) updateCameraForActiveEvents(null);
  } catch (err) {
    console.error('市区町村データの読み込みに失敗しました:', err);
  }
}

const mapReady = initMap().catch(err => {
  console.error(err);
  alert('地図の初期化に失敗しました: ' + err.message);
});

// ==================================================
// WebSocket通信
// ==================================================
// server.js が静的配信・WebSocket・/ingest をすべて同じポートで
// 提供するため、ページを読み込んだのと同じオリジンに接続する
// (ローカルでもCloud Run上でもポート指定なしで動く)
// 接続が切れた場合は自動的に再接続を試みる(実機運用で長時間
// タブを開きっぱなしにしても復帰できるようにするため)
const wsProtocol = location.protocol === 'https:' ? 'wss:' : 'ws:';

// 訓練放送表示をOFF→ONに切り替えた時、既存の接続はOFF中に届いた訓練放送
// をそもそも知らない(renderReportの入口で弾かれ、activeEvents等に一切
// 記録されていないため)。サーバー側はTTLの範囲内なら保持し続けている
// ので、意図的に再接続してactiveReportsの再送を受け直す
// (reconnectForFreshTrainingReplay参照)。この再接続は「切断された」
// わけではないので、close側の3秒待ちの自動再接続とは区別する
let socket = null;
let intentionalReconnect = false;
let latestTimedReportSequence = 0;

// 再接続の待ち時間。初回は素早く(200ms)・失敗が続いたら徐々に間隔を
// 伸ばす指数バックオフにする。以前は完全ローカル版(IS_LOCAL_KIOSK)だけ
// 固定3秒のままにしていたが、ユーザーの指示によりkioskもWeb版と統一した
// (マウス操作に無関係な通信ロジックのため)。フォアグラウンド復帰時
// (visibilitychange/focus/online)の即再接続も同様にkioskへ適用する
// (常時表示のkioskではまず発火しないが、動かしても実害は無い)。
const WS_RECONNECT_MIN_MS = 200;
const WS_RECONNECT_MAX_MS = 5000;
let reconnectTimer = null;
let reconnectDelay = WS_RECONNECT_MIN_MS;

function scheduleReconnect() {
  clearTimeout(reconnectTimer);
  console.warn(`WebSocket切断、${reconnectDelay}ms後に再接続します`);
  reconnectTimer = setTimeout(connectWebSocket, reconnectDelay);
  reconnectDelay = Math.min(reconnectDelay * 2, WS_RECONNECT_MAX_MS);
}

// フォアグラウンド復帰・ネットワーク復帰時に、切れていれば即再接続する。
// 既に接続中/接続済みなら何もしない。
function reconnectNow() {
  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) return;
  clearTimeout(reconnectTimer);
  reconnectDelay = WS_RECONNECT_MIN_MS;
  connectWebSocket();
}

function connectWebSocket() {
  // bootstrapの読込失敗時も，本番WebSocketへ接続しない．
  if (IS_TEST_SANDBOX) return;
  socket = new WebSocket(`${wsProtocol}//${location.host}`);
  const openedSocket = socket;

  socket.addEventListener('open', () => {
    if (socket !== openedSocket) return;
    console.log('✅ WebSocket接続できました');
    reconnectDelay = WS_RECONNECT_MIN_MS; // 次回切断時にまた素早く再接続できるよう戻す
    wsConnectedAt = Date.now();
    updateConnectionStatus('online');
    clearAllActiveEvents();
    if (voiceAnnouncer?.enabled) voiceAnnouncer.hold();
    // 初回・再接続とも再送が落ち着いてから表示先を再判定する．再接続で
    // 古い地域表示だけが残り，巡回タイマーの次回実行まで戻らないのを防ぐ．
    setTimeout(() => {
      if (socket !== openedSocket || openedSocket.readyState !== WebSocket.OPEN) return;
      isInitialLoad = false;
      schedulePatrolNext(0);
    }, INITIAL_LOAD_SETTLE_MS);
  });

  socket.addEventListener('error', (err) => {
    console.error('❌ WebSocketエラー:', err);
  });

  socket.addEventListener('close', () => {
    if (intentionalReconnect) {
      intentionalReconnect = false;
      connectWebSocket();
      return;
    }
    updateConnectionStatus('reconnecting');
    scheduleReconnect();
  });

  socket.addEventListener('message', async (event) => {
    // ブラウザ内の経過時間だけを単調時計で測る．他機器の時計とは差し引かない．
    const clientMessageReceivedAt = performance.now();
    // キオスクは画面を何週間も再読み込みせずに開きっぱなしにするため、
    // 受信のたびに生のペイロード全体(raw/description等を含む数百バイト~)
    // をコンソールに残し続けるのは無駄に大きい。中身の確認用途としては
    // 先頭だけで十分なので切り詰める
    console.log('ブラウザ受信:', event.data.slice(0, 300));

    let report;
    try {
      report = JSON.parse(event.data);
    } catch (e) {
      console.warn('JSONとして解釈できないメッセージを受信:', event.data);
      return;
    }

    if (report.type === 'ReceiverStatus' || report.type === 'Heartbeat') {
      noteReceiverHeartbeat(report, report.type === 'ReceiverStatus' ? report.ageMs : 0);
      return;
    }

    // Discordの/set_training_broadcastsで設定が変わった通知。/configは
    // ページ読み込み時にしか見ていないため、そのままだと「OFFにしたのに
    // 今表示中の訓練放送が消えない」ことになる。再取得して、OFFに
    // なっていれば表示中のものも即座にクリアする
    if (report.type === 'TrainingBroadcastSettingChanged') {
      const wasOff = !showTrainingBroadcasts;
      await loadShowTrainingBroadcastsSetting();
      clearActiveTrainingContent();
      // OFF→ONに変わった場合: OFF中に届いていた(renderReportの入口で
      // 弾かれ、画面には一切反映されていなかった)訓練放送を取りこぼした
      // ままになる。サーバー側はTTLの間activeReportsを保持しているので、
      // 再接続してその再送を受け直し、今度はONとして正しく表示する
      if (wasOff && showTrainingBroadcasts) {
        intentionalReconnect = true;
        socket.close();
      }
      return;
    }

    if (report.type === 'LocalReportsReset') {
      await mapReady;
      clearAllActiveEvents();
      voiceAnnouncer?.reset();
      lastCameraFit = null;
      schedulePatrolNext(0);
      return;
    }

    if (report.type === 'InformationCategorySettingChanged') {
      const before = informationCategorySettings;
      await loadShowTrainingBroadcastsSetting();
      await mapReady;
      clearDisabledInformationCategories();
      if ((!before.weatherEnabled && informationCategorySettings.weatherEnabled)
        || (!before.volcanoEnabled && informationCategorySettings.volcanoEnabled)) {
        intentionalReconnect = true;
        socket.close();
      }
      return;
    }

    // Discordの/set_lalertで設定が変わった通知。TrainingBroadcastSettingChanged
    // と同じ考え方(OFF→ONならactiveReportsの再送を受け直す)
    if (report.type === 'LalertSettingChanged') {
      const wasOff = !lalertEnabled;
      await loadShowTrainingBroadcastsSetting();
      clearActiveLalertContent();
      if (wasOff && lalertEnabled) {
        intentionalReconnect = true;
        socket.close();
      }
      return;
    }

    await mapReady;
    // データ読込待ちも寿命に含める．期限直前の再送を期限後に描画しない．
    report.display_transport_delay_ms = performance.now() - clientMessageReceivedAt;
    report.replay_age_ms = (Number.isFinite(report.replay_age_ms) ? report.replay_age_ms : 0)
      + report.display_transport_delay_ms;
    let displayResult;
    try { displayResult = renderReport(report); }
    catch (err) {
      console.error('通報の表示処理に失敗しました．', err);
      displayResult = { status: 'error', reason: 'render-failed' };
    }
    const timingSequence = ++latestTimedReportSequence;

    // ブラウザ内の処理時間だけを単調時計で測る．表示準備はrAFで別に測る．
    if (report.client_timestamps) {
      const clientProcessingMs = Math.round((performance.now() - clientMessageReceivedAt) * 1000) / 1000;
      // sentence/raw/message/nmeaは同じ信号の別エンコーディングに過ぎず
      // ダッシュボードでの内容確認には不要なので除外する(このためだけに
      // ペイロードを膨らませたくない)
      const { sentence, raw, message, nmea, client_timestamps, ...reportSummary } = report;
      const timestamps = {
        ...report.client_timestamps,
        client_processing_ms: clientProcessingMs,
        client_version: window.QZSS_APP_VERSION,
        display_result: displayResult,
        isTestData: !!report.is_test_data,
        // 同じ電文を複数ブラウザが描画しても，最初の計測だけを履歴へ残す．
        // DCRのrawはプリアンブルと衛星番号を除いた内容なので再送でも一致する．
        reportKey: typeof raw === 'string' && /^[0-9a-f]+$/i.test(raw)
          ? `dcr:${raw.toLowerCase()}:${report.information_type_no ?? ''}` : null,
        reportSummary,
      };
      // 二度目のフレーム要求まで待ち，描画候補が画面へ渡るまでの時間を測る．
      // 非表示タブではrAFが停止するため，計測を省略する．画素の表示時刻ではない．
      if (timestamps.schema_version === 2 && displayResult.status === 'applied' && !document.hidden) {
        timestamps.client_visual_ready_ms = await new Promise((resolve) => {
          let settled = false;
          const finish = (value) => { if (!settled) { settled = true; resolve(value); } };
          const timeout = setTimeout(() => finish(null), 2000);
          requestAnimationFrame(() => requestAnimationFrame(() => {
            clearTimeout(timeout);
            finish(timingSequence === latestTimedReportSequence
              ? Math.max(clientProcessingMs,
                Math.round((performance.now() - clientMessageReceivedAt) * 1000) / 1000)
              : null);
          }));
        });
      }
      // The stream host reads this bounded，non-secret ring through local CDP．
      globalThis.QZSS_RENDER_TIMINGS = [...(globalThis.QZSS_RENDER_TIMINGS || []).slice(-9), {...timestamps, recordedAt: Date.now()}];
      fetch('/client-timing', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(timestamps),
      }).catch(() => {});
    }
  });
}

connectWebSocket();

// フォアグラウンド復帰・ネットワーク復帰の瞬間に、切れていれば即再接続する
// (バックオフ待ちをスキップ)。以前はWeb版限定だったが、kioskにも統一した
// (常時表示のkioskではまず発火しないだけで、登録しても実害は無い)。
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') reconnectNow();
});
window.addEventListener('focus', reconnectNow);
window.addEventListener('online', reconnectNow);
window.addEventListener('pageshow', reconnectNow); // iOS: bfキャッシュからの復帰

// ==================================================
// PWA: Service Worker登録(ホーム画面追加・オフラインでの見た目表示用)
// ==================================================
let swRegistration = null;
// ローカルキオスクはホーム画面追加もプッシュ通知も使わないため、
// Service Worker登録自体を省略する(インストール・キャッシュ管理の
// バックグラウンド処理が無くなる分、非力な端末には軽くなる)
if ('serviceWorker' in navigator && !IS_LOCAL_KIOSK && !IS_TEST_SANDBOX) {
  window.addEventListener('load', async () => {
    try {
      swRegistration = await navigator.serviceWorker.register('./sw.js');
      initPushNotificationButton();
    } catch (err) {
      console.warn('Service Workerの登録に失敗しました:', err);
    }
  });
}

if (IS_TEST_SANDBOX && window.QzssSandbox) {
  window.QzssSandbox.attach(async (command) => {
    await mapReady;
    await loadShowTrainingBroadcastsSetting();
    isInitialLoad = false;
    if (command.reset) {
      clearAllActiveEvents();
      voiceAnnouncer?.reset();
      lastCameraFit = null;
      const view = getDefaultView();
      map.jumpTo({ center: view.center, zoom: view.zoom });
    }
    const results = (command.reports || []).map(report => renderReport(report));
    refreshStatusPill();
    return results;
  }, mapReady);
}

// 手動シナリオはlocalhostの隔離画面だけに置く．本番へ電文を送信しない．
if (IS_TEST_SANDBOX && ['localhost', '127.0.0.1'].includes(location.hostname)
    && new URLSearchParams(location.search).get('lalert-preview') === '1') {
  mapReady.then(() => {
    const controls = document.createElement('div');
    controls.className = 'lalert-preview-controls';
    const label = document.createElement('strong'); label.textContent = 'ローカル検証・疑似データ';
    controls.append(label);
    const button = (name, action) => {
      const element = document.createElement('button');
      element.type = 'button'; element.textContent = name;
      element.addEventListener('click', action); controls.append(element);
    };
    let serial = 0;
    const sample = (index, overrides = {}) => ({
      type: 'QzssDcxLAlert', a1_message_type: 'Alert', a4_hazard_type: index % 2 ? 'Flood' : 'Rainfall',
      a5_severity: index % 3 ? 'Severe' : 'Extreme', ex1_target_area_code_raw: 12000 + index,
      ex1_target_area_ja: ['千葉県印西市', '東京都江東区', '神奈川県横浜市', '埼玉県川口市', '茨城県水戸市'][index % 5],
      a11_japanese_library_ja: '河川の水位が上昇しています．自治体からの避難情報を確認し，安全な場所へ移動してください．',
      a8_hazard_duration: 'Duration < 6H', ...overrides,
    });
    const add = report => { lalertEnabled = true; renderReport(report); };
    button('1件受信', () => add(sample(++serial)));
    button('5件受信', () => { for (let n = 0; n < 5; n++) add(sample(++serial)); });
    button('更新', () => add(sample(serial, { a11_japanese_library_ja: '【更新】避難所が開設されました．安全を確認して移動してください．' })));
    button('解除', () => add(sample(serial, { a1_message_type: 'All Clear' })));
    button('訓練除外', () => { const result = renderReport(sample(++serial, { report_classification_no: 7 }));
      label.textContent = `ローカル検証・訓練は${result.status === 'skipped' ? '除外' : '要確認'}`; });
    button('一覧プレビュー', () => { lalertManager.setDisasterActive(false);
      lalertManager.calmSince = Date.now() - 31 * 60000; lalertManager.tick(); });
    button('地震で即復帰', () => renderReport({
      type: 'QzssDcReportJmaEarthquakeEarlyWarning', disaster_category_no: 1,
      disaster_category: '緊急地震速報', report_classification_no: 1, information_type_no: 0,
      is_test_data: true, raw: `local-preview-eew-${Date.now()}`,
      occurrence_time_of_earthquake: new Date().toISOString(), seismic_epicenter_raw: 350,
      seismic_epicenter: '東海地方（ローカル検証）', coordinates_of_hypocenter: {
        lat_d: 34, lat_m: 0, lat_s: 0, lat_ns: 0, lon_d: 137, lon_m: 0, lon_s: 0, lon_ew: 0,
      }, eew_forecast_regions_raw: [27, 28], eew_forecast_regions: ['静岡', '愛知'],
      seismic_intensity_lower_limit: '震度5弱', seismic_intensity_lower_limit_raw: 6,
      seismic_intensity_upper_limit: '震度6弱', seismic_intensity_upper_limit_raw: 8,
      magnitude: '6.5', depth_of_hypocenter: '20km',
    }));
    button('リセット', () => { clearAllActiveEvents(); lalertManager.setDisasterActive(false); });
    document.body.append(controls);
  });
}

// ==================================================
// プッシュ通知
// iOSでは「ホーム画面に追加したPWA」からのユーザー操作(ボタン押下)を
// 起点にした購読リクエストが必須なため、自動購読はせずボタンで行う。
// ==================================================
function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = atob(base64);
  return Uint8Array.from([...rawData].map((c) => c.charCodeAt(0)));
}

async function initPushNotificationButton() {
  const button = document.getElementById('notify_button');
  if (!button) return;

  if (IS_LOCAL_KIOSK) {
    button.style.display = 'none';
    return;
  }

  if (!('PushManager' in window) || !swRegistration) {
    button.disabled = true;
    button.title = 'この環境ではプッシュ通知に対応していません';
    return;
  }

  const existing = await swRegistration.pushManager.getSubscription();
  updateNotifyButton(button, !!existing);

  button.addEventListener('click', async () => {
    const current = await swRegistration.pushManager.getSubscription();
    if (current) {
      await unsubscribePush(current);
      updateNotifyButton(button, false);
      return;
    }
    const ok = await subscribePush();
    updateNotifyButton(button, ok);
  });
}

function updateNotifyButton(button, isOn) {
  button.textContent = isOn ? '通知ON' : '通知OFF';
  button.classList.toggle('notify-on', isOn);
  button.title = isOn ? '通知ON' : '通知OFF';
}

async function subscribePush() {
  try {
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') {
      alert('通知が許可されませんでした。端末の設定から通知を許可してください。');
      return false;
    }
    const res = await fetch('./push/vapid-public-key');
    const { publicKey, enabled } = await res.json();
    if (!enabled || !publicKey) {
      alert('サーバー側でプッシュ通知が設定されていません。');
      return false;
    }
    const subscription = await swRegistration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(publicKey),
    });
    await fetch('./push/subscribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(subscription),
    });
    return true;
  } catch (err) {
    console.error('プッシュ通知の購読に失敗しました:', err);
    alert('通知の設定に失敗しました: ' + err.message);
    return false;
  }
}

async function unsubscribePush(subscription) {
  try {
    await fetch('./push/unsubscribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ endpoint: subscription.endpoint }),
    });
    await subscription.unsubscribe();
  } catch (err) {
    console.error('プッシュ通知の解除に失敗しました:', err);
  }
}

// ==================================================
// 音声アナウンス(公開サイトとYouTube配信の画面だけ．キオスクでは読み込まない)
// 最初からONで，切り替えボタンは置かない．ブラウザは利用者が操作するまで音を
// 出せないため，公開サイトでは画面のどこかを最初に押した時点から鳴る．
// 配信用のChromeは?voice=1で開き，自動再生を許可して起動する．
// ==================================================
const IS_VOICE_STREAM = new URLSearchParams(location.search).get('voice') === '1';

async function initVoiceAnnouncer() {
  if (isKioskDisplay()) return;
  await new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = './voice-announcer.js'; script.onload = resolve; script.onerror = reject;
    document.head.append(script);
  });
  const player = new VoiceAnnouncer.ClipPlayer({ suspendWhenIdle: IS_VOICE_STREAM });
  const announcer = new VoiceAnnouncer.Announcer({ getEvents: () => displayStore.events.values(), player, eewDisplay: EewDisplay });
  voiceAnnouncer = announcer;
  await player.open();
  if (IS_VOICE_STREAM) {
    // 配信の画面には，音声の利用条件であるクレジットを表示する．
    const credit = document.getElementById('voice_credit');
    credit.textContent = `音声：${player.credit}`;
    credit.hidden = false;
  }
  player.context.onstatechange = () => { if (player.ready()) announcer.schedule(0); };
  // iOSでは他のアプリの音などで止まることがあるため，操作のたびに再開を試みる．
  for (const type of ['pointerup', 'touchend', 'keydown']) document.addEventListener(type, () => player.unlock(), { passive: true });
  announcer.enable();
  announcer.hold();
}
initVoiceAnnouncer().catch(err => console.error('音声アナウンスの準備に失敗しました．', err));

// ==================================================
// キオスク表示向け: マウスカーソルを一定時間動かさなかったら隠す
// (操作する人がいない常設ディスプレイで、カーソルが映ったままだと
// 見栄えが悪いため)。一般公開ページの通常の閲覧者には影響しないよう、
// ローカルキオスク(localhostアクセス)限定にする。
// なお実機(Pi、labwc)ではこのCSSベースの非表示は効かなかった
// (カーソルがWayland/XWayland compositor側の描画のため、ページの
// CSSでは制御できない)。実機側はunclutter-xfixesで別途対応済みだが、
// 将来他のOS/ブラウザでkiosk表示する場合の保険として残しておく
// ==================================================
if (IS_LOCAL_KIOSK) {
  const CURSOR_HIDE_DELAY_MS = 3000;
  let cursorHideTimer = null;
  const resetCursorHideTimer = () => {
    document.body.classList.remove('cursor-hidden');
    clearTimeout(cursorHideTimer);
    cursorHideTimer = setTimeout(() => {
      document.body.classList.add('cursor-hidden');
    }, CURSOR_HIDE_DELAY_MS);
  };
  document.addEventListener('mousemove', resetCursorHideTimer);
  resetCursorHideTimer();
}
