'use strict';
// 全ページをNoto Sans JP(自前配信のWebフォント)で表示し，パネルの重要な値を太字にする．
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const PUBLIC = path.join(__dirname, '../public');
const FONT_DIR = 'fonts/noto-sans-jp-5.3.2';
const read = name => fs.readFileSync(path.join(PUBLIC, name), 'utf8');

test('every page loads the self-hosted Noto Sans JP stylesheet', () => {
  for (const page of ['index.html', 'info.html', 'latency.html', 'device-admin.html', 'test.html', 'state-review.html']) {
    assert.ok(read(page).includes(`<link rel="stylesheet" href="./${FONT_DIR}/noto-sans-jp.css">`), page);
  }
});

test('every font slice referenced by the stylesheet is shipped with its license', () => {
  const css = read(`${FONT_DIR}/noto-sans-jp.css`);
  const files = [...css.matchAll(/url\(\.\/([^)]+)\)/g)].map(m => m[1]);
  assert.ok(files.length > 100);
  for (const file of files) assert.ok(fs.existsSync(path.join(PUBLIC, FONT_DIR, file)), file);
  assert.equal(new Set([...css.matchAll(/font-family: '([^']+)'/g)].map(m => m[1])).size, 1);
  assert.match(css, /font-family: 'Noto Sans JP'/);
  assert.ok(fs.existsSync(path.join(PUBLIC, FONT_DIR, 'OFL.txt')));
});

test('Noto Sans JP comes first in every font stack', () => {
  const stacks = [read('style.css'), read('test-page.css'), read('index.html'), read('info.html'), read('latency.html'), read('device-admin.html')]
    .flatMap(text => [...text.matchAll(/(?:font-family|--sans)\s*:\s*([^;}]+)/g)].map(m => m[1].trim()))
    .filter(stack => !/^(?:inherit|var\(|ui-monospace)/.test(stack));
  assert.ok(stacks.length >= 6);
  for (const stack of stacks) assert.match(stack, /^"Noto Sans JP"/, stack);
});

test('form controls use the page font', () => {
  assert.match(read('style.css'), /button, input, select, textarea \{\s*font-family: inherit;/);
});

test('key values in a panel are emphasized and other rows are not', () => {
  const source = read('main.js');
  const start = source.indexOf('function buildReportCardHtml(');
  const end = source.indexOf('const PANEL_MAX_CARDS', start);
  const render = vm.runInNewContext(`${source.slice(start, end)}; buildReportCardHtml`, {
    escapeHtml: value => String(value), cardSeverityClass: () => 'sev-warning', TSUNAMI_DEFAULT_COLOR: '#ff2800', SATELLITE_NAMES: {},
  });
  const html = render({ badgeText: '震度', badgeClass: 'report-badge sev-warning', title: '', meta: '',
    rows: [['発表時刻', '12/18 21:59'], ['震央', '北海道東方沖'], ['マグニチュード', 'M7.2'], ['深さ', '40km'], ['最大震度', '震度5強(北海道)'], ['対象', '北海道']] });
  for (const value of ['北海道東方沖', 'M7.2', '40km', '震度5強(北海道)']) assert.ok(html.includes(`<dd class="report-key">${value}</dd>`), value);
  assert.ok(html.includes('<dd>12/18 21:59</dd>'));
  assert.ok(html.includes('<dd>北海道</dd>'));
  assert.match(read('style.css'), /\.report-summary dd\.report-key \{[^}]*font-weight: 700;/);
});
