// ローカル検証用の合成テストデータ．デコード後の形式で，実電文ではない．
// 本番と同じTTLで動かすため is_test_data は付けない(付けるとTTLが60秒になり，
// Lアラートは無視される)．送り先はローカルの /ingest だけ．
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const DATA = path.join(__dirname, '../../public/data');
const load = name => JSON.parse(fs.readFileSync(path.join(DATA, name)));
const epicenters = new Map(load('epicenter_regions.geojson').features.map(f => [f.properties.name, f.properties.id]));
const tsunamiNames = new Map(load('tsunami_regions.geojson').features.map(f => [f.properties.code, f.properties.name]));
const weatherNames = new Map(load('weather_regions.geojson').features.map(f => [f.properties.code, f.properties.name]));
// 受信機のデコーダが出す対象地域名(コード順)．
const EEW_REGION_NAMES = ('北海道道央 北海道道南 北海道道北 北海道道東 青森 岩手 宮城 秋田 山形 福島 茨城 栃木 群馬 埼玉 千葉 東京 '
  + '伊豆諸島 小笠原 神奈川 新潟 富山 石川 福井 山梨 長野 岐阜 静岡 愛知 三重 滋賀 京都 大阪 兵庫 奈良 和歌山 鳥取 島根 岡山 広島 '
  + '山口 徳島 香川 愛媛 高知 福岡 佐賀 長崎 熊本 大分 宮崎 鹿児島 奄美(群島) 沖縄本島 大東島 宮古島 八重山 北海道 東北 関東 '
  + '伊豆諸島 小笠原 北陸 甲信 東海 近畿 中国 四国 九州 奄美(群島) 沖縄').split(' ');
const prefectureNames = new Map(load('prefectures.geojson').features.map(f => [f.properties.id, f.properties.name]));
const rivers = load('flood_rivers.geojson').features;

const BASE = { report_classification_no: 1, report_classification: '最優先', information_type_no: 0,
  information_type: '発表', satellite_id: 56, satellite_prn: 184 };
const INTENSITY = { 1: '震度4未満', 2: '震度4', 3: '震度5弱', 4: '震度5強', 5: '震度6弱', 6: '震度6強', 7: '震度7' };
const DURATION = { short: 'Duration < 6H', mid: '6H <= Duration < 12H', long: '12H <= Duration < 24H' };
const SEVERITY = { Extreme: 'Extreme - Extraordinary threat', Severe: 'Severe - Significant threat',
  Moderate: 'Moderate - Possible threat', Unknown: 'Unknown' };

const cases = [];
let group = '';
function add(name, steps, { note = '', requires = [] } = {}) {
  const id = `lab-${String(cases.length + 1).padStart(3, '0')}`;
  cases.push({ id, group, name, note, requires,
    steps: steps.map(step => (step.report ? step : { delayMs: 0, report: step })) });
}
const after = (delayMs, report) => ({ delayMs, report });
const cancel = report => ({ ...report, information_type_no: 2, information_type: '取消' });
const update = (report, changes) => ({ ...report, information_type_no: 1, information_type: '訂正', ...changes });
const training = report => ({ ...report, report_classification_no: 7, report_classification: '訓練/試験' });

function dms(lon, lat) {
  const split = value => { const a = Math.abs(value); const d = Math.floor(a); return [d, Math.round((a - d) * 60)]; };
  const [latD, latM] = split(lat); const [lonD, lonM] = split(lon);
  return { lat_d: latD, lat_m: latM, lat_s: 0, lat_ns: lat < 0 ? 1 : 0,
    lon_d: lonD, lon_m: lonM, lon_s: 0, lon_ew: lon < 0 ? 1 : 0 };
}

// quake: {key, name, lon, lat, depth, mag}．同じkeyの電文は同じ地震として扱う．
function quakeBase(q) {
  const code = epicenters.get(q.name);
  return { ...BASE, _quake: q.key || q.name, seismic_epicenter: q.name,
    ...(code != null ? { seismic_epicenter_raw: code } : {}),
    ...(q.lon != null ? { coordinates_of_hypocenter: dms(q.lon, q.lat) } : {}),
    depth_of_hypocenter: `${q.depth}km`, depth_of_hypocenter_raw: q.depth,
    magnitude: q.mag.toFixed(1), magnitude_raw: Math.round(q.mag * 10) };
}
const eew = (q, regions, lower, upper, extra = {}) => ({ ...quakeBase(q), type: 'QzssDcReportJmaEarthquakeEarlyWarning',
  disaster_category_no: 1, disaster_category: '緊急地震速報',
  eew_forecast_regions_raw: regions, eew_forecast_regions: regions.map(code => EEW_REGION_NAMES[code - 1]),
  seismic_intensity_lower_limit: INTENSITY[lower], seismic_intensity_lower_limit_raw: lower + 3,
  seismic_intensity_upper_limit: INTENSITY[upper], seismic_intensity_upper_limit_raw: upper + 3,
  notifications_on_disaster_prevention: ['強い揺れに警戒してください．(テストデータ)'], ...extra });
