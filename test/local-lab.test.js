const { test } = require('node:test');
const assert = require('node:assert/strict');
const { cases, materialize } = require('../tools/local-lab/cases');
const ReportTtl = require('../public/report-ttl');

test('テストデータは100件以上で，本番と同じTTLが適用される', () => {
  assert.ok(cases.length >= 100);
  assert.equal(new Set(cases.map(c => c.id)).size, cases.length);
  for (const [caseIndex, entry] of cases.entries()) {
    for (const [step, { report }] of entry.steps.entries()) {
      const sent = materialize(report, { base: Date.now(), now: Date.now(), caseIndex, step, id: entry.id });
      assert.equal(sent.is_test_data, undefined, entry.name);
      assert.notEqual(ReportTtl.ttlMsForReport(sent), ReportTtl.TTL.TEST_DATA, entry.name);
      assert.ok(sent.raw.startsWith('local-lab:'));
      assert.ok(!('_quake' in sent) && !('_onset' in sent));
      assert.ok(!(sent.tsunami_forecast_regions || []).includes(undefined), entry.name);
    }
  }
});
