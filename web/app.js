// 合奏台前端：与 Node 验收共用同一份 protocol/engine/stage-view/audio-synth。
// 界面只渲染引擎按“已提交映射”产出的归因锤；慢喂时部分声明不产生任何换鼓状态。

import { FrameParser, FrameType } from '/src/protocol.mjs';
import { EnsembleEngine } from '/src/engine.mjs';
import { createStageView, TimelineScheduler } from '/src/stage-view.mjs';
import { synthesizeHit } from '/src/audio-synth.mjs';

const $ = (id) => document.getElementById(id);
const SVG_NS = 'http://www.w3.org/2000/svg';
const PPB = 46; // 每拍格像素
const X0 = 70; // 时间轴左侧鼓道标签宽度
const LANE_Y = { A: 78, B: 178 };
const DRUM_COLOR = { A: '#e85d4a', B: '#2fb6c9' };
const DRUM_NAME_CN = { A: '鼓 A', B: '鼓 B' };

const els = {
  status: $('badge-status'), epoch: $('badge-epoch'), lag: $('badge-lag'),
  playBtn: $('btn-play'), playLabel: $('btn-play-label'), stopBtn: $('btn-stop'),
  speed: $('speed'), fastBtn: $('btn-fast'), dripBtn: $('btn-drip'), dripMs: $('drip-ms'),
  fileInput: $('file-input'), feedProgress: $('feed-progress'),
  mappingTable: $('mapping-table'), declAssembly: $('decl-assembly'),
  declLabel: $('decl-assembly-label'), declBar: $('decl-progress-bar'),
  declLog: $('decl-log'), verify: $('verify-panel'),
  scoreScroll: $('score-scroll'), scoreInner: $('score-inner'), scoreSvg: $('score-svg'), playhead: $('playhead'),
  tbody: $('hit-tbody'), tableCount: $('table-count'),
  count: { A: $('count-A'), B: $('count-B') }, last: { A: $('last-A'), B: $('last-B') }, vel: { A: $('vel-A'), B: $('vel-B') },
  bind: { A: $('bind-A'), B: $('bind-B') },
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function svgEl(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  return node;
}

let sampleBytes = null;
let record = null;
let engine = null;
let parser = null;
let view = createStageView();
let scheduler = null;
let audioCtx = null;
let pausedAtMs = 0;
let lagMax = 0;
let dripRunning = false;
let loadedName = '';

// ---------- 日志 / 映射面板 ----------

function addLog(text, kind = '') {
  if (els.declLog.querySelector('.muted')) els.declLog.innerHTML = '';
  const li = document.createElement('li');
  if (kind) li.className = kind;
  li.textContent = text;
  els.declLog.prepend(li);
  while (els.declLog.children.length > 60) els.declLog.lastChild.remove();
}

function formatMapping(map) {
  return Object.entries(map).map(([ch, d]) => `通道${ch}→鼓${d}`).join('，');
}

function renderMapping() {
  if (!engine) return;
  const snap = engine.mappingSnapshot;
  els.epoch.textContent = `映射纪元 E${engine.committedEpoch}`;
  els.epoch.className = 'badge ' + (engine.committedEpoch > 0 ? 'badge-ok' : 'badge-muted');
  if (engine.committedEpoch === 0) {
    els.mappingTable.innerHTML = '<div class="muted">声明字节未攒齐：保持无映射，绝不提前换鼓</div>';
    els.bind.A.textContent = '通道配对：等待声明';
    els.bind.B.textContent = '通道配对：等待声明';
    return;
  }
  els.mappingTable.innerHTML = '';
  for (const [ch, drum] of Object.entries(snap).sort((a, b) => Number(a[0]) - Number(b[0]))) {
    const row = document.createElement('div');
    row.className = 'map-row';
    row.innerHTML = `<span class="ch-tag">通道 ${ch}</span><span class="arrow">配对 →</span>
      <span class="map-drum ${drum}">${DRUM_NAME_CN[drum] ?? drum}</span>`;
    els.mappingTable.appendChild(row);
  }
  const reverse = { A: [], B: [] };
  for (const [ch, d] of Object.entries(snap)) (reverse[d] ??= []).push(ch);
  els.bind.A.innerHTML = reverse.A.length
    ? `当前由通道 ${reverse.A.join('、')} 配对到鼓 A`
    : '当前无通道配对到鼓 A';
  els.bind.B.innerHTML = reverse.B.length
    ? `当前由通道 ${reverse.B.join('、')} 配对到鼓 B`
    : '当前无通道配对到鼓 B';
}

function setStatus(text, cls = 'badge-muted') {
  els.status.textContent = text;
  els.status.className = 'badge ' + cls;
}

function updateLagBadge(lastLagMs) {
  const beatMs = engine?.streamInfo?.beatMs ?? record?.beatMs ?? 500;
  lagMax = Math.max(lagMax, lastLagMs);
  const cells = lastLagMs / beatMs;
  const maxCells = lagMax / beatMs;
  const boundCells = 2;
  const cls = maxCells <= boundCells ? 'badge-ok' : maxCells <= boundCells * 1.5 ? 'badge-warn' : 'badge-bad';
  els.lag.className = 'badge ' + cls;
  els.lag.textContent = `显示滞后 ${lastLagMs.toFixed(0)}ms（${cells.toFixed(2)} 格，最大 ${maxCells.toFixed(2)}/${boundCells} 格）`;
}

// ---------- 鼓面动画 ----------

// 由鼓面模型产出的 flash 驱动 SVG 涟漪、鼓面受击闪光与计数标签。
function renderFlash(flash) {
  if (!flash) return;
  const g = $(`ripples-${flash.drum}`);
  if (g) {
    const color = DRUM_COLOR[flash.drum];
    const endR = 34 + (flash.velocity / 127) * 42;
    const ring = svgEl('circle', {
      class: 'ripple-ring', cx: flash.x.toFixed(1), cy: flash.y.toFixed(1), r: 7,
      stroke: color, style: `--end-r:${endR.toFixed(1)}px`,
    });
    const dot = svgEl('circle', {
      class: 'ripple-dot', cx: flash.x.toFixed(1), cy: flash.y.toFixed(1),
      r: (3 + (flash.velocity / 127) * 3).toFixed(1), fill: color,
    });
    g.appendChild(ring);
    g.appendChild(dot);
    setTimeout(() => { ring.remove(); dot.remove(); }, 780);
  }

  const svg = $(`head-${flash.drum}`);
  if (svg) {
    svg.classList.remove('strike');
    void svg.getBoundingClientRect();
    svg.classList.add('strike');
  }
  const center = $(`flash-${flash.drum}`);
  if (center) {
    center.classList.remove('strike');
    void center.offsetWidth;
    center.classList.add('strike');
  }

  const head = view.heads[flash.drum];
  els.count[flash.drum].textContent = String(head.hits);
  els.last[flash.drum].textContent = `#${flash.seq}`;
  els.vel[flash.drum].textContent = String(flash.velocity);
}

// 所有“被呈现的敲击”（喂流到达、实时调度、点击试听）都走同一条路径：
// 先更新与 DOM 无关的鼓面模型，再用返回的 flash 渲染。
function presentHit(hit) {
  if (!hit || (hit.drum !== 'A' && hit.drum !== 'B')) return null;
  return renderFlash(view.applyHit(hit, performance.now()));
}

// 开始一场实时演出：鼓面计数归零，只统计本场调度分派的敲击。
function resetHeadsForPlayback() {
  view = createStageView();
  for (const d of ['A', 'B']) {
    $(`ripples-${d}`).innerHTML = '';
    els.count[d].textContent = '0';
    els.last[d].textContent = '—';
    els.vel[d].textContent = '—';
  }
}

// 停止演出后回到“整份记录概览”：计数恢复为两鼓归属总数，不补放涟漪。
function settleHeadsToRecord() {
  view = createStageView();
  if (engine) for (const h of engine.hits) view.applyHit(h, 0);
  for (const d of ['A', 'B']) {
    $(`ripples-${d}`).innerHTML = '';
    els.count[d].textContent = String(view.heads[d].hits);
    const last = view.heads[d].last;
    els.last[d].textContent = last ? `#${last.seq}` : '—';
    els.vel[d].textContent = last ? String(last.velocity) : '—';
  }
}

// ---------- 时间轴纸谱 ----------

function scoreDimensions() {
  const totalBeats = record?.totalBeats ?? (engine ? Math.max(...engine.hits.map((h) => h.beat ?? 0)) + 1 : 72);
  const W = X0 + totalBeats * PPB + 14;
  return { totalBeats, W, H: 250 };
}

function renderScoreBase() {
  const { totalBeats, W, H } = scoreDimensions();
  els.scoreInner.style.width = `${W}px`;
  els.scoreSvg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  els.scoreSvg.innerHTML = '';

  // 纸色背景与鼓道
  els.scoreSvg.appendChild(svgEl('rect', { x: 0, y: 0, width: W, height: H, fill: '#fbf7ef' }));
  for (const [d, cy] of Object.entries(LANE_Y)) {
    const y = cy - 44;
    els.scoreSvg.appendChild(svgEl('rect', {
      x: X0 - 8, y, width: W - X0 - 6, height: 88, rx: 12,
      fill: '#ffffff', stroke: '#d8dee9', 'stroke-width': 1.4,
    }));
    els.scoreSvg.appendChild(svgEl('rect', { x: X0 - 8, y, width: 7, height: 88, rx: 3.5, fill: DRUM_COLOR[d] }));
    const label = svgEl('text', { x: 16, y: cy + 6, 'font-size': 20, 'font-weight': 700, fill: DRUM_COLOR[d] });
    label.textContent = `鼓 ${d}`;
    els.scoreSvg.appendChild(label);
  }

  // 拍网格
  for (let b = 0; b <= totalBeats; b++) {
    const x = X0 + b * PPB;
    const bar = b % 4 === 0;
    els.scoreSvg.appendChild(svgEl('line', {
      x1: x, y1: 30, x2: x, y2: 222,
      stroke: bar ? '#9aa7b8' : '#d8dee9', 'stroke-width': bar ? 1.3 : 0.7,
    }));
    if (bar && b < totalBeats) {
      const t = svgEl('text', { x: x + 3, y: 244, 'font-size': 11, fill: '#6b7888' });
      t.textContent = `第 ${b / 4 + 1} 小节`;
      els.scoreSvg.appendChild(t);
    }
  }
  for (let b2 = 1; b2 < totalBeats * 2; b2 += 2) {
    const x = X0 + (b2 / 2) * PPB;
    els.scoreSvg.appendChild(svgEl('line', { x1: x, y1: 34, x2: x, y2: 222, stroke: '#e7ebf1', 'stroke-width': 0.6 }));
  }

  // 切换边界
  if (record?.switches) {
    for (const sw of record.switches) {
      const x = X0 + sw.atBeat * PPB;
      els.scoreSvg.appendChild(svgEl('line', {
        x1: x, y1: 30, x2: x, y2: 222, stroke: '#d99a2b', 'stroke-width': 1.5,
        'stroke-dasharray': '6 5', opacity: 0.85,
      }));
      const t = svgEl('text', { x, y: 24, 'font-size': 11, 'font-weight': 700, fill: '#8a5d12', 'text-anchor': 'middle' });
      t.textContent = `S${sw.switchId}`;
      els.scoreSvg.appendChild(t);
    }
    const trap = record.trap;
    const xt = X0 + trap.atBeat * PPB;
    const t = svgEl('text', { x: xt, y: 128, 'font-size': 11.5, 'font-weight': 700, fill: '#8a5d12', 'text-anchor': 'middle' });
    t.textContent = `#${trap.oldSeq}/#${trap.newSeq} 同标同时刻`;
    els.scoreSvg.appendChild(t);
  }

  const dotLayer = svgEl('g', { id: 'score-dots' });
  els.scoreSvg.appendChild(dotLayer);
}

function addScoreDot(hit) {
  let layer = $('score-dots');
  if (!layer) { renderScoreBase(); layer = $('score-dots'); }
  const x = X0 + (hit.beat ?? hit.tsMs / (engine?.streamInfo?.beatMs ?? 500)) * PPB;
  const y = LANE_Y[hit.drum] ?? 128;
  const r = 6 + (hit.velocity / 127) * 5;
  const isTwin = record && (hit.seq === record.trap.oldSeq || hit.seq === record.trap.newSeq);
  if (isTwin) {
    layer.appendChild(svgEl('circle', { cx: x, cy: y, r: r + 6, fill: 'none', stroke: '#d99a2b', 'stroke-width': 2.4 }));
  }
  const c = svgEl('circle', {
    class: 'score-dot', 'data-seq': hit.seq, cx: x.toFixed(1), cy: y, r: r.toFixed(1),
    fill: DRUM_COLOR[hit.drum] ?? '#888', stroke: '#ffffff', 'stroke-width': 1.5,
  });
  const title = svgEl('title', {});
  title.textContent = `#${hit.seq} 鼓${hit.drum} ${hit.tsMs}ms 音${hit.note} 通道${hit.channel} E${hit.epoch}`;
  c.appendChild(title);
  layer.appendChild(c);
}

function renderScoreDots() {
  const layer = $('score-dots');
  if (layer) layer.innerHTML = '';
  for (const h of engine.hits) addScoreDot(h);
}

// ---------- 明细表 ----------

function addHitRow(hit) {
  const tr = document.createElement('tr');
  tr.dataset.seq = hit.seq;
  if (record && (hit.seq === record.trap.oldSeq)) tr.classList.add('twin-old');
  if (record && (hit.seq === record.trap.newSeq)) tr.classList.add('twin-new');
  const beat = hit.beat == null ? '—' : Number(hit.beat).toFixed(2);
  tr.innerHTML = `<td>${hit.seq}</td><td>${hit.tsMs}</td><td>${beat}</td><td>${hit.note}</td>
    <td>${hit.channel}</td><td>${hit.velocity}</td>
    <td class="drum-cell ${hit.drum}">${hit.drum ?? '未映射'}</td><td>E${hit.epoch}</td>`;
  els.tbody.appendChild(tr);
}

function renderTable() {
  els.tbody.innerHTML = '';
  for (const h of engine.hits) addHitRow(h);
  els.tableCount.textContent = `（${engine.hits.length} 锤）`;
}

// ---------- 载入与喂流 ----------

function resetStage() {
  if (scheduler) { scheduler.stop(); scheduler = null; }
  pausedAtMs = 0;
  lagMax = 0;
  view = createStageView();
  engine = new EnsembleEngine();
  parser = new FrameParser();
  els.tbody.innerHTML = '';
  els.tableCount.textContent = '';
  for (const d of ['A', 'B']) {
    $(`ripples-${d}`).innerHTML = '';
    els.count[d].textContent = '0';
    els.last[d].textContent = '—';
    els.vel[d].textContent = '—';
  }
  els.declLog.innerHTML = '<li class="muted">—</li>';
  els.verify.innerHTML = '';
  els.declAssembly.hidden = true;
  els.declBar.style.width = '0%';
  els.playhead.hidden = true;
  els.playhead.style.left = '0px';
  els.playLabel.textContent = '实时演出';
  els.lag.textContent = '显示滞后 —';
  els.lag.className = 'badge badge-muted';
  renderMapping();
  renderScoreBase();
  setStatus('解析中…', 'badge-warn');
}

function handleEngineEvents(events) {
  for (const e of events) {
    switch (e.kind) {
      case 'stream-info':
        addLog(`流信息：BPM ${e.bpm}，拍格 ${e.beatMs}ms，共用音号 ${e.sharedNote}`, 'applied');
        break;
      case 'declaration-assembled':
        addLog(`乐器声明 E${e.epoch}（S${e.switchId}）整帧收齐校验通过；切换闭合前映射保持 E${engine.committedEpoch}`, 'open');
        break;
      case 'switch-open':
        addLog(`通道切换记号 S${e.switchId} 张开（目标 E${e.epoch}）：旧映射继续有效`, 'open');
        break;
      case 'switch-close':
        addLog(`通道切换记号 S${e.switchId} 闭合`, 'open');
        break;
      case 'declaration-committed':
        renderMapping();
        addLog(`映射生效 E${e.epoch}（${e.via}）：${formatMapping(e.mapping)}`, 'applied');
        break;
      case 'declaration-rejected':
        renderMapping();
        addLog(`迟到旧声明 E${e.epoch} / S${e.switchId} 被拒（${e.reason}）：两鼓配对不互换`, 'rejected');
        break;
      case 'switch-close-awaiting-declaration':
        addLog(`S${e.switchId} 已闭合但声明未到齐，暂不换映射`, 'open');
        break;
      case 'stream-end':
        addLog(`流结束：声明 ${e.attributed}/${e.attributed} 锤已归因`, 'applied');
        break;
      case 'hit':
        addHitRow(e);
        addScoreDot(e);
        presentHit(e);
        break;
      default:
        break;
    }
  }
}

function processFrames(frames) {
  for (const frame of frames) handleEngineEvents(engine.handleFrame(frame));
}

function finalizeLoad(name, canonical) {
  loadedName = name;
  renderMapping();
  if (!els.scoreSvg.querySelector('#score-dots')) renderScoreDots();
  els.tableCount.textContent = `（${engine.hits.length} 锤）`;
  const rejected = engine.rejected.length;
  setStatus(`已载入 ${name} · ${engine.hits.length} 锤 · ${engine.switchLog.filter((s) => s.phase === 'close').length} 次切换闭合`, 'badge-ok');
  els.feedProgress.textContent = `解析完成：${engine.hits.length} 锤，拒绝旧声明 ${rejected} 条`;
  if (canonical) runVerification();
  else {
    els.verify.innerHTML = `<div class="verify-item pass"><span class="verify-mark">✓</span>
      <span>外部流已按生效映射归因 ${engine.hits.length} 锤；非内置样例，不做纸谱逐锤比对。</span></div>`;
  }
}

async function loadSampleFast() {
  if (!sampleBytes) {
    const [streamBuf, recordJson] = await Promise.all([
      fetch('/data/sample.stream').then((r) => r.arrayBuffer()),
      fetch('/data/drummer-record.json').then((r) => r.json()),
    ]);
    sampleBytes = new Uint8Array(streamBuf);
    record = recordJson;
  }
  resetStage();
  processFrames(parser.push(sampleBytes));
  finalizeLoad('sample.stream', true);
  return engine;
}

async function dripSample() {
  if (dripRunning) return;
  if (!sampleBytes || !record) {
    const [streamBuf, recordJson] = await Promise.all([
      fetch('/data/sample.stream').then((r) => r.arrayBuffer()),
      fetch('/data/drummer-record.json').then((r) => r.json()),
    ]);
    sampleBytes = new Uint8Array(streamBuf);
    record = recordJson;
  }
  resetStage();
  dripRunning = true;
  els.dripBtn.disabled = true;
  els.fastBtn.disabled = true;
  els.playBtn.disabled = true;
  const interval = Math.max(0, Number(els.dripMs.value) || 0);
  const total = sampleBytes.length;
  try {
    for (let i = 0; i < total; i++) {
      const frames = parser.push(sampleBytes.subarray(i, i + 1));
      processFrames(frames);
      const p = parser.progress;
      if (p.phase === 'payload' && p.type === FrameType.DECLARE) {
        els.declAssembly.hidden = false;
        const pct = Math.round((p.payloadHave / p.payloadNeed) * 100);
        els.declBar.style.width = `${pct}%`;
        els.declLabel.textContent = `乐器声明字节攒取中 ${p.payloadHave}/${p.payloadNeed}（${pct}%）——映射保持 E${engine.committedEpoch}`;
      } else if (p.phase === 'complete' || p.phase === 'magic') {
        // 帧间隙：保留上一条进度直到下一帧头
      }
      if (i % 64 === 0 || i === total - 1) {
        els.feedProgress.textContent = `逐字节喂入 ${i + 1}/${total}（间隔 ${interval}ms）· 已归因 ${engine.hits.length} 锤 · 当前 E${engine.committedEpoch}`;
      }
      await sleep(interval);
    }
    els.declAssembly.hidden = true;
    finalizeLoad('sample.stream（逐字节慢喂）', true);
  } finally {
    dripRunning = false;
    els.dripBtn.disabled = false;
    els.fastBtn.disabled = false;
    els.playBtn.disabled = false;
  }
}

async function loadFile(file) {
  const buf = new Uint8Array(await file.arrayBuffer());
  resetStage();
  processFrames(parser.push(buf));
  const canonical = record && engine.hits.length === record.totalHits;
  finalizeLoad(file.name, canonical);
}

// ---------- 客户端对照验收 ----------

function runVerification() {
  if (!record || !engine) return;
  const mismatches = [];
  for (const expected of record.hits) {
    const actual = engine.hits[expected.seq - 1];
    if (!actual || actual.drum !== expected.drum || actual.tsMs !== expected.tsMs ||
        actual.note !== expected.note || actual.channel !== expected.channel || actual.epoch !== expected.mappingEpoch) {
      mismatches.push(expected.seq);
    }
  }
  const t = record.trap;
  const oldH = engine.hits[t.oldSeq - 1];
  const newH = engine.hits[t.newSeq - 1];
  const commits = engine.declarationLog.filter((d) => d.kind === 'declaration-committed').length;
  const checks = [
    {
      pass: mismatches.length === 0 && engine.hits.length === record.totalHits,
      text: `90 锤归属与鼓手记录丝毫不差（${record.totalHits - mismatches.length}/90 一致${mismatches.length ? `，差异 seq ${mismatches.slice(0, 8).join(',')}` : ''}）`,
    },
    {
      pass: oldH && newH && oldH.drum === t.oldDrum && newH.drum === t.newDrum &&
        oldH.tsMs === newH.tsMs && oldH.note === newH.note && oldH.channel === newH.channel,
      text: `同标同时刻双锤未被合并：#${t.oldSeq} 归鼓${oldH?.drum}(E${oldH?.epoch}，旧映射)，#${t.newSeq} 归鼓${newH?.drum}(E${newH?.epoch}，新映射)`,
    },
    {
      pass: engine.rejected.some((r) => r.reason === 'stale-epoch') && engine.committedEpoch === 9,
      text: `迟到旧声明 E2 重放被拒（拒绝 ${engine.rejected.length} 条），最终配对 ${formatMapping(engine.mappingSnapshot)}`,
    },
    {
      pass: commits === 9 && engine.switchLog.filter((s) => s.phase === 'close').length === 8,
      text: `8 次换鼓切换均在记号闭合后提交（声明提交 ${commits} 次 = 初始 + 8 切换）`,
    },
  ];
  els.verify.innerHTML = '';
  for (const c of checks) {
    const div = document.createElement('div');
    div.className = 'verify-item ' + (c.pass ? 'pass' : 'fail');
    div.innerHTML = `<span class="verify-mark">${c.pass ? '✓' : '✕'}</span><span>${c.text}</span>`;
    els.verify.appendChild(div);
  }
}

// ---------- 音频 ----------

function ensureAudio() {
  if (!audioCtx) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (Ctx) audioCtx = new Ctx();
  }
  if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume();
  return audioCtx;
}

