// 换鼓排班引擎。
//
// 离台凭据只有两路，缺一不可：
//   1) 鼓谱流（HIT / FUTURE_HIT）里该鼓的最后一次击打；
//   2) 撤场签核路（REMOVE_MARKER）上的撤场标记。
// 引擎不看墙钟、不靠帧到达顺序做结论：同一面鼓无论字节从哪里切开、
// 是否与别的场次穿插喂入，汇总出的离台清单只由“完整帧序列”决定。
//
// 不变量：搬运起始点（removeAtMs）严格晚于该鼓最后一击（lastHit.tsMs），
// 急转场也不允许与最后一击重叠。

import {
  FrameType,
  FrameParser,
  decodeHit,
  decodeFutureHit,
  decodeRemoveMarker,
  decodeStreamInfo,
  DRUM_NAME,
} from './protocol.mjs';

export const REMOVE_STRATEGIES = Object.freeze({ EARLY: 'early', WAIT: 'wait', SWAP: 'swap' });
const REMOVE_GAP_MS = 1; // 搬运起始点必须比最后一击晚至少 1ms
const TASK_DURATION_MS = 400; // 单次搬运占用搬运员的时长

// 默认搬运员名册（可被 buildScheduleManifest 的 carriers 覆盖）。
export const DEFAULT_CARRIERS = Object.freeze([
  '搬运一班·阿海', '搬运一班·阿岩', '搬运二班·阿岚', '搬运二班·阿岭',
]);

function drumLetter(drumId) {
  return DRUM_NAME[drumId] ?? `?${drumId}`;
}

// 确定性伪随机（与 acceptance.mjs 同款 LCG），保证穿插顺序可复现。
export function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

// ---- 单场次排班状态 -------------------------------------------------------

export class SessionSchedule {
  constructor(sessionId, { title = null } = {}) {
    this.sessionId = sessionId;
    this.title = title;
    this.streamInfo = null;
    this.hits = [];              // 鼓谱路已落地的击打（HIT）
    this.futureHits = [];        // 追加路上的未来一锤（FUTURE_HIT，独立于 hits）
    this.markers = [];           // 撤场签路全部签核（审计留痕，含被新签覆盖的）
    this._lastHitByDrum = new Map();
    this._activeMarkerByDrum = new Map();
    this.ended = false;
  }

  handleFrame(frame) {
    // 合成帧（基准/测试夹具）：直接携带解码后的对象，跳过 payload 解码。
    if (frame._synthetic) return this._ingest(frame.type, frame._synthetic);
    switch (frame.type) {
      case FrameType.STREAM_INFO: {
        return this._ingest(FrameType.STREAM_INFO, decodeStreamInfo(frame.payload));
      }
      case FrameType.HIT: {
        return this._ingest(FrameType.HIT, decodeHit(frame.payload));
      }
      case FrameType.FUTURE_HIT: {
        return this._ingest(FrameType.FUTURE_HIT, decodeFutureHit(frame.payload));
      }
      case FrameType.REMOVE_MARKER: {
        return this._ingest(FrameType.REMOVE_MARKER, decodeRemoveMarker(frame.payload));
      }
      case FrameType.STREAM_END:
        this.ended = true;
        return { kind: 'stream-end', sessionId: this.sessionId };
      default:
        return null;
    }
  }

  _ingest(type, obj) {
    switch (type) {
      case FrameType.STREAM_INFO:
        this.streamInfo = obj;
        if (this.title === null) this.title = obj.title;
        return { kind: 'stream-info', sessionId: this.sessionId, ...obj };
      case FrameType.HIT: {
        this.hits.push(obj);
        const prev = this._lastHitByDrum.get(obj.channel);
        if (!prev || obj.tsMs >= prev.tsMs) this._lastHitByDrum.set(obj.channel, obj);
        return { kind: 'hit', sessionId: this.sessionId, ...obj };
      }
      case FrameType.FUTURE_HIT: {
        // 撤场签不立即作废：它仍然是有效凭据，只是准许的窗口可能被未来锤打破，
        // 窗口够不够由 planDrum 依据“最后一击 + 签 + 未来锤”三路事实裁决。
        this.futureHits.push(obj);
        return { kind: 'future-hit', sessionId: this.sessionId, ...obj };
      }
      case FrameType.REMOVE_MARKER: {
        this.markers.push(obj);
        const prev = this._activeMarkerByDrum.get(obj.drum);
        // 同鼓新签覆盖旧签（保留旧签在 markers 里做审计）。
        if (prev) prev.supersededBy = { kind: 'remove-marker', seq: obj.seq };
        this._activeMarkerByDrum.set(obj.drum, obj);
        return { kind: 'remove-marker', sessionId: this.sessionId, ...obj };
      }
      default:
        return null;
    }
  }

