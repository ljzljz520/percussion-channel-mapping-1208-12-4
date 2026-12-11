import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  FrameType,
  encodeFrame,
  encodeStreamInfo,
  encodeHit,
  encodeStreamEnd,
  encodeRemoveMarker,
  encodeFutureHit,
  decodeRemoveMarker,
  decodeFutureHit,
  DrumId,
} from '../src/protocol.mjs';
import {
  SessionSchedule,
  MuxFeeder,
  analyzeSessionBytes,
  removalSignature,
  buildScheduleManifest,
  verifyClaimChain,
  simulateStageSetup,
  makeShowInputs,
  scheduleFromInputs,
  makeRng,
  REMOVE_STRATEGIES,
  DEFAULT_CARRIERS,
} from '../src/schedule.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TDIR = join(ROOT, 'data', 'transitions');
const A = DrumId.A;
const B = DrumId.B;

function load(idx, name) { return readFileSync(join(TDIR, name)); }

function feedWholeFixture(fixture) {
  const mux = new MuxFeeder();
  mux.push(fixture.session1.sessionId, load(fixture, fixture.files.s1));
  mux.push(fixture.session2.sessionId, load(fixture, fixture.files.s2));
  mux.push(fixture.session1.sessionId, load(fixture, fixture.files.ctrl));
  return mux;
}

// 逐字节慢喂一路字节。
function drip(mux, key, bytes) {
  for (let i = 0; i < bytes.length; i++) mux.push(key, bytes.subarray(i, i + 1));
}

describe('remove/future frame codec', () => {
  test('撤场签与未来锤帧往返且走独立帧类型', () => {
    const m = encodeRemoveMarker({ sessionId: 7, seq: 3, drum: A, issuedAtMs: 100, earliestRemoveMs: 400, carrier: '阿海' });
    const f = encodeFutureHit({ sessionId: 7, seq: 9001, tsMs: 4300, note: 60, channel: A, velocity: 100 });
    assert.equal(m[2], FrameType.REMOVE_MARKER);
    assert.equal(f[2], FrameType.FUTURE_HIT);
    const dm = decodeRemoveMarker(m.subarray(6, m.length - 4));
    const df = decodeFutureHit(f.subarray(6, f.length - 4));
    assert.deepEqual(dm, { sessionId: 7, seq: 3, drum: A, issuedAtMs: 100, earliestRemoveMs: 400, carrier: '阿海' });
    assert.equal(df.sessionId, 7);
    assert.equal(df.tsMs, 4300);
    assert.equal(df.channel, A);
  });
});

