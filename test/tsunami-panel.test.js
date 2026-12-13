const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../public/main.js'), 'utf8');
const section = (from, to) => source.slice(source.indexOf(from), source.indexOf(to, source.indexOf(from)));
const merge = vm.runInNewContext([
  section('function mergeTsunamiCoasts(', 'function tsunamiRowsWithCoasts('),
  section('function mergeTsunamiPanelCards(', 'function groupSameTypePanelCards('),
  'mergeTsunamiPanelCards',
].join('\n'), { escapeHtml: (value) => String(value) });

const card = (code, name, warningCode, warningText, extra = {}) => ({
  disasterCategoryNo: 5, updatedAt: code, meta: `受信 ${code}`, tsunamiWarningColor: `color${warningCode}`,
  rows: [['発表時刻', 't'], ['お知らせ', warningText + 'の案内']],
  tsunamiCoasts: [{ code, name, height: '3m', warningCode, warningText }], ...extra,
});

test('mixed warning levels become one card with the most severe color', () => {
  const quake = { disasterCategoryNo: 1 };
  const result = merge([card(3, '高知県', 3, '津波警報'), quake, card(1, '静岡県', 4, '大津波警報'),
    card(2, '伊豆諸島', 15, 'その他の警報')]);
  assert.equal(result.length, 2);
  const [summary] = result;
  assert.equal(summary.tsunamiWarningText, '津波情報');
  assert.equal(summary.tsunamiWarningColor, 'color4');
  assert.equal(summary.message, '大津波警報の案内');
  const html = summary.customBodyHtml;
  assert.ok(html.indexOf('>大津波警報<') < html.indexOf('>津波警報<'));
  for (const text of ['静岡県', '高知県', '伊豆諸島', '3m']) assert.ok(html.includes(text), text);
});

test('a single warning level or a separate training scope keeps the original cards', () => {
  assert.equal(merge([card(1, 'a', 3, '津波警報'), card(2, 'b', 3, '津波警報')]).length, 2);
  assert.equal(merge([card(1, 'a', 3, '津波警報'), card(2, 'b', 4, '大津波警報', { isTraining: true })]).length, 2);
});