const hypocenter = (q, extra = {}) => ({ ...quakeBase(q), type: 'QzssDcReportJmaHypocenter',
  disaster_category_no: 2, disaster_category: '震源', ...extra });
const intensity = (q, pairs) => ({ ...quakeBase(q), type: 'QzssDcReportJmaSeismicIntensity',
  disaster_category_no: 3, disaster_category: '震度',
  prefectures_raw: pairs.map(p => p[0]), prefectures: pairs.map(p => prefectureNames.get(p[0])),
  seismic_intensities_raw: pairs.map(p => p[1]), seismic_intensities: pairs.map(p => INTENSITY[p[1]]) });
const WARNING = { 2: '津波警報解除', 3: '津波警報', 4: '大津波警報', 5: '大津波警報：発表', 15: 'その他の警報', 1: '津波なし' };
const tsunami = (warning, regions, height = [4, 5].includes(warning) ? '10m' : '3m', extra = {}) => ({ ...BASE, type: 'QzssDcReportJmaTsunami',
  disaster_category_no: 5, disaster_category: '津波',
  tsunami_warning_code_raw: warning, tsunami_warning_code: WARNING[warning],
  tsunami_forecast_regions_raw: regions, tsunami_forecast_regions: regions.map(c => tsunamiNames.get(c)),
  tsunami_heights: regions.map(() => height), expected_tsunami_arrival_times: regions.map(() => null), ...extra });
const pacificTsunami = (potential, extra = {}) => ({ ...BASE, type: 'QzssDcReportJmaNorthwestPacificTsunami',
  disaster_category_no: 6, disaster_category: '北西太平洋津波', tsunamigenic_potential_raw: potential, ...extra });
// 受信機は電文全体を整形した文章(description)を送る．長い本文は複数ページに分かれ，
// そろうまでは「受信中」と表示される．
const NANKAI_SERIAL = { 1: '調査中A', 4: '巨大地震警戒', 5: '巨大地震注意', 6: '調査終了' };
const nankai = (serial, text, page = 1, total = 1) => ({ ...BASE, type: 'QzssDcReportJmaNankaiTroughEarthquake',
  disaster_category_no: 4, disaster_category: '南海トラフ地震',
  information_serial_code_raw: serial, information_serial_code: NANKAI_SERIAL[serial], page_number: page, total_page: total,
  description: ['防災気象情報(南海トラフ地震)(発表)(最優先)', '南海トラフ地震に関連する情報が発表されました。', '',
    '発表時刻: (テストデータ)', `地震関連情報: ${NANKAI_SERIAL[serial]}`, text].join('\n') });
const lalert = (hazard, severity, area, extra = {}) => ({ ...BASE, type: 'QzssDcxLAlert', a1_message_type: 'Alert',
  a4_hazard_type: hazard, a4_hazard_type_raw: 1, a5_severity: SEVERITY[severity], a8_hazard_duration: DURATION.short,
  ...(area ? { ex1_target_area_code_raw: area[0], ex1_target_area_ja: area[1], a11_japanese_library_ja: area[2] || '' } : {}),
  ...extra });
const ellipse = (lat, lon, major, minor = major, azimuth = 0) => ({ a12_ellipse_centre_latitude: lat,
  a13_ellipse_centre_longitude: lon, a14_ellipse_semi_major_axis: major, a15_ellipse_semi_minor_axis: minor,
  a16_ellipse_azimuth: azimuth });
const allClear = report => ({ ...report, a1_message_type: 'All Clear' });
const jalert = (hazard, areas, extra = {}) => ({ ...BASE, type: 'QzssDcxJAlert', dcx_message_type: 'J-Alert',
  _onset: `${hazard}|${areas.join(',')}`, a1_message_type: 'Alert', a4_hazard_type: hazard, a4_hazard_type_raw: 1,
  a5_severity: SEVERITY.Extreme, a8_hazard_duration: DURATION.short, ex9_target_area_list_ja: areas, ...extra });

const weather = (codes, kinds, extra = {}) => ({ ...BASE, type: 'QzssDcReportJmaWeather', disaster_category_no: 10,
  disaster_category: '気象', weather_forecast_regions_raw: codes,
  weather_forecast_regions: codes.map(c => weatherNames.get(c) || String(c)),
  weather_related_disaster_sub_categories: kinds, ...extra });
const volcano = (name, code, label) => ({ ...BASE, type: 'QzssDcReportJmaVolcano', disaster_category_no: 8,
  disaster_category: '火山', volcano_name: name, volcano_name_raw: name,
  volcanic_warning_code_raw: code, volcanic_warning_code: label, description: `${name} ${label} (テストデータ)` });
