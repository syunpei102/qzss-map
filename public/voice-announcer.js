// 音声アナウンス．公開サイトとYouTube配信の画面だけで使い，キオスクでは使わない．
// 何を読むか(compose)と，いつ読むか(Announcer)を，再生(ClipPlayer)から分けている．
// 音声の部品はtools/voice/build_clips.pyで作り，manifest.jsonのキーで選ぶ．
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.VoiceAnnouncer = api;
})(typeof self !== 'undefined' ? self : this, function () {
  const CLIP_BASE = './voice/nemo-4/';
  const MAX_AREAS = 8;
  const URGENT_DELAY_MS = 150;   // 緊急地震速報・Jアラート
  const SETTLE_MS = 1500;        // 分割して届く津波・震度の電文がそろうのを待つ
  const RECONNECT_HOLD_MS = 2500; // 再接続直後の再送がそろうのを待つ
  const STALE_MS = 120000;       // 画面を開く前から出ていた情報は，これより古ければ読まない
  const FORGET_MS = 3600000;     // 津波・JアラートのIDは地域ごとなので，次の発表まで覚え続けない
  const FORGET_QUAKE_MS = 172800000; // 地震のIDは発生時刻を含むので，再放送に備えて長く覚える
  const INTENSITY_ORDER = ['0', '1', '2', '3', '4未満', '4', '5弱', '5強', '6弱', '6強', '7'];

  const areaName = name => String(name).replace(/\(.*\)/, '');
  const sameList = (a = [], b = []) => a.length === b.length && a.every(x => b.includes(x));

  function maximumIntensity(values) {
    return (Array.isArray(values) ? values : []).map(v => String(v).replace(/^震度/, ''))
      .filter(v => INTENSITY_ORDER.includes(v))
      .sort((a, b) => INTENSITY_ORDER.indexOf(b) - INTENSITY_ORDER.indexOf(a))[0] || null;
  }

  // 都道府県ごとの震度．{宮城県: '5強', …}
  function localIntensities(report) {
    const result = {};
    (report.prefectures || []).forEach((name, i) => {
      const value = maximumIntensity([report.seismic_intensities?.[i]]);
      if (name && value) result[name] = value;
    });
    return result;
  }

  // 震度の電文は，県が多いと同じ発表時刻のまま分かれて届く．後の分で前の分を消さずにまとめる．
  function mergeIntensities(snap, earlier) {
    if (snap.phase !== 'intensity' || earlier?.phase !== 'intensity' || !snap.reportTime || snap.reportTime !== earlier.reportTime) return;
    snap.local = { ...earlier.local, ...snap.local };
    const maximum = maximumIntensity([earlier.intensity, snap.intensity].filter(Boolean).map(key => key.replace('intensity:', '')));
    if (maximum) snap.intensity = 'intensity:' + maximum;
  }

  function magnitudeClip(value) {
    const text = String(value ?? '');
    if (/^\d+(\.\d+)?$/.test(text)) return 'magnitude:' + Number(text).toFixed(1);
    return /8\.0より大きい|10\.0より大きい/.test(text) ? 'magnitude-huge' : null;
  }

  function depthClip(value) {
    const text = String(value ?? '');
    if (/500kmより深い/.test(text)) return 'depth-over-500';
    const km = /^(\d+)km$/.exec(text)?.[1];
    if (km == null) return null;
    if (Number(km) === 0) return 'depth-shallow';
    return 'depth:' + (Number(km) < 100 ? Number(km) : Math.round(Number(km) / 10) * 10);
  }

  function tsunamiLevel(report) {
    if ([4, 5].includes(report.tsunami_warning_code_raw)) return 'major';
    if (report.tsunami_warning_code_raw === 3) return 'warning';
    return String(report.tsunami_warning_code || '').includes('津波注意報') ? 'advisory' : 'other';
  }

  // 読み上げに使う項目だけを取り出す．この値の差が「更新された項目」になる．
  function snapshot(event, eewDisplay) {
    const r = event.report;
    const base = { kind: event.kind, scope: event.scope, phase: event.phase };
    if (event.kind === 'earthquake') {
      const assumptive = eewDisplay.isAssumptive(r); // 規模・深さは固定の仮定値なので読まない
      const eew = event.phase === 'eew';
      const predicted = eew ? eewDisplay.predictedIntensity(r, { maximumOnly: true }) : '';
      return { ...base,
        epicenter: r.seismic_epicenter ? 'epicenter:' + r.seismic_epicenter : null,
        magnitude: assumptive ? null : magnitudeClip(r.magnitude),
        depth: assumptive ? null : depthClip(r.depth_of_hypocenter),
        predicted: !predicted ? null : predicted.endsWith('程度以上')
          ? 'predicted-over:' + predicted.replace('程度以上', '') : 'predicted:' + predicted,
        intensity: event.phase === 'intensity' && maximumIntensity(r.seismic_intensities)
          ? 'intensity:' + maximumIntensity(r.seismic_intensities) : null,
        reportTime: r.report_time || null, local: event.phase === 'intensity' ? localIntensities(r) : {},
        areas: eew ? (r.eew_forecast_regions || []).map(areaName) : [],
        // 地図の「お知らせ」と同じ文(「この地震による津波の心配はありません。」など)
        notices: [...new Set(r.notifications_on_disaster_prevention || [])].map(text => 'notice:' + text) };
    }
    if (event.kind === 'tsunami') {
      if (r.disaster_category_no !== 5) return null; // 北西太平洋津波情報は読まない
      const height = r.tsunami_heights?.[0];
      return { ...base, level: tsunamiLevel(r), areas: (r.tsunami_forecast_regions || []).map(areaName),
        height: height ? 'height:' + height : null };
    }
    return { ...base, hazard: r.a4_hazard_type ? 'hazard:' + r.a4_hazard_type : null,
      areas: (r.ex9_target_area_list_ja || []).map(areaName),
      message: r.a11_japanese_library_ja ? 'message:' + r.a11_japanese_library_ja : null };
  }

  function areaClips(areas, has) {
    const known = [...new Set(areas)].filter(name => has('area:' + name));
    const clips = known.slice(0, MAX_AREAS).map(name => 'area:' + name);
    if (clips.length && (known.length > MAX_AREAS || known.length < new Set(areas).size)) clips.push('and-others');
    return clips;
  }
  // 「宮城，岩手では，強い揺れに警戒してください．」最後の地名は文ごと1つの部品にして，続けて読む．
  function cautionClips(areas, has) {
    const clips = areaClips(areas, has);
    if (!clips.length) return [];
    const last = clips.pop();
    return [...clips, last === 'and-others' ? 'caution-others' : last.replace('area:', 'caution:')];
  }
  const targetClips = (areas, has) => {
    const clips = areaClips(areas, has);
    return clips.length ? ['target', ...clips] : [];
  };

  const changedClips = (now, before, keys, has) => keys
    .filter(key => now[key] && now[key] !== before?.[key] && has(now[key])).map(key => now[key]);

  // 「震度5強は，宮城県です．震度5弱は，…です．」続報では，震度が変わった県だけを読む．
  function localClips(now, before, has) {
    const levels = new Map();
    for (const [name, level] of Object.entries(now.local || {})) {
      if (before?.local?.[name] === level) continue;
      if (!levels.has(level)) levels.set(level, []);
      levels.get(level).push(name);
    }
    const strong = Object.values(now.local || {}).some(level => level !== '4未満');
    return [...levels].filter(([level]) => has('at:' + level) && !(strong && level === '4未満'))
      .sort(([a], [b]) => INTENSITY_ORDER.indexOf(b) - INTENSITY_ORDER.indexOf(a))
      .flatMap(([level, names]) => { const clips = areaClips(names, has); return clips.length ? ['at:' + level, ...clips] : []; });
  }

  const newNotices = (now, before) => (now.notices || []).filter(key => !(before?.notices || []).includes(key));

  function earthquakeBody(now, before, has) {
    const notices = newNotices(now, before).filter(has);
    const eew = now.phase === 'eew';
    // 震度の発表後は，観測した震度を先に伝える．
    if (!eew) return [...changedClips(now, before, ['intensity'], has), ...localClips(now, before, has),
      ...changedClips(now, before, ['epicenter', 'magnitude', 'depth'], has), ...notices];
    const body = changedClips(now, before, ['epicenter', 'magnitude', 'depth', 'predicted'], has);
    // 地域を先に伝え，詳細はその後に続ける．続報では，新しく加わった地域だけを読む．
    const areas = before ? now.areas.filter(a => !(before.areas || []).includes(a)) : now.areas;
    const caution = cautionClips(areas, has);
    return [...caution, ...body, ...notices.filter(key => !(now.areas.length && key === STRONG_SHAKING))]; // 警戒の呼びかけは地域と一緒に読んでいる
  }

  function jalertBody(now, before, has) {
    return [...changedClips(now, before, ['hazard'], has),
      ...(before && sameList(now.areas, before.areas) ? [] : targetClips(now.areas, has)),
      ...changedClips(now, before, ['message'], has)];
  }

  const LEVELS = ['major', 'warning', 'advisory', 'other'];
  function tsunamiBody(entries, has) {
    const groups = new Map();
    for (const { now, before } of entries) {
      const levelChanged = now.level !== before?.level;
      const height = now.height && has(now.height) ? now.height : null;
      if (!levelChanged && now.height === before.height) continue;
      if (!levelChanged && !height) continue;
      const key = `${LEVELS.indexOf(now.level)}|${levelChanged ? 0 : 1}|${height || ''}`;
      if (!groups.has(key)) groups.set(key, { level: now.level, levelChanged, height, areas: [] });
      groups.get(key).areas.push(...now.areas);
    }
    const ordered = [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([, group]) => group);
    const clips = [];
    let lastLevel = null;
    for (const group of ordered) {
      if (group.levelChanged && group.level !== lastLevel) { clips.push('tsunami-' + group.level); lastLevel = group.level; }
      clips.push(...targetClips(group.areas, has));
      if (group.height) clips.push(group.height);
    }
    const raised = ordered.filter(group => group.levelChanged).map(group => group.level);
    if (raised.some(level => level === 'major' || level === 'warning')) clips.push('tsunami-evacuate');
    else if (raised.includes('advisory')) clips.push('tsunami-leave-sea');
    return clips;
  }

  // entries: [{now, before}]．同じ種類・同じ区分(本番/訓練/テスト)だけを渡す．
  // updated: 同じ区分ですでに読み上げた情報の続きか．
  function compose(entries, { updated, has }) {
    const { kind, scope, phase } = entries[0].now;
    const body = kind === 'tsunami' ? tsunamiBody(entries, has)
      : kind === 'jalert' ? jalertBody(entries[0].now, entries[0].before, has)
      : earthquakeBody(entries[0].now, entries[0].before, has);
    if (updated && !body.length) return [];
    const intro = updated ? ['updated'] : kind === 'tsunami' ? []
      : [kind === 'jalert' ? 'jalert' : phase === 'eew' ? 'eew' : 'quake'];
    const label = scope === 'training' ? ['training'] : scope === 'test' ? ['test'] : [];
    return ['chime', ...label, ...intro, ...body];
  }

  // 読み上げの途中で更新が来たとき，聞き終えた項目(heard)だけを「伝えた内容」として残す．
  // 聞き終えていない項目は，次の読み上げで最新の値として読む．
  function heardPart({ now, before }, heard, clips) {
    const done = new Set(heard);
    const part = { ...now, areas: before?.areas || [], local: { ...before?.local } };
    if (now.notices) part.notices = now.notices.filter(key => done.has(key) || before?.notices?.includes(key));
    for (const key of SPOKEN_ITEMS) part[key] = done.has(now[key]) ? now[key] : before?.[key] ?? null;
    if (heard.some(key => key.startsWith('caution')) || (now.kind === 'jalert' && heard.length > clips.lastIndexOf('target') && done.has('target')
      && now.areas.slice(0, MAX_AREAS).every(name => done.has('area:' + name)))) part.areas = now.areas;
    let level = null;
    clips.forEach((key, i) => {
      if (key.startsWith('at:')) level = key.slice(3);
      else if (!key.startsWith('area:') && key !== 'and-others') level = null;
      if (level && key.startsWith('area:') && i < heard.length && now.local?.[key.slice(5)] === level) part.local[key.slice(5)] = level;
    });
    return part;
  }

  function composeCancellation(snapshots, has) {
    const { kind, scope, phase } = snapshots[0];
    const label = scope === 'training' ? ['training'] : scope === 'test' ? ['test'] : [];
    if (kind === 'tsunami') return ['chime', ...label, 'tsunami-cancelled', ...targetClips(snapshots.flatMap(s => s.areas), has)];
    return ['chime', ...label, kind === 'jalert' ? 'jalert-cancelled' : phase === 'eew' ? 'eew-cancelled' : 'quake-cancelled'];
  }

  const STRONG_SHAKING = 'notice:強い揺れに警戒してください。';
  const SPOKEN_ITEMS = ['epicenter', 'magnitude', 'depth', 'predicted', 'intensity', 'height', 'message', 'hazard'];
  const isUrgent = s => s.kind === 'jalert' || s.phase === 'eew';
  const priority = s => (s.scope === 'live' ? 100 : 0)
    + (s.phase === 'eew' ? 40 : s.level === 'major' ? 35 : s.kind === 'jalert' ? 30 : s.kind === 'tsunami' ? 20 : 10);

  // 読み終えた内容(spoken)と今の内容の差だけを読む．読んでいる間に続報が重なっても，
  // 次に読む時点の最新の値との差になるため，古い値を順番に読み続けることはない．
  class Announcer {
    constructor({ getEvents, player, eewDisplay, readDisplayed = false, now = Date.now, setTimer = (f, ms) => setTimeout(f, ms), clearTimer = id => clearTimeout(id), log = text => console.log(text) }) {
      Object.assign(this, { getEvents, player, eewDisplay, readDisplayed, now, setTimer, clearTimer, log });
      this.enabled = false; this.spoken = new Map(); this.latest = new Map();
      this.resumed = new Set(); // 更新で中断し，続きを読む情報
      this.cancellations = []; this.current = null; this.holdUntil = 0; this.timer = null;
    }
    enable() { this.enabled = true; this.schedule(URGENT_DELAY_MS); }
    hold(ms = RECONNECT_HOLD_MS) { this.holdUntil = Math.max(this.holdUntil, this.now() + ms); this.schedule(ms); }
    // テスト画面で最初からやり直すとき．読み終えた記録も消し，同じ内容をもう一度読めるようにする．
    reset() {
      this.interrupt(); this.resumed.clear(); this.spoken.clear(); this.latest.clear(); this.cancellations = []; this.holdUntil = 0;
    }
    changed({ reason, ids = [] }) {
      if (!this.enabled) return;
      if (reason === 'clear') { this.hold(); return; }
      if (reason === 'cancel') {
        const cancelled = ids.map(id => this.spoken.get(id) || this.current?.entries?.find(e => e.id === id)?.now).filter(Boolean);
        for (const id of ids) this.spoken.delete(id);
        if (this.current?.entries?.some(e => ids.includes(e.id))) this.interrupt();
        this.cancellations.push(...cancelled);
      }
      this.schedule(URGENT_DELAY_MS);
    }
    schedule(ms) {
      const at = this.now() + ms;
      if (this.timer != null && this.timerAt <= at && this.timerAt > this.now()) return;
      this.clearTimer(this.timer); this.timerAt = at;
      this.timer = this.setTimer(() => { this.timer = null; this.evaluate(); }, ms);
    }
    interrupt() { this.current = null; this.player.stop(); }
    has(key) { return this.player.has(key); }
    forgotten(memo, now) { return !!memo && now - memo.lastSeen > (memo.kind === 'earthquake' ? FORGET_QUAKE_MS : FORGET_MS); }

    // 古くても，まだ表示中の震源・震度・津波は，音を出せるようになった時に読む(サイトのみ)．
    // 緊急地震速報とJアラートは，過ぎた揺れや危険を「いま」と誤解させるので，古ければ読まない．
    stale(event, snap, now) {
      if (now - event.firstReceivedAt <= STALE_MS) return false;
      return !(this.readDisplayed && (snap.kind === 'tsunami' || (snap.kind === 'earthquake' && snap.phase !== 'eew')));
    }

    candidates() {
      const now = this.now(), active = new Set(), groups = new Map();
      let wait = Infinity;
      for (const event of this.getEvents()) {
        active.add(event.id);
        const snap = snapshot(event, this.eewDisplay);
        if (!snap) continue;
        // 読めない値(震央「未設定」など)は「ない」として扱い，更新とみなさない．
        for (const key of SPOKEN_ITEMS) if (snap[key] && !this.has(snap[key])) snap[key] = null;
        if (snap.notices) snap.notices = snap.notices.filter(key => this.has(key));
        mergeIntensities(snap, this.latest.get(event.id)?.snap || this.spoken.get(event.id));
        // 同じ電文の繰り返しでは待ち直さないよう，内容が変わった時刻だけを覚える．
        const content = JSON.stringify(snap);
        if (this.latest.get(event.id)?.content !== content) this.latest.set(event.id, { content, snap, at: now });
        if (this.forgotten(this.spoken.get(event.id), now)) this.spoken.delete(event.id);
        const memo = this.spoken.get(event.id);
        if (memo) memo.lastSeen = now;
        else if (!this.resumed.has(event.id) && this.stale(event, snap, now)) {
          this.spoken.set(event.id, { ...snap, lastSeen: now });
          continue;
        }
        // 津波は予報区ごとに別のイベントなので，まとめて1回で読む．
        const key = snap.kind === 'tsunami' ? `${snap.scope}|tsunami` : event.id;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push({ id: event.id, now: snap, before: memo || null });
      }
      for (const [id, memo] of this.spoken) if (!active.has(id) && this.forgotten(memo, now)) this.spoken.delete(id);
      for (const id of this.latest.keys()) if (!active.has(id)) this.latest.delete(id);
      const list = [];
      for (const entries of groups.values()) {
        const { kind, scope } = entries[0].now;
        if (!isUrgent(entries[0].now)) {
          const remaining = Math.max(...entries.map(e => this.latest.get(e.id).at)) + SETTLE_MS - now;
          if (remaining > 0) { wait = Math.min(wait, remaining); continue; }
        }
        const updated = kind === 'tsunami'
          ? [...this.spoken].some(([id, s]) => active.has(id) && s.kind === 'tsunami' && s.scope === scope)
            || entries.some(e => this.resumed.has(e.id)) : !!entries[0].before;
        const clips = compose(entries, { updated, has: key => this.has(key) });
        if (entries.some(e => this.resumed.has(e.id))) clips.shift(); // 中断した続きは，注意音を繰り返さずすぐ話す
        const rank = Math.max(...entries.map(e => priority(e.now)));
        if (clips.length) list.push({ entries, clips, rank, first: !updated });
        else this.commit(entries); // 読む項目がない変化(震源が未設定になった等)も覚える
      }
      if (wait < Infinity) this.schedule(wait);
      return list.sort((a, b) => b.rank - a.rank);
    }
    commit(entries) {
      for (const { id, now, before } of entries) {
        // 続報で項目が欠けても，前に読んだ値を覚えておき，同じ値を「更新」として読み直さない．
        const merged = { ...now, lastSeen: this.now() };
        for (const key of SPOKEN_ITEMS) {
          if (merged[key] == null && before?.[key] != null) merged[key] = before[key];
        }
        if (now.kind === 'earthquake') {
          if (now.phase !== 'eew' && before?.areas) merged.areas = before.areas;
          merged.local = { ...before?.local, ...now.local };
          if (!now.notices?.length && before?.notices) merged.notices = before.notices;
        }
        this.spoken.set(id, merged);
        this.resumed.delete(id);
      }
    }
    evaluate() {
      if (!this.enabled) return;
      const held = this.holdUntil - this.now();
      if (held > 0) { this.schedule(held); return; }
      if (!this.player.ready()) { this.player.unlock(); return; }
      let list = this.candidates();
      if (this.current?.entries.length) {
        const update = list.find(item => this.updatesCurrent(item));
        if (update) { this.breakOff(); list = this.candidates(); }
      }
      const next = list[0];
      if (this.current) {
        const urgent = next && next.first && next.rank > this.current.rank
          && (isUrgent(next.entries[0].now) || (next.rank >= 100 && this.current.rank < 100));
        if (!urgent) return;
        this.interrupt(); // 読みかけの情報は読み終えていないので，あとで読み直す
      }
      if (this.cancellations.length && !(next && next.first && isUrgent(next.entries[0].now))) {
        const head = this.cancellations[0];
        const same = this.cancellations.filter(s => s.kind === head.kind && s.scope === head.scope && (s.kind === 'tsunami' || s === head));
        this.cancellations = this.cancellations.filter(s => !same.includes(s));
        this.speak({ entries: [], clips: composeCancellation(same, key => this.has(key)), rank: priority(head) });
      } else if (next) this.speak(next);
    }
    // いま読んでいる情報そのものが更新されたか．
    updatesCurrent({ entries }) {
      const current = new Map(this.current.entries.map(e => [e.id, e.now]));
      const { kind, scope } = this.current.entries[0].now;
      if (entries[0].now.kind !== kind || entries[0].now.scope !== scope) return false;
      if (kind !== 'tsunami' && !current.has(entries[0].id)) return false;
      const changes = entries.map(e => ({ ...e, before: current.get(e.id) || e.before }));
      return compose(changes, { updated: true, has: key => this.has(key) }).length > 0;
    }
    // 更新が来たので読み上げを止め，聞き終えた項目だけを残す．
    breakOff() {
      const { entries, clips } = this.current;
      const heard = clips.slice(0, this.player.heard());
      const introduced = heard.some(key => ['updated', 'eew', 'quake', 'jalert'].includes(key) || key.startsWith('tsunami-'));
      this.interrupt();
      if (!introduced) return;
      for (const entry of entries) {
        this.resumed.add(entry.id);
        // 津波は避難の呼びかけまでで一続きなので，途中で止めたら全体を読み直す．
        if (entry.now.kind !== 'tsunami') this.spoken.set(entry.id, { ...heardPart(entry, heard, clips), lastSeen: this.now() });
      }
    }
    speak(item) {
      this.current = item;
      Promise.resolve(this.player.play(item.clips)).catch(() => false).then(finished => {
        if (this.current !== item) return; // 割り込み・停止された
        this.log(`音声アナウンス${finished ? '' : '(再生できず)'}: ${item.clips.join(' ')}`);
        this.current = null;
        this.commit(item.entries);
        this.evaluate();
      });
    }
  }

  // 前の部品との間(秒)．文の切れ目は長く，地名の列挙や語尾は短くする．
  function gapBefore(key, previous) {
    if (previous == null) return 0;
    if (previous === 'chime' || key === 'and-others' || key === 'caution-others') return 0;
    if (previous === 'target' || previous.startsWith('at:')) return 0.04;
    if (previous.startsWith('area:') && /^(area|caution):/.test(key)) return 0.05;
    return 0.18;
  }

  // 配信サーバーはCPUの順番待ちが長く，既定の小さなバッファでは音が細かく途切れる．
  // 0.2秒なら，同じサーバーの実測で，4秒間の途切れが39回から0回になった．
  const STREAM_LATENCY_SEC = 0.2;

  class ClipPlayer {
    constructor({ base = CLIP_BASE, suspendWhenIdle = false } = {}) {
      this.base = base; this.suspendWhenIdle = suspendWhenIdle;
      this.context = null; this.clips = null; this.buffers = new Map(); this.sources = []; this.ends = []; this.token = 0;
    }
    async open() {
      const Context = globalThis.AudioContext || globalThis.webkitAudioContext;
      if (!Context) throw new Error('AudioContext is not available');
      this.context ||= new Context(this.suspendWhenIdle ? { latencyHint: STREAM_LATENCY_SEC } : undefined);
      // resume()は利用者の操作があるまで終わらないことがあるので，待たない．
      this.context.resume().catch(() => {});
      if (!this.clips) {
        const response = await fetch(this.base + 'manifest.json');
        if (!response.ok) throw new Error('voice manifest: ' + response.status);
        const manifest = await response.json();
        this.credit = manifest.credit; this.clips = new Map(Object.entries(manifest.clips));
        // 緊急時にすぐ話せるよう，決まり文句と震度を先に読み込む．
        const core = [...this.clips.keys()].filter(key => !/^(area|caution|epicenter|magnitude|depth|message|notice):/.test(key));
        Promise.all(core.map(key => this.load(key))).catch(() => {});
      }
    }
    blocked() { return !this.suspendWhenIdle && !!this.context && this.context.state !== 'running'; }
    // 音を出す許可が後から得られることがある(埋め込み元の画面を操作したときなど)ので，必要になるたび再開を試みる．
    unlock() { if (this.blocked()) this.context.resume().catch(() => {}); }
    ready() { return !!this.clips && !this.blocked(); }
    has(key) { return !!this.clips?.has(key); }
    load(key) {
      if (!this.buffers.has(key)) {
        const request = (async () => {
          for (let attempt = 0; ; attempt++) {
            try {
              const response = await fetch(this.base + this.clips.get(key), { signal: AbortSignal.timeout(4000) });
              if (!response.ok) throw new Error(String(response.status));
              return await this.context.decodeAudioData(await response.arrayBuffer());
            } catch (error) {
              if (attempt >= 1) { this.buffers.delete(key); console.warn('音声の部品を読み込めませんでした:', key, error); return null; }
            }
          }
        })();
        this.buffers.set(key, request);
        if (this.buffers.size > 400) this.buffers.delete(this.buffers.keys().next().value);
      }
      return this.buffers.get(key);
    }
    async play(keys) {
      const token = ++this.token;
      const loaded = await Promise.all(keys.map(async key => ({ key, buffer: await this.load(key) })));
      if (token !== this.token) return false;
      await this.context.resume();
      if (token !== this.token) return false;
      let at = this.context.currentTime + 0.05, previous = null;
      const ends = [];
      const parts = loaded.filter(part => part.buffer);
      this.ends = [];
      if (!parts.length) return false;
      this.sources = parts.map(({ key, buffer }) => {
        const source = this.context.createBufferSource();
        source.buffer = buffer; source.connect(this.context.destination);
        at += gapBefore(key, previous); source.start(at);
        at += buffer.duration; ends.push(at); previous = key;
        return source;
      });
      // 読み込めなかった部品は，直前の部品が終わった時点で済んだものとして数える．
      let end = 0; const times = new Map(parts.map((part, i) => [part, ends[i]]));
      this.ends = loaded.map(part => (end = times.get(part) ?? end));
      await new Promise(resolve => { this.finish = resolve; this.sources.at(-1).onended = resolve; });
      if (token !== this.token) return false;
      if (this.suspendWhenIdle) {
        // 出力待ちの音が残っているうちに止めると，語尾が欠ける．
        const rest = (this.context.outputLatency || 0) * 1000 + 500;
        setTimeout(() => { if (token === this.token) this.context.suspend().catch(() => {}); }, rest);
      }
      return true;
    }
    // 最後まで鳴り終えた部品の数．
    heard() { return this.ends.filter(end => end <= this.context.currentTime).length; }
    stop() {
      this.token++; this.ends = [];
      for (const source of this.sources) { try { source.stop(); } catch { /* 開始前・終了後 */ } }
      this.sources = [];
      this.finish?.();
    }
  }

  return { Announcer, ClipPlayer, compose, composeCancellation, snapshot, gapBefore, CLIP_BASE };
});
