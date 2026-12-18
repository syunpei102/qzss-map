(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const time = new Intl.DateTimeFormat('ja-JP', { timeZone: 'Asia/Tokyo', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  const at = ms => Number.isFinite(ms) ? time.format(ms) + '.' + String(Math.floor(ms % 1000)).padStart(3, '0') : '—';
  const sec = (ms, sign) => Number.isFinite(ms) ? (sign && ms > 0 ? '+' : '') + (ms / 1000).toFixed(1) + '秒' : '—';
  const millis = ms => Number.isFinite(ms) ? ms.toFixed(ms < 10 ? 1 : 0) + 'ms' : '—';
  const el = (tag, text, cls) => { const n = document.createElement(tag); if (text !== undefined) n.textContent = text; if (cls) n.className = cls; return n; };
  let csrf = '';

  function label(s) {
    const name = s.disaster_category || (s.type || '').replace(/^QzssDc(x|Report)?(Jma)?/, '');
    return [name, s.information_type, s.seismic_epicenter, s.magnitude ? 'M' + s.magnitude : ''].filter(Boolean).join(' ');
  }
  function card(title, value, note) {
    const box = el('div'); box.append(el('span', title), el('strong', value)); if (note) box.append(el('small', note, 'muted')); return box;
  }
  function render(data) {
    const s = data.summary;
    $('summary').replaceChildren(
      card('Xとの差（中央値）', s.differenceMs ? sec(s.differenceMs.median, true) : '比較なし', s.differenceMs ? `${s.differenceMs.count}件・範囲 ${sec(s.differenceMs.min, true)}〜${sec(s.differenceMs.max, true)}` : 'Xの投稿URLを追加すると計算します'),
      card('当方の処理（中央値）', s.ourPipelineMs ? millis(s.ourPipelineMs.median) : '—', s.ourPipelineMs ? `最大 ${millis(s.ourPipelineMs.max)}（受信機の復号＋サーバー）` : ''),
      card('4秒枠にそろった割合', s.slotAlignment ? Math.round(s.slotAlignment.share * 100) + '%' : '—', s.slotAlignment ? `メッセージタイプ43の${s.slotAlignment.count}件が幅1.5秒の位相に入った割合` : ''));
    const tbody = $('rows'); tbody.replaceChildren();
    for (const r of [...data.rows].reverse()) {
      const tr = el('tr');
      const diff = el('td', sec(r.differenceMs, true), 'num' + (r.differenceMs > 5000 ? ' late' : r.differenceMs != null && r.differenceMs <= 1000 ? ' early' : ''));
      const post = el('td');
      if (r.post) { const a = el('a', at(r.post.postedAt)); a.href = 'https://x.com/DisasterRept_QZ/status/' + r.post.id; a.rel = 'noopener'; post.append(a); } else post.textContent = '—';
      tr.append(el('td', at(r.serverArrivalAt), 'num'), el('td', label(r.summary)), el('td', r.reportTime ? r.reportTime.slice(11) : '—', 'num'),
        el('td', sec(r.sinceReportMinuteMs), 'num'), post, diff,
        el('td', millis((r.receiverDecodeMs ?? NaN) + (r.serverProcessingMs ?? NaN)), 'num'), el('td', (r.slotPhaseMs / 1000).toFixed(2) + '秒', 'num'));
      tbody.append(tr);
    }
    if (!data.rows.length) { const tr = el('tr'); const td = el('td', 'この日の受信記録はありません．'); td.colSpan = 8; tr.append(td); tbody.append(tr); }
    $('unmatched').replaceChildren(...(data.unmatchedPosts.length ? data.unmatchedPosts.map(p => {
      const li = el('li'); const a = el('a', at(p.postedAt)); a.href = 'https://x.com/DisasterRept_QZ/status/' + p.id; a.rel = 'noopener';
      li.append(a, ' ' + [p.category, p.informationType, p.reportTime ? '発表' + p.reportTime.slice(11) : ''].filter(Boolean).join(' ')); return li;
    }) : [el('li', 'なし')]));
    $('status').textContent = `${data.day}：受信${data.rows.length}件，Xの投稿${data.rows.filter(r => r.post).length + data.unmatchedPosts.length}件．`;
  }
  async function load(day) {
    $('status').textContent = '読み込み中です．';
    const response = await fetch(location.origin + '/api/reception-timing' + (day ? '?day=' + day : ''), { cache: 'no-store' });
    if (!response.ok) { $('status').textContent = '読み込めませんでした（' + response.status + '）．'; return; }
    const data = await response.json(); csrf = data.csrfToken;
    const select = $('day');
    if (!select.options.length) {
      const days = [...new Set([...data.files, data.day])].sort().reverse();
      for (const d of days) select.append(new Option(d, d, false, d === data.day));
    }
    render(data);
  }
  $('day').addEventListener('change', () => load($('day').value));
  $('add').addEventListener('click', async () => {
    const button = $('add'); button.disabled = true; $('add-result').replaceChildren(el('li', '取得しています．'));
    try {
      const response = await fetch(location.origin + '/api/reception-timing/x-posts', { method: 'POST', headers: { 'content-type': 'application/json', 'x-qzss-csrf': csrf }, body: JSON.stringify({ text: $('urls').value }) });
      if (!response.ok) throw Error(String(response.status));
      const { results } = await response.json();
      const words = { added: '追加', exists: '登録済み', rejected: '対象外のアカウントか本文なし', failed: '取得失敗' };
      $('add-result').replaceChildren(...(results.length ? results.map(r => el('li', `${r.id}：${words[r.status] || r.status}${r.reason ? '（' + r.reason + '）' : ''}${r.category ? ' ' + r.category + ' 発表' + (r.reportTime || '').slice(11) : ''}`)) : [el('li', '投稿URLが見つかりませんでした．')]));
      if (results.some(r => r.status === 'added')) $('urls').value = '';
      await load($('day').value);
    } catch (e) { $('add-result').replaceChildren(el('li', '追加できませんでした（' + e.message + '）．')); }
    finally { button.disabled = false; }
  });
  load();
})();