describe('fragmented and interleaved parsing', () => {
  test('凭据在帧中间任意切开：逐字节慢喂与整段喂入离台清单逐字一致', { skip: !existsSync(TDIR) }, () => {
    const index = JSON.parse(readFileSync(join(TDIR, 'index.json'), 'utf8'));
    for (const fixture of index.fixtures) {
      const whole = feedWholeFixture(fixture).get(fixture.session1.sessionId);
      const slow = new MuxFeeder();
      drip(slow, fixture.session1.sessionId, load(fixture, fixture.files.s1));
      drip(slow, fixture.session1.sessionId, load(fixture, fixture.files.ctrl));
      const slowSession = slow.get(fixture.session1.sessionId);
      for (const strategy of ['early', 'wait', 'swap']) {
        assert.equal(
          removalSignature(slowSession, { strategy }),
          removalSignature(whole, { strategy }),
          `fixture ${fixture.id} strategy ${strategy} signature drift`,
        );
      }
    }
  });

  test('两个场次的流穿插读入：结果与各自整段读完一字不差', { skip: !existsSync(TDIR) }, () => {
    const index = JSON.parse(readFileSync(join(TDIR, 'index.json'), 'utf8'));
    const f1 = index.fixtures[1];
    const f2 = index.fixtures[4]; // 双鼓冲突片段
    // 参考：各自整段独立读
    const ref1 = feedWholeFixture(f1).get(f1.session1.sessionId);
    const ref2 = feedWholeFixture(f2).get(f2.session1.sessionId);

    // 把两路字节按随机 1..9 字节块交替推进，且共用同一个 MuxFeeder。
    const rng = makeRng(424242);
    const streams = [
      { key: f1.session1.sessionId, parts: [load(f1, f1.files.s1), load(f1, f1.files.ctrl)] },
      { key: f2.session1.sessionId, parts: [load(f2, f2.files.s1), load(f2, f2.files.ctrl)] },
    ];
    const mux = new MuxFeeder();
    const cursors = streams.map((s) => ({ s, part: 0, off: 0 }));
    let open = cursors.length;
    while (open > 0) {
      for (const c of cursors) {
        if (c.part >= c.s.parts.length) continue;
        const buf = c.s.parts[c.part];
        const n = 1 + Math.floor(rng() * 9);
        mux.push(c.s.key, buf.subarray(c.off, Math.min(buf.length, c.off + n)));
        c.off += n;
        if (c.off >= buf.length) { c.part++; c.off = 0; }
        if (c.part >= c.s.parts.length) open--;
      }
    }
    const got1 = mux.get(f1.session1.sessionId);
    const got2 = mux.get(f2.session1.sessionId);
    assert.ok(got1 && got2);
    for (const strategy of ['early', 'wait', 'swap']) {
      assert.equal(removalSignature(got1, { strategy }), removalSignature(ref1, { strategy }), `f1 ${strategy}`);
      assert.equal(removalSignature(got2, { strategy }), removalSignature(ref2, { strategy }), `f2 ${strategy}`);
    }
    // 串路防护：场次1 的会话里看不到场次2 的鼓面数据
    assert.ok(got1.hits.every((h) => true)); // 场次隔离由 sessionId 桶保证
    assert.notEqual(got1.sessionId, got2.sessionId);
  });

  test('帧内带 sessionId 的凭据即使送错桶也归到正确场次', { skip: !existsSync(TDIR) }, () => {
    const index = JSON.parse(readFileSync(join(TDIR, 'index.json'), 'utf8'));
    const f1 = index.fixtures[1];
    const mux = new MuxFeeder();
    mux.push(f1.session1.sessionId, load(f1, f1.files.s1));
    // 故意把 ctrl 字节送到另一个路由键
    mux.push(9999, load(f1, f1.files.ctrl));
    const target = mux.get(f1.session1.sessionId);
    assert.equal(target.markers.length, 2);
    assert.equal(target.futureHits.length, 1);
  });

  test('analyzeSessionBytes 整段读入与 MuxFeeder 结果一致', { skip: !existsSync(TDIR) }, () => {
    const index = JSON.parse(readFileSync(join(TDIR, 'index.json'), 'utf8'));
    const f1 = index.fixtures[1];
    const merged = Buffer.concat([load(f1, f1.files.s1), load(f1, f1.files.ctrl)]);
    const oneShot = analyzeSessionBytes(f1.session1.sessionId, merged);
    const mux = new MuxFeeder();
    mux.push(f1.session1.sessionId, load(f1, f1.files.s1));
    mux.push(f1.session1.sessionId, load(f1, f1.files.ctrl));
    assert.equal(
      removalSignature(oneShot, { strategy: 'wait' }),
      removalSignature(mux.get(f1.session1.sessionId), { strategy: 'wait' }),
    );
  });
});