const ash = (name, municipalities, warning = 2, label = '多量の降灰') => ({ ...BASE, type: 'QzssDcReportJmaAshFall',
  disaster_category_no: 9, disaster_category: '降灰', volcano_name: name, volcano_name_raw: name,
  local_governments_raw: municipalities.map(m => m[0] * 100), local_governments: municipalities.map(m => m[1]),
  ash_fall_warning_codes_raw: municipalities.map(() => warning), ash_fall_warning_codes: municipalities.map(() => label),
  expected_ash_fall_times: municipalities.map(() => 1) });

// 指定地点の最寄りの洪水予報河川を選ぶ．
function riverCode(lon, lat) {
  let best = null;
  for (const feature of rivers) {
    for (const line of feature.geometry.coordinates) for (const [x, y] of line) {
      const d = (x - lon) ** 2 + (y - lat) ** 2;
      if (!best || d < best.d) best = { d, code: Number(feature.properties.code10) };
    }
  }
  return best.code * 100 + 1;
}
const flood = (list, level = 3) => ({ ...BASE, type: 'QzssDcReportJmaFlood', disaster_category_no: 11,
  disaster_category: '洪水', flood_forecast_regions_raw: list.map(([, lon, lat]) => riverCode(lon, lat)),
  flood_forecast_regions: list.map(r => `${r[0]}付近の河川(テスト)`),
  flood_warning_levels_raw: list.map(() => level),
  flood_warning_levels: list.map(() => ({ 2: '氾濫警戒情報', 3: '氾濫危険情報', 4: '氾濫発生情報' })[level]) });

// ---- 国内の地震 ----
const Q = {
  tokyo: { name: '東京都２３区', lon: 139.75, lat: 35.68, depth: 30, mag: 7.3 },
  nankai: { name: '三重県南東沖', key: '南海トラフ', lon: 136.2, lat: 33.0, depth: 20, mag: 9.0 },
  hyuga: { name: '日向灘', lon: 132.0, lat: 32.0, depth: 30, mag: 7.1 },
  sanriku: { name: '三陸沖', lon: 143.5, lat: 38.3, depth: 20, mag: 8.2 },
  miyagi: { name: '宮城県沖', lon: 142.0, lat: 38.3, depth: 50, mag: 6.9 },
  kumamoto: { name: '熊本県熊本地方', lon: 130.76, lat: 32.75, depth: 10, mag: 6.5 },
  noto: { name: '石川県能登地方', lon: 137.27, lat: 37.5, depth: 10, mag: 7.6 },
  iburi: { name: '胆振地方中東部', lon: 142.0, lat: 42.7, depth: 40, mag: 6.7 },
  osaka: { name: '大阪府北部', lon: 135.62, lat: 34.84, depth: 13, mag: 6.1 },
  okinawa: { name: '沖縄本島近海', lon: 128.3, lat: 26.6, depth: 40, mag: 6.4 },
  nagano: { name: '長野県北部', lon: 137.9, lat: 36.7, depth: 5, mag: 6.2 },
  tottori: { name: '鳥取県中部', lon: 133.85, lat: 35.38, depth: 11, mag: 6.6 },
  deep: { name: '小笠原諸島西方沖', lon: 140.5, lat: 27.9, depth: 682, mag: 7.9 },
  hokkaidoEast: { name: '根室半島南東沖', lon: 146.3, lat: 43.0, depth: 40, mag: 7.4 },
  hokkaidoEastOff: { name: '北海道東方沖', lon: 147.0, lat: 43.7, depth: 40, mag: 7.2 },
};
const DOMESTIC = [
  ['首都直下', Q.tokyo, [11, 12, 15, 16, 19], 5, 7, [[13, 7], [11, 6], [12, 6], [14, 5], [8, 3]]],
  ['南海トラフ', Q.nankai, [64, 65, 67, 68], 6, 7, [[24, 7], [30, 7], [39, 6], [22, 6], [23, 6], [27, 5], [45, 5]]],
  ['日向灘', Q.hyuga, [44, 49, 67, 68], 3, 5, [[45, 5], [44, 3], [46, 3], [38, 2]]],
  ['三陸沖', Q.sanriku, [7, 8, 58], 4, 6, [[3, 5], [4, 5], [2, 3], [7, 2]]],
  ['宮城県沖', Q.miyagi, [8, 11], 3, 4, [[4, 4], [3, 3], [7, 2]]],
  ['熊本', Q.kumamoto, [47], 5, 7, [[43, 7], [44, 3], [45, 2], [40, 2]]],
  ['能登半島', Q.noto, [22, 62], 6, 7, [[17, 7], [16, 4], [15, 5], [18, 2]]],
  ['北海道胆振', Q.iburi, [3, 57], 5, 6, [[1, 7]]],
  ['大阪府北部', Q.osaka, [31, 32, 34], 3, 5, [[27, 5], [26, 3], [28, 2], [29, 2]]],
  ['沖縄本島近海', Q.okinawa, [53, 70], 3, 4, [[47, 4]]],
  ['長野県北部', Q.nagano, [25, 63], 4, 5, [[20, 5], [15, 3]]],
  ['鳥取県中部', Q.tottori, [36, 66], 4, 6, [[31, 6], [33, 3], [32, 2]]],
];
group = '緊急地震速報';
for (const [label, q, regions, lower, upper] of DOMESTIC) add(`${label} 緊急地震速報`, [eew(q, regions, lower, upper)]);
add('首都直下 第1報→第2報(震度と地域が拡大)', [eew(Q.tokyo, [16], 3, 5),
  after(4000, update(eew(Q.tokyo, [11, 12, 15, 16, 19], 5, 7)))], { note: '同じ地震は1枚のカードに更新される．' });