function playVoice(hit) {
  const ctx = ensureAudio();
  if (!ctx) return;
  const samples = synthesizeHit(hit.drum, hit.velocity, ctx.sampleRate, hit.seq * 1000 + 7);
  const buffer = ctx.createBuffer(1, samples.length, ctx.sampleRate);
  buffer.getChannelData(0).set(samples);
  const src = ctx.createBufferSource();
  src.buffer = buffer;
  const gain = ctx.createGain();
  gain.gain.value = 0.9;
  src.connect(gain);
  gain.connect(ctx.destination);
  src.start();
}

function inspectHit(hit) {
  if (!hit) return;
  presentHit(hit);
  playVoice(hit);
}

// ---------- 实时演出调度 ----------

function currentBeatMs() {
  return engine?.streamInfo?.beatMs ?? record?.beatMs ?? 500;
}

function onDispatch(hit, info) {
  presentHit(hit);
  playVoice(hit);
  updateLagBadge(info.lagMs);
}

async function togglePlay() {
  if (dripRunning) return;
  if (!engine || engine.hits.length === 0) await loadSampleFast();
  if (scheduler && scheduler.playing) {
    pausedAtMs = scheduler.timelineNowMs;
    scheduler.stop();
    els.playLabel.textContent = '继续演出';
    return;
  }
  ensureAudio();
  const durationMs = record?.durationMs ?? Math.max(...engine.hits.map((h) => h.tsMs)) + 1000;
  if (pausedAtMs >= durationMs - 50) pausedAtMs = 0;
  lagMax = 0;
  if (pausedAtMs === 0) resetHeadsForPlayback();
  scheduler = new TimelineScheduler(engine.hits, { onDispatch, onEnd: () => {
    pausedAtMs = 0;
    els.playLabel.textContent = '重新演出';
    els.playhead.hidden = true;
  } });
  scheduler.play({ speed: Number(els.speed.value) || 1, fromMs: pausedAtMs });
  els.playhead.hidden = false;
  els.playLabel.textContent = '暂停';
}

