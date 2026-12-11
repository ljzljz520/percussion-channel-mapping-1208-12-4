// 换鼓排班表面板：浏览器与 Node 验收共用同一份 /src/schedule.mjs。
// 舞台监督挑场次、切策略、看每面鼓几点能撤；搬运员在表格里直接指派，
// 指派结果实时重算签领交接链。

import {
  MuxFeeder,
  buildScheduleManifest,
  verifyClaimChain,
  simulateStageSetup,
  REMOVE_STRATEGIES,
  DEFAULT_CARRIERS,
} from '/src/schedule.mjs';

const $ = (id) => document.getElementById(id);

const STATUS_TEXT = {
  ready: ['可撤场', 'st-ok'],
  waiting: ['等待未来锤', 'st-wait'],
  swapped: ['换鼓离台', 'st-swap'],
  'rejected-early': ['早撤被拒', 'st-bad'],
  'no-marker': ['缺撤场签', 'st-bad'],
  'no-hit': ['缺击打凭据', 'st-bad'],
};

const els = {
  fragment: $('sched-fragment'),
  session: $('sched-session'),
  strategy: $('sched-strategy'),
  spares: $('sched-spares'),
  reload: $('sched-reload'),
  status: $('sched-status'),
  tbody: $('sched-tbody'),
  setup: $('sched-setup'),
  handoff: $('sched-handoff'),
};

let index = null;
const muxCache = new Map(); // fragment id -> MuxFeeder（两场三路已喂入）
let carrierOverride = new Map(); // `${sessionId}:${channel}` -> carrier

function fmtMs(ms) {
  if (ms == null) return '—';
  return `${ms} ms`;
}

async function loadIndex() {
  const res = await fetch('/data/transitions/index.json');
  if (!res.ok) throw new Error(`index.json HTTP ${res.status}`);
  index = await res.json();
  els.fragment.innerHTML = '';
  for (const fx of index.fixtures) {
    const opt = document.createElement('option');
    opt.value = String(fx.id);
    const conflict = fx.futureHits.length ? ` · 冲突×${fx.futureHits.length}` : '';
    opt.textContent = `片段 ${String(fx.id).padStart(2, '0')}${conflict}`;
    els.fragment.appendChild(opt);
  }
}

async function loadFragment(id) {
  if (muxCache.has(id)) return muxCache.get(id);
  const fx = index.fixtures.find((f) => f.id === id);
  const [s1, s2, ctrl] = await Promise.all([
    fetch(`/data/transitions/${fx.files.s1}`).then((r) => r.arrayBuffer()),
    fetch(`/data/transitions/${fx.files.s2}`).then((r) => r.arrayBuffer()),
    fetch(`/data/transitions/${fx.files.ctrl}`).then((r) => r.arrayBuffer()),
  ]);
  const mux = new MuxFeeder();
  mux.push(fx.session1.sessionId, new Uint8Array(s1));
  mux.push(fx.session2.sessionId, new Uint8Array(s2));
  // 撤场签/未来锤帧内带 sessionId，即使与场次2 的流共线也不会串路。
  mux.push(fx.session2.sessionId, new Uint8Array(ctrl));
  muxCache.set(id, mux);
  return mux;
}

function currentSessions(mux, fx) {
  return els.session.value === '1'
    ? [mux.get(fx.session1.sessionId)]
    : [mux.get(fx.session2.sessionId), mux.get(fx.session1.sessionId)];
}