add('日向灘 発表→取消', [eew(Q.hyuga, [44, 49], 3, 5), after(6000, cancel(eew(Q.hyuga, [44, 49], 3, 5)))],
  { note: '6秒後に表示が消える．' });
add('仮定震源(PLUM法)の緊急地震速報', [eew({ ...Q.kumamoto, mag: 1.0, depth: 10 }, [47], 3, 4, { assumptive: true })],
  { note: 'M・深さは未推定と表示される．' });
add('深発地震(小笠原)で関東が揺れる', [eew(Q.deep, [11, 12, 15, 16, 19], 2, 3)],
  { note: '遠い震源と対象地域の両方が画面に入る．' });
add('緊急地震速報 全国規模(地方コード)', [eew(Q.nankai, [59, 62, 63, 64, 65, 66, 67, 68], 4, 7)]);

group = '震度・震源';
for (const [label, q, , , , pairs] of DOMESTIC) add(`${label} 震度速報`, [intensity(q, pairs)]);
for (const [label, q] of DOMESTIC.slice(0, 4)) add(`${label} 震源に関する情報`, [hypocenter(q)]);
add('熊本 EEW→震度→震源(一連)', [eew(Q.kumamoto, [47], 5, 7),
  after(5000, intensity(Q.kumamoto, [[43, 7], [40, 3]])), after(10000, hypocenter(Q.kumamoto))],
  { note: '段階が進むと同じ地震のカードが置き換わる．' });
add('震度が先，震源が後から届く', [intensity(Q.miyagi, [[4, 4], [3, 3]]), after(5000, hypocenter(Q.miyagi))],
  { note: '後から震源・M・深さが追記される．' });
add('北海道東方沖 津波情報の震源(震央未設定・発生時刻1分差)', [eew(Q.hokkaidoEastOff, [4, 58], 3, 4),
  after(3000, intensity(Q.hokkaidoEastOff, [[1, 4], [2, 2], [3, 2]])), after(3000, hypocenter(Q.hokkaidoEastOff)),
  after(3000, pacificTsunami(1)),
  after(3000, { ...hypocenter(Q.hokkaidoEastOff), seismic_epicenter_raw: 0, seismic_epicenter: '未設定(北西太平洋津波情報)',
    depth_of_hypocenter: '不明', depth_of_hypocenter_raw: null, _quakeShiftMs: -60000 })],
  { note: '2026-12-18の実例．震源の電文が2通来ても地震のカードは1枚で，震央名と深さ40kmが残る．' });
add('震度7を全国の多数の県で', [intensity(Q.nankai, Array.from({ length: 47 }, (_, i) => [i + 1, (i % 7) + 1]))],
  { note: '全階級の色を一度に確認する．' });

group = '遠地地震(日本から離れた震源)';
const FAR = [
  ['チリ中部沖', '南米西部', -72.9, -35.9, 8.8], ['アラスカ・アリューシャン', 'アリューシャン列島', -178.0, 51.5, 8.0],
  ['カムチャツカ', 'カムチャツカ半島付近', 160.0, 52.9, 8.7], ['インドネシア・スマトラ', 'インドネシア付近', 95.9, 3.3, 9.0],
  ['トンガ', '南太平洋', -174.8, -20.5, 8.1], ['メキシコ', '中米', -99.0, 17.0, 7.6],
  ['アメリカ西海岸', '北米西部', -124.6, 40.4, 7.2], ['ペルー', '南米西部', -76.5, -13.4, 8.0],
  ['ニュージーランド', 'ニュージーランド付近', 178.2, -37.8, 7.8], ['台湾東部', '台湾付近', 121.6, 23.8, 7.4],
  ['フィリピン・ミンダナオ', 'フィリピン付近', 126.6, 7.5, 7.6], ['マリアナ', 'マリアナ諸島', 145.5, 17.0, 7.3],
  ['トルコ', '中東', 37.0, 37.2, 7.8], ['地中海', '地中海', 22.0, 36.0, 6.9], ['南極付近', '南極付近', 140.0, -63.0, 7.0],
  ['中米(日付変更線の東)', '北東太平洋', -130.0, 20.0, 7.1],
].map(([label, name, lon, lat, mag]) => [label, { name, key: label, lon, lat, depth: 30, mag }]);
for (const [label, q] of FAR) add(`${label} M${q.mag.toFixed(1)} 震源`, [hypocenter(q)],
  { note: '震源と日本の両方が入る範囲になる．' });