function stopPlayback() {
  if (scheduler) scheduler.stop();
  scheduler = null;
  pausedAtMs = 0;
  els.playLabel.textContent = '实时演出';
  els.playhead.hidden = true;
  els.playhead.style.left = '0px';
  settleHeadsToRecord();
}

// 播放头 rAF 跟随 + 自动滚动
function rafLoop() {
  if (scheduler && scheduler.playing) {
    const x = X0 + (scheduler.timelineNowMs / currentBeatMs()) * PPB;
    els.playhead.style.left = `${x}px`;
    const sc = els.scoreScroll;
    if (x > sc.scrollLeft + sc.clientWidth * 0.72) sc.scrollLeft = Math.max(0, x - sc.clientWidth * 0.32);
  }
  requestAnimationFrame(rafLoop);
}

// ---------- 事件绑定 ----------

els.playBtn.addEventListener('click', togglePlay);
els.stopBtn.addEventListener('click', stopPlayback);
els.fastBtn.addEventListener('click', () => loadSampleFast());
els.dripBtn.addEventListener('click', () => dripSample());
els.fileInput.addEventListener('change', (e) => {
  const f = e.target.files?.[0];
  if (f) loadFile(f);
  e.target.value = '';
});
els.tbody.addEventListener('click', (e) => {
  const tr = e.target.closest('tr[data-seq]');
  if (tr && engine) inspectHit(engine.hits[Number(tr.dataset.seq) - 1]);
});
els.scoreSvg.addEventListener('click', (e) => {
  const c = e.target.closest('.score-dot');
  if (c && engine) inspectHit(engine.hits[Number(c.getAttribute('data-seq')) - 1]);
});

requestAnimationFrame(rafLoop);
loadSampleFast().catch((err) => setStatus('样例加载失败：' + err.message, 'badge-bad'));