function render() {
  if (!index) return;
  const id = Number(els.fragment.value);
  const fx = index.fixtures.find((f) => f.id === id);
  const mux = muxCache.get(id);
  if (!fx || !mux) return;
  const strategy = els.strategy.value;
  const sessions = currentSessions(mux, fx);
  const primary = sessions[0];

  // 用排班汇总器生成签领号与搬运员，再允许监督手工改派。
  const manifest = buildScheduleManifest(sessions, { strategy, carriers: DEFAULT_CARRIERS });
  const claim = verifyClaimChain(manifest);
  const list = primary.removalList({ strategy });

  els.tbody.innerHTML = '';
  for (const item of list) {
    const key = `${primary.sessionId}:${item.channel}`;
    const assignment = manifest.assignments.find((a) => a.sessionId === primary.sessionId && a.channel === item.channel);
    const effectiveCarrier = carrierOverride.get(key) ?? assignment?.carrier ?? null;
    const tr = document.createElement('tr');
    tr.className = item.removable ? '' : 'row-blocked';
    const [stText, stClass] = STATUS_TEXT[item.status] ?? [item.status, 'st-bad'];
    const markerText = item.marker
      ? `${fmtMs(item.marker.earliestRemoveMs)}（签 #${item.marker.seq}）`
      : '无有效签';
    const futureText = item.futureHits.length
      ? item.futureHits.map((f) => `#${f.seq}@${f.tsMs}`).join('、')
      : '无';
    const carrierOptions = DEFAULT_CARRIERS.map((c) => {
      const selected = effectiveCarrier === c ? ' selected' : '';
      return `<option value="${c}"${selected}>${c}</option>`;
    }).join('');
    const claimToken = assignment && effectiveCarrier
      ? `S${item.sessionId}-D${item.channel}-${item.marker.seq}@${assignment.removeAtMs}·${effectiveCarrier.slice(-2)}`
      : '—';
    tr.innerHTML = `
      <td class="drum-cell ${item.drum}">鼓 ${item.drum}</td>
      <td>${item.lastHit ? `#${item.lastHit.seq} · ${fmtMs(item.lastHit.tsMs)}` : '—'}</td>
      <td>${markerText}</td>
      <td>${futureText}</td>
      <td><span class="status-pill ${stClass}">${stText}</span></td>
      <td><b>${item.removable ? fmtMs(item.removeAtMs) : '不可撤'}</b></td>
      <td>${item.removable ? `<select data-key="${key}" class="carrier-select">${carrierOptions}</select>` : '—'}</td>
      <td class="claim-token">${claimToken}</td>`;
    els.tbody.appendChild(tr);
  }

  els.tbody.querySelectorAll('.carrier-select').forEach((sel) => {
    sel.addEventListener('change', () => {
      carrierOverride.set(sel.dataset.key, sel.value);
      render();
    });
  });

  renderSetup(primary, fx, strategy);
  renderHandoff(manifest, carrierOverride);
  const blocked = list.filter((r) => !r.removable).length;
  els.status.textContent = `片段 ${String(id).padStart(2, '0')} · 场次${els.session.value} · ${strategy} 策略 · `
    + `可撤 ${list.length - blocked}/${list.length} 面 · 签领核查 ${claim.ok ? '通过' : `${claim.violations.length} 项异常`}`;
  els.status.style.color = claim.ok ? '#46c98b' : '#ef5b6b';
}

function renderSetup(session, fx, strategy) {
  const demand = [{ channel: 1, neededAtMs: fx.session2.neededAtMs }, { channel: 2, neededAtMs: fx.session2.neededAtMs }];
  const inventory = Math.max(0, Number(els.spares.value) || 0);
  const setup = simulateStageSetup(session.removalList({ strategy }), demand, { inventory });
  const OUTCOME = {
    'ready-on-time': ['准时就位', 'st-ok'],
    'spare-substituted': ['备用鼓顶替', 'st-swap'],
    missing: ['缺台', 'st-bad'],
    late: ['迟到', 'st-wait'],
    unresolved: ['凭据不足', 'st-bad'],
  };
  els.setup.innerHTML = setup.results.map((r) => {
    const [text, cls] = OUTCOME[r.outcome] ?? [r.outcome, 'st-bad'];
    return `<div class="setup-row"><span class="drum-tag drum-${r.drum}">鼓${r.drum}</span>
      <span class="status-pill ${cls}">${text}</span>
      <span class="muted">需求 ${fmtMs(r.neededAtMs)}${r.removedAtMs != null ? ` · 离台 ${fmtMs(r.removedAtMs)}` : ''}</span></div>`;
  }).join('') + `<div class="setup-summary ${setup.ok ? 'ok' : 'bad'}">装台 ${setup.ok ? '全部满足' : '存在缺口'} · 备用鼓耗用 ${setup.spareUsed}/${inventory}</div>`;
}

function renderHandoff(manifest, overrides) {
  if (!manifest.handoffChain.length) {
    els.handoff.innerHTML = '<div class="muted">本场次无签领记录</div>';
    return;
  }
  els.handoff.innerHTML = manifest.handoffChain.map((h) => {
    const signedBy = overrides.get(`${h.fromSession}:${h.channel}`) ?? h.signedOutBy;
    const receivedBy = h.toSession != null
      ? (overrides.get(`${h.toSession}:${h.channel}`) ?? h.receivedBy)
      : null;
    return `
    <div class="handoff-row">
      <span class="drum-tag drum-${h.drum}">鼓${h.drum}</span>
      <span>场次${h.fromSession} 由 <b>${signedBy}</b> 签走</span>
      <span class="muted">${receivedBy ? `场次${h.toSession} ${receivedBy} 接回` : '末场未再排'}</span>
    </div>`;
  }).join('');
}

async function init() {
  await loadIndex();
  await loadFragment(Number(els.fragment.value) || 0);
  els.fragment.addEventListener('change', async () => {
    els.status.textContent = '载入中…';
    await loadFragment(Number(els.fragment.value));
    render();
  });
  els.session.addEventListener('change', render);
  els.strategy.addEventListener('change', render);
  els.spares.addEventListener('change', render);
  els.reload.addEventListener('click', () => {
    muxCache.clear();
    carrierOverride.clear();
    init().catch((err) => { els.status.textContent = err.message; els.status.style.color = '#ef5b6b'; });
  });
  render();
}

init().catch((err) => {
  els.status.textContent = '排班夹具载入失败：' + err.message;
  els.status.style.color = '#ef5b6b';
});