add('遠地地震→日本の太平洋岸に津波注意(チリ)', [hypocenter(FAR[0][1]),
  after(5000, tsunami(15, [100, 210, 220, 310, 380, 400, 530, 610, 760], '1m'))]);
add('遠地地震が2件同時(チリとスマトラ)', [hypocenter(FAR[0][1]), after(3000, hypocenter(FAR[3][1]))]);
add('国内の地震と遠地地震が同時', [hypocenter(FAR[2][1]), after(3000, intensity(Q.kumamoto, [[43, 5], [40, 2]]))]);

group = '津波';
const PACIFIC = [220, 210, 250, 300, 310, 380, 400, 530, 580, 610, 760];
add('大津波警報(南海トラフ)', [tsunami(4, [380, 390, 400, 530, 610, 580, 760], '10m超')]);
add('大津波警報：発表(三陸)', [tsunami(5, [201, 210, 220, 250], '10m')]);
add('津波警報(太平洋沿岸)', [tsunami(3, PACIFIC)]);
add('津波のその他の警報(日本海側)', [tsunami(15, [200, 230, 240, 340, 350, 360], '1m')]);
add('津波警報(北海道)', [tsunami(3, [100, 101, 102, 110, 111])]);
add('津波警報(南西諸島)', [tsunami(3, [800, 801, 802, 772])]);
add('津波警報(瀬戸内・内湾)', [tsunami(3, [312, 391, 510, 521, 570, 590])]);
add('大津波・津波・注意が混在', [tsunami(4, [210, 220]), after(2000, tsunami(3, [201, 250, 300])),
  after(4000, tsunami(15, [310, 330, 320], '1m'))]);
add('津波警報→大津波警報へ引き上げ', [tsunami(3, [380, 400]), after(6000, tsunami(4, [380, 400], '10m'))]);
add('津波警報→解除', [tsunami(3, [210, 220]), after(8000, tsunami(2, [210, 220]))]);
add('津波警報→一部地域だけ取消', [tsunami(3, [210, 220, 250]), after(8000, cancel(tsunami(3, [250])))]);
add('小笠原・伊豆諸島の津波', [tsunami(3, [320, 321])]);

group = '南海トラフ・北西太平洋津波';
add('南海トラフ地震臨時情報(調査中)', [nankai(1, '想定震源域で大きな地震が発生したため調査を開始しました．(テストデータ)')]);
add('南海トラフ地震臨時情報(巨大地震警戒)', [nankai(4, '事前避難対象地域の方は避難してください．(テストデータ)')]);
add('南海トラフ地震臨時情報(巨大地震注意)', [nankai(5, '日頃の地震への備えを再確認してください．(テストデータ)')]);
add('南海トラフ 分割受信(受信中→全文)', [nankai(4, '受信中 (1) [1/3]', 1, 3),
  after(6000, nankai(4, '事前避難対象地域の方は避難してください．(テストデータ)', 3, 3))], { note: '全ページがそろうまで「受信中」と出る．' });
add('南海トラフ地震臨時情報(調査終了)', [nankai(6, '調査の結果，特別な注意を必要とする状況ではありません．(テストデータ)')]);
add('南海トラフ地震臨時情報→取消', [nankai(1, '(テストデータ)'),
  after(6000, cancel(nankai(1, '取消(テストデータ)')))]);
add('北西太平洋津波情報(広範囲)', [pacificTsunami(2, { coastal_regions: ['日本の太平洋沿岸'], tsunami_heights: ['3m'] })]);
add('北西太平洋津波情報→可能性なしで解除', [pacificTsunami(7, { coastal_regions: ['フィリピン東部'] }),
  after(6000, pacificTsunami(0))]);
add('北西太平洋津波情報(位置情報なし)', [pacificTsunami(4)], { note: '本番の仕様で表示されない．' });

