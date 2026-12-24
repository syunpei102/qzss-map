'use strict';
// 全ページをNoto Sans JP(自前配信のWebフォント)で表示し，パネルの重要な値を太字にする．
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const PUBLIC = path.join(__dirname, '../public');
const FONT_DIR = 'fonts/noto-sans-jp-5.3.2';
const ROBOTO_DIR = 'fonts/roboto-5.3.1';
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

test('every page loads Roboto, limited to digits, Latin letters and numeric symbols', () => {
  for (const page of ['index.html', 'info.html', 'latency.html', 'device-admin.html', 'test.html', 'state-review.html', 'privacy.html']) {
    assert.ok(read(page).includes(`<link rel="stylesheet" href="./${ROBOTO_DIR}/roboto.css">`), page);
  }
  const css = read(`${ROBOTO_DIR}/roboto.css`);
  assert.ok(fs.existsSync(path.join(PUBLIC, ROBOTO_DIR, css.match(/url\(\.\/([^)]+)\)/)[1])));
  assert.ok(fs.existsSync(path.join(PUBLIC, ROBOTO_DIR, 'OFL.txt')));
  const ranges = css.match(/unicode-range: ([^;]+);/)[1].split(',').map(r => r.replace('U+', '').split('-').map(h => parseInt(h, 16)));
  const covers = ch => ranges.some(([from, to = from]) => ch.codePointAt(0) >= from && ch.codePointAt(0) <= to);
  for (const ch of '0123456789MkmazAZ.:/+-%') assert.ok(covers(ch), ch);
  for (const ch of ' ()震度強') assert.ok(!covers(ch), ch);
});

test('Roboto then Noto Sans JP come first in every font stack', () => {
  const stacks = [read('style.css'), read('test-page.css'), read('index.html'), read('info.html'), read('latency.html'), read('device-admin.html'), read('privacy.html')]
    .flatMap(text => [...text.matchAll(/(?:font-family|--sans)\s*:\s*([^;}]+)/g)].map(m => m[1].trim()))
    .filter(stack => !/^(?:inherit|var\(|ui-monospace)/.test(stack));
  assert.ok(stacks.length >= 6);
  for (const stack of stacks) assert.match(stack, /^"Roboto", ?"Noto Sans JP"/, stack);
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

test('monitoring pages use the same Roboto and Noto Sans JP stylesheets', () => {
  const ops = name => fs.readFileSync(path.join(__dirname, '../ops', name), 'utf8');
  for (const page of ['dashboard.html', 'reception.html', 'login.html', 'audit-results.html', 'review.html']) {
    for (const href of [`/${FONT_DIR}/noto-sans-jp.css`, `/${ROBOTO_DIR}/roboto.css`]) {
      assert.ok(ops(page).includes(`<link rel="stylesheet" href="${href}">`), `${page} ${href}`);
    }
  }
  for (const page of ['dashboard.css', 'login.html', 'audit-results.html', 'review.html']) {
    assert.match(ops(page), /"Roboto","Noto Sans JP"/, page);
  }
  // 認証の処理より前に配信し，ログイン画面と公開ページでも読めるようにする．
  const server = ops('server.js');
  assert.ok(server.indexOf("app.use('/fonts'") > 0 && server.indexOf("app.use('/fonts'") < server.indexOf('isPublicStatus(req)'));
});