  // 某通道（鼓面代号沿用流里的 channel/drum 口径）的最后一击。
  lastHitOf(channel) {
    return this._lastHitByDrum.get(channel) ?? null;
  }

  activeMarkerOf(drum) {
    return this._activeMarkerByDrum.get(drum) ?? null;
  }

  // 该通道上所有“晚于参考时刻”的追加未来锤，按 tsMs 排序。
  futureHitsAfter(channel, refMs) {
    return this.futureHits
      .filter((f) => f.channel === channel && f.tsMs > refMs)
      .sort((a, b) => a.tsMs - b.tsMs || a.seq - b.seq);
  }

  // 单鼓离台判定。凭据直接来自最后一击与撤场签，返回完整证据链。
  planDrum(channel, { strategy = REMOVE_STRATEGIES.WAIT } = {}) {
    const lastHit = this.lastHitOf(channel);
    const marker = this.activeMarkerOf(channel);
    const base = {
      sessionId: this.sessionId,
      channel,
      drum: drumLetter(channel),
      lastHit: lastHit ? { seq: lastHit.seq, tsMs: lastHit.tsMs } : null,
      marker: marker ? { seq: marker.seq, issuedAtMs: marker.issuedAtMs, earliestRemoveMs: marker.earliestRemoveMs, carrier: marker.carrier } : null,
      futureHits: this.futureHitsAfter(channel, lastHit?.tsMs ?? -1).map((f) => ({ seq: f.seq, tsMs: f.tsMs })),
    };
    if (!lastHit) return { ...base, status: 'no-hit', removable: false, reason: '流中没有该鼓的击打，无最后一击凭据' };
    if (!marker) return { ...base, status: 'no-marker', removable: false, reason: '撤场签核路没有有效撤场签' };

    // 最早合法搬运点：撤场签窗口 与 最后一击安全间距 两者取严。
    const gatedMs = Math.max(marker.earliestRemoveMs, lastHit.tsMs + REMOVE_GAP_MS);
    const blocking = this.futureHitsAfter(channel, gatedMs - 1);

    if (blocking.length === 0) {
      return {
        ...base,
        status: 'ready',
        removable: true,
        strategy,
        removeAtMs: gatedMs,
        // 硬不变量：起点严格晚于最后一击。
        overlap: gatedMs <= lastHit.tsMs,
        reason: '最后一击与撤场签齐备，且无追加未来锤',
      };
    }

    const nextFuture = blocking[0];
    if (strategy === REMOVE_STRATEGIES.EARLY) {
      // 早撤：按撤场签窗口撤，但未来一锤无人承接——判失败，不允许装台。
      return {
        ...base,
        status: 'rejected-early',
        removable: false,
        strategy,
        attemptedRemoveAtMs: gatedMs,
        blockingFuture: { seq: nextFuture.seq, tsMs: nextFuture.tsMs },
        reason: '早撤与追加未来一锤冲突，该锤将落在空台位上',
      };
    }
    if (strategy === REMOVE_STRATEGIES.SWAP) {
      // 换鼓：备用鼓顶替未来一锤，原鼓仍按原窗口离台。
      return {
        ...base,
        status: 'swapped',
        removable: true,
        strategy,
        removeAtMs: gatedMs,
        overlap: gatedMs <= lastHit.tsMs,
        spareTakesOverAtMs: gatedMs,
        blockingFuture: { seq: nextFuture.seq, tsMs: nextFuture.tsMs },
        reason: '备用鼓承接追加未来锤，原鼓按撤场签窗口离台',
      };
    }
    // wait：等最后一个追加锤打完，再按同一撤场签离台。
    const lastFuture = blocking[blocking.length - 1];
    const waitMs = Math.max(gatedMs, lastFuture.tsMs + REMOVE_GAP_MS);
    return {
      ...base,
      status: 'waiting',
      removable: true,
      strategy,
      removeAtMs: waitMs,
      overlap: waitMs <= lastHit.tsMs,
      waitedForFuture: { seq: lastFuture.seq, tsMs: lastFuture.tsMs },
      reason: '等待追加未来锤打完后再撤，撤场签继续有效',
    };
  }