group = 'Lアラート';
const LA = [
  ['Flood', 'Severe', [12231, '千葉県印西市', '避難指示を発令しました．高台へ避難してください．']],
  ['Rainfall', 'Severe', [33202, '岡山県倉敷市', '大雨による避難指示です．']],
  ['Landslide', 'Extreme', [34101, '広島県広島市中区', '土砂災害の危険があります．直ちに避難してください．']],
  ['Debris flow', 'Extreme', [22205, '静岡県熱海市', '土石流が発生しました．緊急安全確保．']],
  ['Coastal flooding', 'Severe', [39201, '高知県高知市', '高潮に警戒してください．']],
  ['Earthquake', 'Extreme', [17204, '石川県輪島市', '大きな地震がありました．避難してください．']],
  ['Tsunami', 'Extreme', [24209, '三重県尾鷲市', '津波避難指示．高台へ．']],
  ['Volcano eruption', 'Severe', [46201, '鹿児島県鹿児島市', '噴火に伴う避難指示です．']],
  ['Ash fall', 'Moderate', [46201, '鹿児島県鹿児島市', '降灰に注意してください．']],
  ['Structure fire / Industrial fire', 'Severe', [27127, '大阪府大阪市北区', '火災が発生しています．煙に注意してください．']],
  ['Forest fire', 'Severe', [8203, '茨城県土浦市', '林野火災が延焼中です．']],
  ['Snow storm / blizzard', 'Moderate', [1101, '北海道札幌市中央区', '暴風雪により外出を控えてください．']],
  ['Tornado', 'Severe', [23101, '愛知県名古屋市千種区', '竜巻注意．頑丈な建物へ．']],
  ['Lightning', 'Moderate', [26101, '京都府京都市北区', '落雷に注意してください．']],
  ['Building collapse', 'Extreme', [28101, '兵庫県神戸市東灘区', '建物倒壊が発生しています．']],
  ['Dike failure or bursting of a dike', 'Extreme', [13101, '東京都千代田区', '堤防が決壊しました．']],
  ['Safety warning', 'Unknown', [47201, '沖縄県那覇市', '安全確認をしてください．']],
  ['Wind / wave / storm surge', 'Moderate', [40131, '福岡県福岡市東区', '強風と高波に注意してください．']],
  ['Life Threatening situation', 'Extreme', [43101, '熊本県熊本市中央区', '命を守る行動をとってください．']],
  ['Snowfall', 'Moderate', [4101, '宮城県仙台市青葉区', '大雪による通行止めがあります．']],
];
for (const [hazard, severity, area] of LA) add(`${area[1]} ${hazard}`, [lalert(hazard, severity, area)]);
add('本文のないLアラート', [lalert('Flood', 'Severe', [14101, '神奈川県横浜市鶴見区'])],
  { note: '本文欄が表示されない．' });
add('長い本文のLアラート', [lalert('Rainfall', 'Severe', [8203, '茨城県土浦市',
  '河川の水位が上昇しています．浸水が想定される区域にお住まいの方は，直ちに指定避難所または安全な高い場所へ避難してください．夜間の移動が危険な場合は，建物の2階以上で斜面と反対側の部屋へ移動してください．'])]);
add('楕円指定 半径10km(名古屋)', [lalert('Flood', 'Severe', null, ellipse(35.18, 136.9, 10))]);
add('楕円指定 細長い範囲(鬼怒川付近)', [lalert('Flood', 'Extreme', null, ellipse(36.2, 139.95, 40, 8, 0))]);
add('楕円指定 広域 半径150km(四国)', [lalert('Rainfall', 'Severe', null, ellipse(33.7, 133.5, 150, 90, 80))]);
add('Lアラート→解除(All Clear)', [lalert(...LA[0]), after(8000, allClear(lalert(...LA[0])))],
  { note: '解除の文言が出たあと消える．' });
add('同じ市に3種類のLアラート', ['Rainfall', 'Flood', 'Landslide'].map((h, i) =>
  after(i * 2000, lalert(h, 'Severe', [33202, '岡山県倉敷市', `${h}の避難情報です．`]))),
  { note: '同じ地域のカードがまとまる．' });
add('継続時間の違い(6時間・12時間・24時間)', Object.values(DURATION).map((d, i) =>
  after(i * 1000, lalert('Rainfall', 'Severe', LA[i][2], { a8_hazard_duration: d }))),
  { note: '「時間を進める」で順に期限切れになる．' });
add('Lアラート20件を一斉配信', LA.map((l, i) => after(i * 300, lalert(...l))),
  { note: '一覧表示への切り替わりを確認する．' });
add('自治体情報(MTInfo)', [{ ...lalert('Safety warning', 'Moderate', [13101, '東京都千代田区', '断水のお知らせです．']),
  type: 'QzssDcxMTInfo' }]);

group = 'Jアラート';
add('ミサイル発射(沖縄)', [jalert('Missile attack', ['沖縄県'])]);
add('ミサイル発射(北海道・青森・岩手)', [jalert('Missile attack', ['北海道', '青森県', '岩手県'])]);
add('ミサイル発射(全国)', [jalert('Missile attack', ['全国'])]);
add('ミサイル発射(日本海側の県)', [jalert('Missile attack', ['秋田県', '山形県', '新潟県', '富山県', '石川県', '福井県'])]);
add('航空攻撃(九州北部)', [jalert('Air strike', ['福岡県', '佐賀県', '長崎県'])]);
add('ゲリラ・特殊部隊による攻撃', [jalert('Guerrilla attack', ['福井県'])]);
add('テロ(東京)', [jalert('Terrorism', ['東京都'])]);
add('化学攻撃(大阪)', [jalert('Chemical attack', ['大阪府'])]);
add('核攻撃(広域)', [jalert('Attack with nuclear weapons', ['東京都', '神奈川県', '千葉県', '埼玉県'])]);
add('ミサイル発射→解除', [jalert('Missile attack', ['沖縄県']), after(8000, allClear(jalert('Missile attack', ['沖縄県'])))]);
add('Jアラート2件(沖縄と東北)', [jalert('Missile attack', ['沖縄県']),
  after(3000, jalert('Missile attack', ['青森県', '岩手県']))]);
