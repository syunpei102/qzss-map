// 衛星は有効な津波警報を同じ内容で送り続ける(最大24時間)．受信のたびに
// 保持期限が延び，受信が途絶えて20分たったら消えることを確認する．
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { TsunamiRevisions, updateActiveReports, pruneExpiredReports } = require('../report-state');
const { EventStore } = require('../public/display-events');

const MINUTE = 60000;
const warning = { type: 'QzssDcReportJmaTsunami', disaster_category_no: 5, information_type_no: 0,
  tsunami_warning_code_raw: 3, tsunami_forecast_regions_raw: [220], tsunami_heights: ['3m'],
  report_time: '2026-01-01T00:00:00', raw: 'same-message' };

test('サーバーは同じ津波警報を受けるたびに期限を延ばす(発表から数時間後でも)', () => {
  const revisions = new TsunamiRevisions();
  let entries = [];
  const start = Date.parse('2026-01-01T06:00:00Z');
  for (let minute = 0; minute <= 60; minute += 5) {
    const now = start + minute * MINUTE;
    entries = updateActiveReports(entries, revisions.accept(warning), now, false);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].receivedAt, now);
  }
  const last = start + 60 * MINUTE;
  assert.equal(pruneExpiredReports(entries, last + 19 * MINUTE).length, 1);
  assert.equal(pruneExpiredReports(entries, last + 20 * MINUTE).length, 0);
});

test('画面も再受信のたびに期限を延ばし，途絶えて20分で消す', () => {
  let now = 0;
  const store = new EventStore({ now: () => now, setTimer: () => 0, clearTimer: () => {} });
  for (; now <= 60 * MINUTE; now += 5 * MINUTE) {
    store.receive(warning);
    assert.equal([...store.events.values()][0].expiresAt, now + 20 * MINUTE);
  }
  const last = now - 5 * MINUTE;
  store.expire(last + 19 * MINUTE);
  assert.equal(store.events.size, 1);
  store.expire(last + 20 * MINUTE);
  assert.equal(store.events.size, 0);
});