  // 整场离台清单：对本场出现过的每个鼓面代号逐一判定，输出顺序按代号排序。
  removalList({ strategy = REMOVE_STRATEGIES.WAIT, channels = null } = {}) {
    const chans = channels ?? [...new Set([
      ...this.hits.map((h) => h.channel),
      ...this.futureHits.map((f) => f.channel),
      ...this.markers.map((m) => m.drum),
    ])];
    return [...chans].sort((a, b) => a - b).map((ch) => this.planDrum(ch, { strategy }));
  }
}

// ---- 多路穿插喂入 ---------------------------------------------------------
//
// 每个场次拥有独立 FrameParser：字节在帧中间被切开也只会在本路缓存，
// 绝不会拼到另一场次的帧上。路由键由调用方在喂字节时显式给出。

export class MuxFeeder {
  constructor() {
    this.sessions = new Map(); // sessionKey -> { parser, schedule }
    this.events = [];
  }

  _bucket(key) {
    let b = this.sessions.get(key);
    if (!b) {
      b = { parser: new FrameParser(), schedule: new SessionSchedule(key) };
      this.sessions.set(key, b);
    }
    return b;
  }

  // key: 场次路由键；chunk: 该场次的一段字节（可在任意位置截断）。
  push(key, chunk) {
    const b = this._bucket(key);
    const frames = b.parser.push(chunk);
    for (const frame of frames) {
      // 帧内自带 sessionId 的两路凭据以帧内为准，防止串路误归属。
      if (frame.type === FrameType.REMOVE_MARKER || frame.type === FrameType.FUTURE_HIT) {
        const payload = frame.payload;
        const sid = (payload[0] | (payload[1] << 8) | (payload[2] << 16) | (payload[3] << 24)) >>> 0;
        const target = this._bucket(sid);
        const ev = target.schedule.handleFrame(frame);
        if (ev) this.events.push(ev);
      } else {
        const ev = b.schedule.handleFrame(frame);
        if (ev) this.events.push(ev);
      }
    }
    return frames;
  }

  get(key) { return this.sessions.get(key)?.schedule ?? null; }
}

// 便捷：把一场次的整段字节独立读完。
export function analyzeSessionBytes(sessionKey, bytes) {
  const mux = new MuxFeeder();
  mux.push(sessionKey, bytes);
  return mux.get(sessionKey);
}

// 离台清单的稳定序列化签名：慢喂/快喂/穿插/整段四条路径必须逐字一致。
export function removalSignature(schedule, opts = {}) {
  return JSON.stringify(schedule.removalList(opts));
}

// ---- 整场排班汇总 + 搬运员签领 --------------------------------------------

// 把多个场次的离台计划汇成一张排班表，并给每条可撤场记录签领搬运员。
// carriers: 搬运员名册；分配规则为按 removeAtMs 排序后轮流指派，
// 同一搬运员相邻任务时间重叠则顺延到下一人，保证不撞单。
export function buildScheduleManifest(schedules, {
  strategy = REMOVE_STRATEGIES.WAIT,
  carriers = DEFAULT_CARRIERS,
} = {}) {
  const ordered = [...schedules].sort((a, b) => a.sessionId - b.sessionId);
  const sessions = [];
  const assignments = [];
  const carrierBusyUntil = new Map(carriers.map((c) => [c, -1]));

  for (const schedule of ordered) {
    const list = schedule.removalList({ strategy });
    sessions.push({
      sessionId: schedule.sessionId,
      title: schedule.title,
      ended: schedule.ended,
      removals: list,
    });
    for (const item of list) {
      if (!item.removable) continue;
      const { carrier, startMs } = actualStart(carriers, carrierBusyUntil, item.removeAtMs);
      carrierBusyUntil.set(carrier, startMs + TASK_DURATION_MS);
      assignments.push({
        sessionId: item.sessionId,
        channel: item.channel,
        drum: item.drum,
        removeAtMs: startMs,
        requestedRemoveAtMs: item.removeAtMs,
        lastHitAtMs: item.lastHit.tsMs,
        markerSeq: item.marker.seq,
        carrier,
        strategy: item.strategy,
        status: item.status,
        claimToken: `S${item.sessionId}-D${item.channel}-${item.marker.seq}@${startMs}`,
      });
    }
  }

  // 接手链：每面鼓在相邻场次间的离台 -> 再上台交接，全部可回溯到签领人。
  const handoffChain = buildHandoffChain(assignments);

  return {
    format: 'ensemble-removal-manifest/v1',
    strategy,
    carriers: [...carriers],
    generatedAt: 0, // 由调用方打时间戳；核心结果保持纯确定性
    sessions,
    assignments: assignments.sort((a, b) => a.removeAtMs - b.removeAtMs || a.sessionId - b.sessionId || a.channel - b.channel),
    handoffChain,
  };
}