add('訓練のJアラート(Test alert)', [jalert('Test alert', ['東京都'], { a5_severity: SEVERITY.Unknown })],
  { requires: ['training'], note: '訓練表示ONのときだけ出る．' });

group = '火山・降灰';
const SAKURAJIMA = [[46201, '鹿児島市'], [46203, '鹿屋市'], [46214, '垂水市']];
const VOLCANO = { requires: ['volcanoEnabled'] };
add('桜島 噴火警報', [volcano('桜島', 15, '噴火警報(レベル5 避難)')], VOLCANO);
add('富士山 噴火', [volcano('富士山', 52, '噴火')], VOLCANO);
add('浅間山 高齢者等避難', [volcano('浅間山', 14, '噴火警報(レベル4)')], VOLCANO);
add('阿蘇山 噴火したもよう', [volcano('阿蘇山', 62, '噴火したもよう')], VOLCANO);
add('桜島 降灰予報', [ash('桜島', SAKURAJIMA)], VOLCANO);
add('富士山 降灰予報(首都圏)', [ash('富士山', [[13101, '千代田区'], [14101, '横浜市鶴見区'], [22205, '熱海市']])], VOLCANO);
add('噴火→降灰→取消', [volcano('桜島', 52, '噴火'), after(3000, ash('桜島', SAKURAJIMA)),
  after(10000, cancel(volcano('桜島', 52, '噴火')))], VOLCANO);
add('火山2件同時(桜島と富士山)', [volcano('桜島', 15, '噴火警報'), after(2000, volcano('富士山', 52, '噴火'))], VOLCANO);

group = '洪水';
const RIVER = { tone: ['利根川', 140.0, 36.1], yodo: ['淀川', 135.6, 34.8], shinano: ['信濃川', 138.9, 37.5],
  ishikari: ['石狩川', 141.7, 43.4], chikugo: ['筑後川', 130.6, 33.35], yoshino: ['吉野川', 134.2, 34.05] };
add('利根川付近 氾濫警戒情報', [flood([RIVER.tone], 2)]);
add('淀川付近 氾濫危険情報', [flood([RIVER.yodo], 3)]);
add('信濃川付近 氾濫発生情報', [flood([RIVER.shinano], 4)]);
add('複数の河川が同時に危険', [flood(Object.values(RIVER), 3)], { note: '河川だけが色付く．' });
add('警戒レベルの引き上げ(2→3→4)', [2, 3, 4].map((level, i) => after(i * 5000, flood([RIVER.chikugo], level))));
add('洪水→取消', [flood([RIVER.ishikari], 3), after(8000, cancel(flood([RIVER.ishikari], 3)))]);

group = '気象';
const WEATHER = { requires: ['weatherEnabled'] };
add('東京地方 大雨特別警報', [weather([130010], ['大雨特別警報'])], WEATHER);
add('関東の広い範囲で大雨警報', [weather([130010, 140010, 130020], ['大雨警報', '大雨警報', '暴風警報'])], WEATHER);
add('伊豆・小笠原の気象警報', [weather([130020, 130030, 130040], ['暴風警報', '波浪警報', '高潮警報'])], WEATHER);
add('土砂災害警戒情報(西日本)', [weather([330010, 340010, 370000].filter(c => weatherNames.has(c)),
  ['土砂災害警戒情報', '土砂災害警戒情報', '土砂災害警戒情報'])], WEATHER);
add('全国30地域に同時発表', [weather([...weatherNames.keys()].filter((_, i) => i % 4 === 0).slice(0, 30),
  Array(30).fill('大雨警報'))], WEATHER);
add('大雨警報→解除', [weather([130010], ['大雨警報']),
  after(8000, weather([130010], ['大雨警報'], { information_type_no: 2, information_type: '取消' }))], WEATHER);

group = '訓練・表示しない情報';
add('訓練の緊急地震速報(訓練表示ONで出る)', [training(eew(Q.nankai, [64, 65, 67, 68], 6, 7))], { requires: ['training'] });
add('訓練の津波警報', [training(tsunami(3, [380, 400]))], { requires: ['training'] });
add('訓練表示OFFでは訓練が出ない', [training(eew(Q.tokyo, [16], 5, 6))], { note: '何も表示されないのが正しい．' });
add('台風情報は表示しない', [{ ...BASE, type: 'QzssDcReportJmaTyphoon', disaster_category_no: 12,
  disaster_category: '台風' }], { note: '何も表示されないのが正しい．' });
