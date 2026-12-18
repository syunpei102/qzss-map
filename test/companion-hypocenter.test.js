'use strict';
// 2026-12-18 北海道東方沖の地震(M7.2)で，北西太平洋津波情報に付いた震央「未設定」の
// 震源電文(発生時刻21:54)が，気象庁の地震情報(発生時刻21:55)と別パネルになった．
const { test } = require('node:test'), a = require('node:assert/strict');
const DisplayEvents = require('../public/display-events');
const { EarthquakeReceptions, updateActiveReports } = require('../report-state');
const { ttlMsForReport } = require('../public/report-ttl');

const at = s => Date.parse('2026-12-18T' + s + '+09:00');
const coords = { lat_ns: 0, lat_d: 43, lat_m: 42, lat_s: 0, lon_ew: 0, lon_d: 147, lon_m: 0, lon_s: 0 };
const base = { information_type_no: 0, report_classification_no: 2 };
const eew = { ...base, type: 'QzssDcReportJmaEarthquakeEarlyWarning', disaster_category_no: 1, report_classification_no: 1, report_time: '2026-12-18T12:55:00',
  occurrence_time_of_earthquake: '2026-12-18T12:55:00', seismic_epicenter_raw: 282, seismic_epicenter: '北海道東方沖', magnitude: '7.1' };
const intensity = (time, prefectures) => ({ ...base, type: 'QzssDcReportJmaSeismicIntensity', disaster_category_no: 3, report_time: time,
  occurrence_time_of_earthquake: '2026-12-18T12:55:00', prefectures_raw: prefectures });
const jmaHypocenter = { ...base, type: 'QzssDcReportJmaHypocenter', disaster_category_no: 2, report_time: '2026-12-18T12:58:00',
  occurrence_time_of_earthquake: '2026-12-18T12:55:00', seismic_epicenter_raw: 282, seismic_epicenter: '北海道東方沖', magnitude: '7.2',
  depth_of_hypocenter: '40km', coordinates_of_hypocenter: coords };
const companion = { ...base, type: 'QzssDcReportJmaHypocenter', disaster_category_no: 2, report_time: '2026-12-18T13:03:00',
  occurrence_time_of_earthquake: '2026-12-18T12:54:00', seismic_epicenter_raw: 0, seismic_epicenter: '未設定(北西太平洋津波情報)',
  magnitude: '7.2', depth_of_hypocenter: '不明', coordinates_of_hypocenter: coords };

function serverReplay(sequence) {
  const receptions = new EarthquakeReceptions();
  let active = [];
  for (const [time, raw] of sequence) {
    const now = at(time), receipt = receptions.observe(raw, now);
    if (receipt.rejected) continue;
    if (!receipt.supplementsIntensity && now - receipt.at >= ttlMsForReport(raw)) continue;
    const report = { ...raw, display_event_id: receipt.eventId };
    active = updateActiveReports(active, report, receipt.at, false, now);
  }
  return active;
}

test('the tsunami-info hypocenter joins the 21:55 earthquake on the server', () => {
  const active = serverReplay([['21:55:38', eew], ['21:57:14', intensity('2026-12-18T12:56:00', [1])], ['21:59:14', jmaHypocenter],
    ['22:00:38', intensity('2026-12-18T12:59:00', [1, 2, 3])], ['22:04:50', companion]]);
  a.deepEqual([...new Set(active.map(e => e.report.display_event_id))], ['live|earthquake|time:2026-12-18T12:55:00']);
  const shown = active.at(-1).report.display_hypocenter;
  a.equal(shown.seismic_epicenter, '北海道東方沖', 'the known epicenter name is kept');
  a.equal(shown.depth_of_hypocenter, '40km', 'the known depth is kept');
});

test('a companion hypocenter that arrives first is joined by the later JMA reports', () => {
  const active = serverReplay([['21:55:38', eew], ['21:56:30', companion], ['21:57:14', intensity('2026-12-18T12:56:00', [1])]]);
  a.equal(new Set(active.map(e => e.report.display_event_id)).size, 1);
  a.equal(active.at(-1).report.disaster_category_no, 3);
});

test('the browser shows one earthquake card and keeps the named epicenter', () => {
  let now = at('21:55:38');
  const store = new DisplayEvents.EventStore({ now: () => now, setTimer: () => 0, clearTimer: () => {} });
  for (const [time, report] of [['21:55:38', eew], ['21:57:14', intensity('2026-12-18T12:56:00', [1])], ['21:59:14', jmaHypocenter], ['22:04:50', companion]]) {
    now = at(time); store.receive(report);
  }
  const quakes = [...store.events.values()].filter(e => e.kind === 'earthquake');
  a.equal(quakes.length, 1);
  a.equal(quakes[0].hypocenter.seismic_epicenter, '北海道東方沖');
});

test('the browser keeps a JMA hypocenter card when the companion arrives before any intensity', () => {
  let now = at('21:59:14');
  const store = new DisplayEvents.EventStore({ now: () => now, setTimer: () => 0, clearTimer: () => {} });
  store.receive(jmaHypocenter); now = at('22:04:50'); store.receive(companion);
  const quakes = [...store.events.values()].filter(e => e.kind === 'earthquake');
  a.equal(quakes.length, 1);
  a.equal(quakes[0].report.seismic_epicenter, '北海道東方沖');
});

test('companions are not merged when the place or the choice is unclear', () => {
  const far = { ...companion, coordinates_of_hypocenter: { ...coords, lat_d: 30 } };
  a.equal(DisplayEvents.companionMatches(jmaHypocenter, far), false, 'coordinates more than 1 degree apart');
  a.equal(DisplayEvents.companionMatches(jmaHypocenter, { ...companion, occurrence_time_of_earthquake: '2026-12-18T12:52:00' }), false, 'more than 1 minute apart');
  a.equal(DisplayEvents.companionMatches(jmaHypocenter, { ...jmaHypocenter, occurrence_time_of_earthquake: '2026-12-18T12:54:00' }), false,
    'two named JMA hypocenters a minute apart stay separate');
  const other = { ...jmaHypocenter, occurrence_time_of_earthquake: '2026-12-18T12:54:00', seismic_epicenter_raw: 100, coordinates_of_hypocenter: undefined };
  const id = DisplayEvents.resolveEarthquakeId(companion, [{ id: 'A', report: jmaHypocenter }, { id: 'B', report: { ...other, occurrence_time_of_earthquake: '2026-12-18T12:53:30' } }]);
  a.equal(id, 'live|earthquake|time:2026-12-18T12:54:00', 'two candidates within a minute: keep it separate');
  a.equal(DisplayEvents.resolveEarthquakeId(companion, [{ id: 'A', report: jmaHypocenter }]), 'A');
});