function pickCarrier(carriers, busyUntil, startMs) {
  // 先找此刻已空闲的人（平局按名册顺序）；全忙则选最早恢复空闲的人，
  // 任务顺延到其空闲点，保证同一搬运员绝不撞单。
  for (const c of carriers) {
    if ((busyUntil.get(c) ?? -1) < startMs) return c;
  }
  return carriers.reduce((a, b) => ((busyUntil.get(a) ?? -1) <= (busyUntil.get(b) ?? -1) ? a : b));
}

// 实际开工时刻：若被选中的搬运员还在忙，顺延到其空闲点。
function actualStart(carriers, busyUntil, requestedMs) {
  const carrier = pickCarrier(carriers, busyUntil, requestedMs);
  return { carrier, startMs: Math.max(requestedMs, busyUntil.get(carrier) + 1) };
}

// 按鼓面代号串起每面鼓的签领交接：上一场谁签走、下一场谁接回。
function buildHandoffChain(assignments) {
  const byDrum = new Map();
  for (const a of assignments) {
    const key = a.channel;
    if (!byDrum.has(key)) byDrum.set(key, []);
    byDrum.get(key).push(a);
  }
  const chain = [];
  for (const [channel, list] of byDrum) {
    list.sort((x, y) => x.sessionId - y.sessionId);
    for (let i = 0; i < list.length; i++) {
      const cur = list[i];
      const next = list[i + 1] ?? null;
      chain.push({
        channel,
        drum: cur.drum,
        fromSession: cur.sessionId,
        signedOutBy: cur.carrier,
        claimToken: cur.claimToken,
        removedAtMs: cur.removeAtMs,
        toSession: next?.sessionId ?? null,
        receivedBy: next?.carrier ?? null,
      });
    }
  }
  return chain.sort((a, b) => a.channel - b.channel || a.fromSession - b.fromSession);
}

// 签领完整性核查：任何 removable 的鼓都必须查得到明确接手人（签领人）。
export function verifyClaimChain(manifest) {
  const violations = [];
  const tokenSeen = new Set();
  for (const a of manifest.assignments) {
    if (!a.carrier || !manifest.carriers.includes(a.carrier)) {
      violations.push({ kind: 'missing-carrier', assignment: a });
    }
    if (tokenSeen.has(a.claimToken)) violations.push({ kind: 'duplicate-claim', token: a.claimToken });
    tokenSeen.add(a.claimToken);
    if (a.removeAtMs <= a.lastHitAtMs) violations.push({ kind: 'overlap-last-hit', assignment: a });
  }
  for (const session of manifest.sessions) {
    for (const item of session.removals) {
      if (item.removable && item.overlap) violations.push({ kind: 'overlap-last-hit', item });
    }
  }
  return { ok: violations.length === 0, violations, checked: manifest.assignments.length };
}

// ---- 合成场次（基准/测试夹具，不经过字节流） -------------------------------