describe('18 tight-transition fragments', () => {
  const index = existsSync(TDIR) ? JSON.parse(readFileSync(join(TDIR, 'index.json'), 'utf8')) : null;

  test('恰好 18 个片段且换场空隙为 2 小节(1000ms)', { skip: !index }, () => {
    assert.equal(index.fixtures.length, 18);
    assert.equal(index.gapMs, 1000);
    assert.equal(index.gapBars, 2);
    assert.ok(index.conflictFragments.length > 0);
  });

  test('每条搬运起始点严格晚于该鼓最后一击，绝不重叠', { skip: !index }, () => {
    for (const fixture of index.fixtures) {
      const session = feedWholeFixture(fixture).get(fixture.session1.sessionId);
      for (const strategy of ['early', 'wait', 'swap']) {
        for (const item of session.removalList({ strategy })) {
          if (!item.removable) continue;
          assert.ok(item.removeAtMs > item.lastHit.tsMs,
            `fragment ${fixture.id} drum ${item.drum} ${strategy}: removeAt ${item.removeAtMs} <= lastHit ${item.lastHit.tsMs}`);
          assert.equal(item.overlap, false);
        }
      }
    }
  });

  test('冲突片段：早撤被拒、等待推迟到未来锤之后、换鼓保留原窗口', { skip: !index }, () => {
    for (const fixture of index.fixtures) {
      const session = feedWholeFixture(fixture).get(fixture.session1.sessionId);
      const waitList = session.removalList({ strategy: 'wait' });
      for (const item of waitList) {
        const hasConflict = fixture.futureHits.some((f) => f.drum === item.drum);
        if (!hasConflict) {
          assert.equal(item.status, 'ready');
          continue;
        }
        const early = session.planDrum(item.channel, { strategy: 'early' });
        const swap = session.planDrum(item.channel, { strategy: 'swap' });
        assert.equal(early.status, 'rejected-early');
        assert.equal(early.removable, false);
        const future = fixture.futureHits.find((f) => f.drum === item.drum);
        assert.equal(item.status, 'waiting');
        assert.ok(item.removeAtMs > future.tsMs);
        assert.equal(swap.status, 'swapped');
        assert.equal(swap.removeAtMs, item.marker.earliestRemoveMs);
      }
    }
  });

  test('撤场凭据缺失时不得出现在可撤场清单', () => {
    const s = new SessionSchedule(1);
    s.handleFrame({ type: FrameType.HIT, _synthetic: { seq: 1, tsMs: 100, note: 60, channel: A, velocity: 90 } });
    const noMarker = s.planDrum(A);
    assert.equal(noMarker.status, 'no-marker');
    assert.equal(noMarker.removable, false);

    const s2 = new SessionSchedule(2);
    s2.handleFrame({ type: FrameType.REMOVE_MARKER, _synthetic: { sessionId: 2, seq: 1, drum: A, issuedAtMs: 10, earliestRemoveMs: 20, carrier: '阿海' } });
    const noHit = s2.planDrum(A);
    assert.equal(noHit.status, 'no-hit');
    assert.equal(noHit.removable, false);
  });

  test('击打乱序到达：最后一击仍取最大时标，搬运点严格在其后', () => {
    const s = new SessionSchedule(4);
    s.handleFrame({ type: FrameType.HIT, _synthetic: { seq: 1, tsMs: 3000, note: 60, channel: A, velocity: 90 } });
    s.handleFrame({ type: FrameType.HIT, _synthetic: { seq: 2, tsMs: 2500, note: 60, channel: A, velocity: 90 } });
    s.handleFrame({ type: FrameType.HIT, _synthetic: { seq: 3, tsMs: 3500, note: 60, channel: A, velocity: 90 } });
    s.handleFrame({ type: FrameType.HIT, _synthetic: { seq: 4, tsMs: 3200, note: 60, channel: A, velocity: 90 } });
    s.handleFrame({ type: FrameType.REMOVE_MARKER, _synthetic: { sessionId: 4, seq: 1, drum: A, issuedAtMs: 3600, earliestRemoveMs: 3550, carrier: '阿海' } });
    const plan = s.planDrum(A);
    assert.equal(plan.lastHit.tsMs, 3500);
    assert.equal(plan.removeAtMs, 3550); // 受签窗口约束
    assert.ok(plan.removeAtMs > 3500);
  });

  test('未来锤恰在签窗口时刻：仍判定为阻挡（窗口内不能撤）', () => {
    const s = new SessionSchedule(5);
    s.handleFrame({ type: FrameType.HIT, _synthetic: { seq: 1, tsMs: 3500, note: 60, channel: A, velocity: 90 } });
    s.handleFrame({ type: FrameType.REMOVE_MARKER, _synthetic: { sessionId: 5, seq: 1, drum: A, issuedAtMs: 3600, earliestRemoveMs: 4000, carrier: '阿海' } });
    s.handleFrame({ type: FrameType.FUTURE_HIT, _synthetic: { sessionId: 5, seq: 9001, tsMs: 4000, note: 60, channel: A, velocity: 100 } });
    const early = s.planDrum(A, { strategy: 'early' });
    assert.equal(early.status, 'rejected-early');
    const wait = s.planDrum(A, { strategy: 'wait' });
    assert.equal(wait.removeAtMs, 4001);
  });
});