add('解読エラー', [{ ...BASE, type: 'DecodeError', sentence: '$QZQSM,56,TEST*00' }]);

group = '同時多発シナリオ';
add('南海トラフ巨大地震(一連の流れ)', [
  eew(Q.nankai, [64, 65, 67, 68], 6, 7),
  after(4000, intensity(Q.nankai, [[24, 7], [30, 7], [39, 6], [22, 6], [23, 6], [27, 5]])),
  after(8000, tsunami(4, [380, 390, 400, 530, 580, 610, 760], '10m超')),
  after(12000, hypocenter(Q.nankai)),
  after(16000, nankai(4, '事前避難対象地域の方は避難してください．(テストデータ)')),
  after(20000, lalert(...LA[6])), after(22000, lalert(...LA[4])), after(24000, lalert(...LA[2])),
]);
add('首都直下地震と二次災害', [
  eew(Q.tokyo, [11, 12, 15, 16, 19], 5, 7),
  after(4000, intensity(Q.tokyo, [[13, 7], [11, 6], [12, 6], [14, 5]])),
  after(8000, lalert(...LA[9])), after(10000, lalert(...LA[14])), after(12000, lalert(...LA[15])),
  after(16000, tsunami(15, [312, 330, 311], '1m')),
]);
add('緊急地震速報の最中にミサイルのJアラート', [eew(Q.miyagi, [8, 11], 3, 5),
  after(5000, jalert('Missile attack', ['宮城県', '福島県', '山形県']))]);
add('Jアラートの最中に緊急地震速報', [jalert('Missile attack', ['沖縄県']),
  after(5000, eew(Q.hyuga, [44, 49, 68], 3, 5))], { note: '優先順位と巡回を確認する．' });
add('離れた2つの地震が同時', [eew(Q.iburi, [3, 57], 5, 6), after(1000, eew(Q.kumamoto, [47], 5, 7))]);
add('地震が3件連続', [eew(Q.miyagi, [8], 3, 4), after(3000, eew(Q.osaka, [32, 34], 3, 5)),
  after(6000, eew(Q.okinawa, [53], 3, 4))]);
add('大雨で河川氾濫・土石流', [flood([RIVER.chikugo, RIVER.yoshino], 4), after(2000, lalert(...LA[3])),
  after(4000, lalert(...LA[1])), after(6000, weather([400010, 430010].filter(c => weatherNames.has(c)),
    ['大雨特別警報', '大雨警報']))], WEATHER);
add('桜島噴火と周辺の避難情報', [volcano('桜島', 15, '噴火警報'), after(2000, ash('桜島', SAKURAJIMA)),
  after(4000, lalert(...LA[7]))], VOLCANO);
add('地震・津波・遠地地震・洪水が同時', [eew(Q.sanriku, [7, 8, 58], 4, 6), after(2000, tsunami(3, [210, 220])),
  after(4000, hypocenter(FAR[0][1])), after(6000, flood([RIVER.tone], 3))]);
add('全種類をまとめて投入', [
  eew(Q.noto, [22, 62], 6, 7), after(1000, tsunami(3, [360, 361, 350, 340])), after(2000, jalert('Missile attack', ['沖縄県'])),
  after(3000, lalert(...LA[5])), after(4000, flood([RIVER.shinano], 3)), after(5000, hypocenter(FAR[2][1])),
  after(6000, weather([130010], ['大雨警報'])), after(7000, volcano('桜島', 52, '噴火')),
  after(8000, nankai(1, '(テストデータ)')), after(9000, pacificTsunami(2, { coastal_regions: ['日本の太平洋沿岸'] })),
], { requires: ['weatherEnabled', 'volcanoEnabled'] });

// 受信機のデコード結果と同じく，時刻はタイムゾーン表記のないUTCにする．
const utcTime = ms => new Date(ms).toISOString().slice(0, 19);

// 送信直前に時刻と識別子を埋める．baseは同じ投入内で共通の基準時刻．
function materialize(report, { base, now, caseIndex, step, id }) {
  const { _quake, _quakeShiftMs = 0, _onset, ...rest } = report;
  const offset = key => { let h = 0; for (const c of key) h = (h * 31 + c.codePointAt(0)) % 997; return h * 1000; };
  return { ...rest, timestamp: utcTime(now), report_time: utcTime(now),
    ...(_quake ? { occurrence_time_of_earthquake: utcTime(base - offset(_quake) + _quakeShiftMs) } : {}),
    ...(_onset ? { a6a7_hazard_onset_datetime: utcTime(base - offset(_onset)) } : {}),
    raw: `local-lab:${id}:${caseIndex}:${step}:${now}`,
    client_timestamps: { schema_version: 2, receiver_decode_ms: 0 } };
}

module.exports = { cases, materialize };