// 生成一个场次的确定性输入：击打、撤场签与可选的追加未来锤。
export function makeShowInputs(sessionId, {
  drumCount = 2,
  hitsPerDrum = 12,
  showLengthMs = 36000,
  conflictDrums = [], // 这些鼓在撤场窗口内追加未来锤
  rng = makeRng(sessionId * 2654435761 + 7),
} = {}) {
  const hits = [];
  let seq = sessionId * 100000 + 1;
  for (let d = 0; d < drumCount; d++) {
    for (let i = 0; i < hitsPerDrum; i++) {
      const tsMs = Math.min(showLengthMs - 1000, Math.floor(rng() * (showLengthMs - 2000)) + 200);
      hits.push({ seq: seq++, tsMs, note: 60, channel: d + 1, velocity: 80 + Math.floor(rng() * 40) });
    }
  }
  hits.sort((a, b) => a.tsMs - b.tsMs || a.seq - b.seq);
  const markers = [];
  const futureHits = [];
  for (let d = 0; d < drumCount; d++) {
    const drumHits = hits.filter((h) => h.channel === d + 1);
    const lastTs = drumHits.at(-1)?.tsMs ?? showLengthMs;
    markers.push({
      sessionId, seq: d + 1, drum: d + 1,
      issuedAtMs: lastTs + 50,
      earliestRemoveMs: lastTs + 200,
      carrier: DEFAULT_CARRIERS[d % DEFAULT_CARRIERS.length],
    });
    if (conflictDrums.includes(d + 1)) {
      futureHits.push({
        sessionId, seq: seq++, tsMs: lastTs + 600, note: 60, channel: d + 1, velocity: 100,
      });
    }
  }
  return { sessionId, title: `show-${sessionId}`, hits, markers, futureHits };
}

// 由纯数据输入构建 SessionSchedule（不经字节流，基准热路径零编解码开销）。
export function scheduleFromInputs(inputs) {
  const s = new SessionSchedule(inputs.sessionId, { title: inputs.title });
  for (const h of inputs.hits) s.handleFrame({ type: FrameType.HIT, payload: new Uint8Array(0), _synthetic: h });
  for (const m of inputs.markers) s.handleFrame({ type: FrameType.REMOVE_MARKER, payload: new Uint8Array(0), _synthetic: m });
  for (const f of inputs.futureHits) s.handleFrame({ type: FrameType.FUTURE_HIT, payload: new Uint8Array(0), _synthetic: f });
  return s;
}

// ---- 装台结果模拟：比较早撤 / 等待 / 换鼓 ---------------------------------

// 给定本场离台计划与下一场的用鼓需求，模拟下一场开场时每面鼓能否到位。
// inventory: 备用鼓数量（按鼓面代号计的备用池）。
export function simulateStageSetup(removalList, nextDemand, { inventory = 0 } = {}) {
  const result = [];
  const sparePool = inventory;
  let spareUsed = 0;
  for (const need of nextDemand) {
    const plan = removalList.find((r) => r.channel === need.channel);
    const entry = {
      channel: need.channel,
      drum: drumLetter(need.channel),
      neededAtMs: need.neededAtMs,
      policy: plan?.status ?? 'absent',
    };
    if (!plan || !plan.removable) {
      // 早撤被拒 / 无凭据：有备用鼓就顶替，否则该鼓在需求时刻缺台。
      if (plan?.status === 'rejected-early' && sparePool - spareUsed > 0) {
        entry.outcome = 'spare-substituted';
        spareUsed++;
      } else if (plan?.status === 'rejected-early') {
        entry.outcome = 'missing';
      } else {
        entry.outcome = 'unresolved';
      }
      result.push(entry);
      continue;
    }
    // 换鼓策略：原鼓按签窗口离台、未来锤由备用鼓承接，与时间窗无关。
    if (plan.status === 'swapped') {
      if (sparePool - spareUsed > 0) {
        entry.outcome = 'spare-substituted';
        entry.removedAtMs = plan.removeAtMs;
        spareUsed++;
      } else {
        entry.outcome = 'missing';
      }
      result.push(entry);
      continue;
    }
    if (plan.removeAtMs <= need.neededAtMs) {
      entry.outcome = 'ready-on-time';
      entry.removedAtMs = plan.removeAtMs;
    } else {
      entry.outcome = 'late';
      entry.removedAtMs = plan.removeAtMs;
    }
    result.push(entry);
  }
  const ready = result.filter((r) => r.outcome === 'ready-on-time').length;
  return {
    results: result,
    ready,
    total: nextDemand.length,
    spareUsed,
    ok: result.every((r) => r.outcome === 'ready-on-time' || r.outcome === 'spare-substituted'),
  };
}