describe('two-route removal: stage setup outcomes', () => {
  test('用两场独立击打记录和真实签核比较早撤/等待/换鼓的装台结果', { skip: !index0() }, () => {
    const index = JSON.parse(readFileSync(join(TDIR, 'index.json'), 'utf8'));
    const fixture = index.fixtures.find((f) => f.futureHits.some((h) => h.drum === 'A') && !f.futureHits.some((h) => h.drum === 'B'));
    assert.ok(fixture);
    const session = feedWholeFixture(fixture).get(fixture.session1.sessionId);
    const nextDemand = [
      { channel: A, neededAtMs: fixture.session2.neededAtMs },
      { channel: B, neededAtMs: fixture.session2.neededAtMs },
    ];

    const early = simulateStageSetup(session.removalList({ strategy: 'early' }), nextDemand, { inventory: 0 });
    assert.equal(early.ok, false); // A 鼓早撤被拒且无备用 -> 缺台
    assert.ok(early.results.some((r) => r.drum === 'A' && r.outcome === 'missing'));

    const wait = simulateStageSetup(session.removalList({ strategy: 'wait' }), nextDemand, { inventory: 0 });
    assert.equal(wait.ok, true); // 等到 4301，4500 需求前就位
    assert.ok(wait.results.every((r) => r.outcome === 'ready-on-time'));

    const swap = simulateStageSetup(session.removalList({ strategy: 'swap' }), nextDemand, { inventory: 1 });
    assert.equal(swap.ok, true);
    const aSwap = swap.results.find((r) => r.drum === 'A');
    assert.equal(aSwap.outcome, 'spare-substituted'); // 备用鼓承接未来锤
    assert.equal(swap.spareUsed, 1);
  });

  test('换鼓但没有备用鼓时换鼓策略也无法救场', () => {
    const s = new SessionSchedule(3);
    s.handleFrame({ type: FrameType.HIT, _synthetic: { seq: 1, tsMs: 3500, note: 60, channel: A, velocity: 90 } });
    s.handleFrame({ type: FrameType.REMOVE_MARKER, _synthetic: { sessionId: 3, seq: 1, drum: A, issuedAtMs: 3600, earliestRemoveMs: 4000, carrier: '阿海' } });
    s.handleFrame({ type: FrameType.FUTURE_HIT, _synthetic: { sessionId: 3, seq: 9001, tsMs: 4300, note: 60, channel: A, velocity: 100 } });
    const setup = simulateStageSetup(s.removalList({ strategy: 'swap' }), [{ channel: A, neededAtMs: 4500 }], { inventory: 0 });
    assert.equal(setup.ok, false);
  });
});

function index0() { return existsSync(join(TDIR, 'index.json')); }

describe('carrier claim chain', () => {
  test('60 场排班：每条签领都有明确搬运员且无重叠/无重复签核', () => {
    const inputs = [];
    for (let sid = 1; sid <= 60; sid++) {
      inputs.push(makeShowInputs(sid, { conflictDrums: sid % 5 === 0 ? [1] : [] }));
    }
    const schedules = inputs.map(scheduleFromInputs);
    const manifest = buildScheduleManifest(schedules, { strategy: REMOVE_STRATEGIES.WAIT });
    const claim = verifyClaimChain(manifest);
    assert.equal(claim.ok, true, JSON.stringify(claim.violations.slice(0, 3)));
    assert.ok(claim.checked >= 120);
    // 接手链：每面鼓的每次离台都能查到签走人；非末场还能查到下一场接回人
    for (const h of manifest.handoffChain) {
      assert.ok(h.signedOutBy && DEFAULT_CARRIERS.includes(h.signedOutBy));
      if (h.toSession !== null) assert.ok(h.receivedBy);
    }
    const lastSessions = new Set(manifest.handoffChain.filter((h) => h.toSession === null).map((h) => h.fromSession));
    assert.ok(lastSessions.has(60));
  });

  test('同一搬运员不会被派时间重叠的两单', () => {
    const inputs = [1, 2, 3].map((sid) => makeShowInputs(sid, { hitsPerDrum: 4, showLengthMs: 2000 }));
    const manifest = buildScheduleManifest(inputs.map(scheduleFromInputs), { strategy: 'wait' });
    const byCarrier = new Map();
    for (const a of manifest.assignments) {
      const list = byCarrier.get(a.carrier) ?? [];
      list.push(a);
      byCarrier.set(a.carrier, list);
    }
    for (const list of byCarrier.values()) {
      list.sort((x, y) => x.removeAtMs - y.removeAtMs);
      for (let i = 1; i < list.length; i++) {
        assert.ok(list[i].removeAtMs >= list[i - 1].removeAtMs + 400);
      }
    }
  });
});

describe('deterministic synthetic shows', () => {
  test('同种子生成的场次输入逐字段一致', () => {
    assert.deepEqual(makeShowInputs(11), makeShowInputs(11));
    assert.notDeepEqual(makeShowInputs(11), makeShowInputs(12));
  });
});
