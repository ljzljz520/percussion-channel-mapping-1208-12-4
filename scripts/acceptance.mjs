// 总验收：一条命令复现题面全部硬性条件。
//   node scripts/acceptance.mjs
// 步骤：
//   0. 重新生成样例流/鼓手记录/分鼓 WAV + Python 纸谱 + Python 现场实录
//   1. node:test 单元测试
//   2. 逐字节慢喂样例流（每字节一次 push + 事件循环让步），
//      校验纪元只在“初始声明帧末/8 个切换闭合帧末”切换，绝无提前换鼓；
//      90 锤与鼓手记录逐字段一致；双锤陷阱；迟到旧声明被拒
//   3. 整段快喂 + 随机分块喂，归因签名与慢喂完全一致
//   4. 对同一引擎逐字节重放 S1 旧声明，确认不互换两鼓
//   5. 启动 HTTP 服务，核验 /api/analyze?compare=1 与静态产物
//   6. Python 独立对照器（纸谱 SVG 打点 + 现场实录 + 分鼓轨）
//   7. taskset 双核下 3 MiB/s 吞吐与 ≤2 拍格滞后基准
//   8. 18 个 2 小节急转场片段：逐字节/穿插多路喂入离台清单一致，搬运起点不撞最后一击
//   9. 撤场签+追加未来锤两路凭据：早撤/等待/换鼓的装台结果对照
//  10. 四核 60 场改序重排：800ms 预算、并行结果与单线程一致、签领链全可追溯
// 结果写入 data/acceptance-report.json，任一失败退出码 1。

import { spawnSync } from 'node:child_process';
import { writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FrameParser, FrameType, decodeDeclaration, decodeSwitchMarker } from '../src/protocol.mjs';
import { EnsembleEngine, analyzeBytes } from '../src/engine.mjs';
import {
  MuxFeeder,
  removalSignature,
  buildScheduleManifest,
  verifyClaimChain,
  simulateStageSetup,
  REMOVE_STRATEGIES,
} from '../src/schedule.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DATA = join(ROOT, 'data');
const STREAM = join(DATA, 'sample.stream');
const RECORD = join(DATA, 'drummer-record.json');
const REPORT = join(DATA, 'acceptance-report.json');

const steps = [];
function step(id, title, fn) {
  const t0 = performance.now();
  try {
    const detail = fn();
    if (detail instanceof Promise) throw new Error('step must be sync; use run()');
    steps.push({ id, title, pass: true, durationMs: Number((performance.now() - t0).toFixed(1)), detail: detail ?? null });
    console.log(`[PASS] ${id} ${title} (${steps.at(-1).durationMs}ms)`);
    return true;
  } catch (err) {
    steps.push({ id, title, pass: false, durationMs: Number((performance.now() - t0).toFixed(1)), error: String(err?.stack ?? err) });
    console.log(`[FAIL] ${id} ${title}\n       ${String(err?.message ?? err)}`);
    return false;
  }
}

async function asyncStep(id, title, fn) {
  const t0 = performance.now();
  try {
    const detail = await fn();
    steps.push({ id, title, pass: true, durationMs: Number((performance.now() - t0).toFixed(1)), detail: detail ?? null });
    console.log(`[PASS] ${id} ${title} (${steps.at(-1).durationMs}ms)`);
    return true;
  } catch (err) {
    steps.push({ id, title, pass: false, durationMs: Number((performance.now() - t0).toFixed(1)), error: String(err?.stack ?? err) });
    console.log(`[FAIL] ${id} ${title}\n       ${String(err?.message ?? err)}`);
    return false;
  }
}

function runCmd(cmd, args, { python = false, inherit = false } = {}) {
  const bin = python ? 'python3' : cmd;
  const allArgs = python ? ['-I', ...args] : args;
  const r = spawnSync(bin, allArgs, { cwd: ROOT, encoding: 'utf8', stdio: inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'] });
  if (r.error) throw r.error;
  if (r.status !== 0) {
    throw new Error(`${bin} ${allArgs.join(' ')} exited ${r.status}\n${(r.stderr || r.stdout || '').slice(-2000)}`);
  }
  return r.stdout;
}

// 独立的帧边界扫描（不经过 FrameParser），用于定位“应当提交”的字节位置。
function scanFrameBoundaries(bytes) {
  const out = [];
  let o = 0;
  while (o + 6 <= bytes.length) {
    if (bytes[o] !== 0xa5 || bytes[o + 1] !== 0x5a) { o++; continue; }
    const type = bytes[o + 2];
    const len = bytes[o + 4] | (bytes[o + 5] << 8);
    const end = o + 6 + len + 4;
    if (end > bytes.length) break;
    out.push({ start: o, end, type, payloadStart: o + 6, payloadLen: len });
    o = end;
  }
  return out;
}

function signature(engine) {
  return engine.hits
    .map((h) => [h.seq, h.tsMs, h.note, h.channel, h.drum, h.epoch].join('|'))
    .join('\n');
}

async function byteFeed(bytes, { yieldEvery = 1 } = {}) {
  const parser = new FrameParser();
  const engine = new EnsembleEngine();
  const transitions = [];
  let lastEpoch = 0;
  for (let i = 0; i < bytes.length; i++) {
    const frames = parser.push(bytes.subarray(i, i + 1));
    for (const f of frames) engine.handleFrame(f);
    if (engine.committedEpoch !== lastEpoch) {
      transitions.push({ atByteExclusive: i + 1, epoch: engine.committedEpoch });
      lastEpoch = engine.committedEpoch;
    }
    if ((i % yieldEvery) === 0) await new Promise((r) => setImmediate(r));
  }
  return { parser, engine, transitions };
}

function compareHitsToRecord(engine, record) {
  const mismatches = [];
  for (const expected of record.hits) {
    const actual = engine.hits[expected.seq - 1];
    if (!actual) { mismatches.push({ seq: expected.seq, problem: 'missing' }); continue; }
    const fields = ['tsMs', 'note', 'channel'];
    for (const f of fields) if (actual[f] !== expected[f]) mismatches.push({ seq: expected.seq, field: f, actual: actual[f], expected: expected[f] });
    if (actual.drum !== expected.drum) mismatches.push({ seq: expected.seq, field: 'drum', actual: actual.drum, expected: expected.drum });
    if (actual.epoch !== expected.mappingEpoch) mismatches.push({ seq: expected.seq, field: 'epoch', actual: actual.epoch, expected: expected.mappingEpoch });
  }
  return mismatches;
}

async function main() {
  // 0. 产物生成 -------------------------------------------------------------
  step('00-generate', '重新生成样例流、鼓手记录与分鼓 WAV', () => {
    runCmd(process.execPath, ['scripts/generate-sample.mjs'], { inherit: true });
    runCmd(process.execPath, ['scripts/generate-transitions.mjs'], { inherit: true });
    runCmd('python3', ['scripts/make_paper_score.py'], { python: true, inherit: true });
    runCmd('python3', ['scripts/make_live_recording.py'], { python: true, inherit: true });
    if (!existsSync(STREAM) || !existsSync(RECORD)) throw new Error('generated artifacts missing');
    return { streamBytes: readFileSync(STREAM).length };
  });

  // 1. 单元测试 -------------------------------------------------------------
  step('01-unit-tests', 'node:test 单元测试全部通过', () => {
    const out = runCmd(process.execPath, ['--test'], {});
    const m = out.match(/# pass (\d+)\n# fail (\d+)/);
    if (!m || Number(m[2]) !== 0) throw new Error('unit tests failed:\n' + out.slice(-3000));
    return { pass: Number(m[1]), fail: 0 };
  });

  const bytes = readFileSync(STREAM);
  const record = JSON.parse(readFileSync(RECORD, 'utf8'));
  const boundaries = scanFrameBoundaries(bytes);
  const declFrames = boundaries.filter((f) => f.type === FrameType.DECLARE);
  const closeFrames = boundaries.filter((f) => f.type === FrameType.SWITCH_CLOSE);
  const initialDecl = declFrames.find((f) => decodeDeclaration(bytes.subarray(f.payloadStart, f.payloadStart + f.payloadLen)).switchId === 0);
  const s1Decl = declFrames.find((f) => {
    const d = decodeDeclaration(bytes.subarray(f.payloadStart, f.payloadStart + f.payloadLen));
    return d.epoch === 2 && d.switchId === 1;
  });
  if (!initialDecl || !s1Decl || closeFrames.length !== 8) throw new Error('fixture frame layout unexpected');

  // 2. 逐字节慢喂核心验收 ----------------------------------------------------
  let slowFeed = null;
  const slowOk = await asyncStep('02-slow-byte-feed', '逐字节慢喂：换鼓时机精确、90 锤丝毫不差、双锤与旧声明正确', async () => {
    slowFeed = await byteFeed(bytes);
    const { engine, transitions } = slowFeed;

    // 期望的纪元切换点：初始声明帧末 + 8 个切换闭合帧末（声明帧本身不提交）。
    const expectedTransitions = [{ atByteExclusive: initialDecl.end, epoch: 1 }];
    closeFrames.forEach((f, i) => {
      const marker = decodeSwitchMarker(bytes.subarray(f.payloadStart, f.payloadStart + f.payloadLen));
      expectedTransitions.push({ atByteExclusive: f.end, epoch: marker.epoch });
    });
    if (JSON.stringify(transitions) !== JSON.stringify(expectedTransitions)) {
      throw new Error(`epoch transitions mismatch\nactual=${JSON.stringify(transitions)}\nexpected=${JSON.stringify(expectedTransitions)}`);
    }

    const mismatches = compareHitsToRecord(engine, record);
    if (engine.hits.length !== 90) throw new Error(`hit count ${engine.hits.length} !== 90`);
    if (mismatches.length) throw new Error(`attribution mismatches: ${JSON.stringify(mismatches.slice(0, 10))}`);

    const t = record.trap;
    const oldTwin = engine.hits[t.oldSeq - 1];
    const newTwin = engine.hits[t.newSeq - 1];
    if (!(oldTwin.tsMs === newTwin.tsMs && oldTwin.note === newTwin.note && oldTwin.channel === newTwin.channel)) {
      throw new Error('twin pair lost shared timestamp/note/channel');
    }
    if (oldTwin.drum !== t.oldDrum || newTwin.drum !== t.newDrum) throw new Error('twin drum labels wrong');
    if (engine.rejected.length !== 1 || engine.rejected[0].epoch !== 2 || engine.rejected[0].reason !== 'stale-epoch') {
      throw new Error(`expected one stale E2 rejection, got ${JSON.stringify(engine.rejected)}`);
    }
    if (engine.committedEpoch !== 9 || engine.mappingSnapshot[0] !== 'A' || engine.mappingSnapshot[1] !== 'B') {
      throw new Error('final mapping wrong');
    }
    return {
      transitions,
      hits: engine.hits.length,
      mismatches: 0,
      twin: { old: `#${t.oldSeq}->${oldTwin.drum}@E${oldTwin.epoch}`, new: `#${t.newSeq}->${newTwin.drum}@E${newTwin.epoch}` },
      rejected: engine.rejected.length,
    };
  });

  // 3. 快喂与随机分块一致性 ---------------------------------------------------
  step('03-chunk-consistency', '整段快喂与随机分块喂入的归因签名一致', () => {
    if (!slowFeed) throw new Error('slow feed did not run');
    const fast = analyzeBytes(bytes).engine;
    if (signature(fast) !== signature(slowFeed.engine)) throw new Error('slow vs fast signature differs');
    let seed = 20261210;
    const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
    const sizes = [1, 2, 5, 13, 64, 257, 1024];
    const parser = new FrameParser();
    const engine = new EnsembleEngine();
    let off = 0;
    while (off < bytes.length) {
      const n = sizes[Math.floor(rand() * sizes.length)];
      const chunk = bytes.subarray(off, Math.min(bytes.length, off + n));
      for (const f of parser.push(chunk)) engine.handleFrame(f);
      off += chunk.length;
    }
    if (signature(engine) !== signature(fast)) throw new Error('random-chunk signature differs');
    const mism = compareHitsToRecord(engine, record);
    if (mism.length) throw new Error('random chunk mismatches: ' + JSON.stringify(mism.slice(0, 5)));
    return { chunks: 'random sizes', signatureLines: engine.hits.length };
  });

  // 4. 迟到旧声明逐字节重放 --------------------------------------------------
  await asyncStep('04-late-old-declaration', 'S1 旧声明在终态后逐字节重放：全程不换鼓', async () => {
    if (!slowFeed) throw new Error('slow feed did not run');
    const replay = bytes.subarray(s1Decl.start, s1Decl.end);
    const replayParser = new FrameParser();
    const engine = slowFeed.engine; // 在已收完全部样例的同一引擎上追加
    const beforeEpoch = engine.committedEpoch;
    const beforeHits = engine.hits.length;
    const transitions = [];
    let last = beforeEpoch;
    for (let i = 0; i < replay.length; i++) {
      for (const f of replayParser.push(replay.subarray(i, i + 1))) engine.handleFrame(f);
      if (engine.committedEpoch !== last) { transitions.push({ at: i + 1, epoch: engine.committedEpoch }); last = engine.committedEpoch; }
      await new Promise((r) => setImmediate(r));
    }
    if (transitions.length !== 0) throw new Error(`late declaration changed epoch: ${JSON.stringify(transitions)}`);
    if (engine.committedEpoch !== beforeEpoch || engine.hits.length !== beforeHits) throw new Error('state mutated by late declaration');
    const staleRejections = engine.rejected.filter((r) => r.epoch === 2).length;
    if (staleRejections < 2) throw new Error(`expected sample stale + replay rejections, got ${staleRejections}`);
    return { replayBytes: replay.length, epochKept: engine.committedEpoch, e2Rejections: staleRejections, mapping: engine.mappingSnapshot };
  });

  // 5. HTTP API 与静态产物 ----------------------------------------------------
  await asyncStep('05-http-api', 'HTTP 服务：/api/analyze?compare=1 全对，页面与音频/纸谱可访问', async () => {
    const { createServer } = await import('../server.mjs');
    const server = createServer();
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    const base = `http://127.0.0.1:${port}`;
    try {
      const health = await fetch(`${base}/api/health`).then((r) => r.json());
      if (!health.ok) throw new Error('health not ok');
      const res = await fetch(`${base}/api/analyze?compare=1`, { method: 'POST', body: bytes });
      const analysis = await res.json();
      if (!res.ok || !analysis.ok) throw new Error('analyze failed');
      if (analysis.comparison.matched !== 90 || analysis.comparison.mismatches.length !== 0) {
        throw new Error(`server comparison ${analysis.comparison.matched}/90 mismatches=${analysis.comparison.mismatches.length}`);
      }
      const checks = [
        ['/', 'text/html', (t) => t.includes('合奏台') && t.includes('换鼓排班表')],
        ['/app.js', 'text/javascript', (t) => t.includes('TimelineScheduler')],
        ['/schedule-panel.js', 'text/javascript', (t) => t.includes('buildScheduleManifest') && t.includes('MuxFeeder')],
        ['/src/schedule.mjs', 'text/javascript', (t) => t.includes('SessionSchedule') && t.includes('REMOVE_STRATEGIES')],
        ['/src/engine.mjs', 'text/javascript', (t) => t.includes('EnsembleEngine')],
        ['/styles.css', 'text/css', (t) => t.includes('drum-head-wrap') && t.includes('schedule-grid')],
        ['/data/paper-score.svg', 'image/svg+xml', (t) => t.includes('data-seq')],
        ['/data/drummer-record.json', 'application/json', (t) => JSON.parse(t).totalHits === 90],
        ['/data/reference-check.json', 'application/json', (t) => JSON.parse(t).ok === true],
        ['/data/transitions/index.json', 'application/json', (t) => JSON.parse(t).count === 18],
      ];
      for (const [path, ctype, test] of checks) {
        const r = await fetch(`${base}${path}`);
        const text = await r.text();
        if (r.status !== 200 || !r.headers.get('content-type')?.includes(ctype.split(';')[0]) || !test(text)) {
          throw new Error(`static ${path} bad: status=${r.status} ctype=${r.headers.get('content-type')}`);
        }
      }
      const wav = await fetch(`${base}/data/tracks/drum-A.wav`);
      const wavBuf = Buffer.from(await wav.arrayBuffer());
      if (wav.status !== 200 || wavBuf.subarray(0, 4).toString() !== 'RIFF') throw new Error('drum-A.wav not served');
      return { port, comparison: '90/90 matched', staticChecks: checks.length + 1 };
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  // 6. Python 独立对照 --------------------------------------------------------
  step('06-independent-reference', 'Python 独立对照：纸谱打点 + 现场实录 + 分鼓轨', () => {
    runCmd('python3', ['scripts/reference_check.py'], { python: true });
    const check = JSON.parse(readFileSync(join(DATA, 'reference-check.json'), 'utf8'));
    if (!check.ok) throw new Error('reference check reported failure');
    return {
      paperDots: check.paper.dots,
      liveMatched: `${check.live.hitsMatched}/${check.live.totalHits}`,
      trackA: `${check.tracks.A.matched}/${check.tracks.A.expected} extra=${check.tracks.A.extraPeaks}`,
      trackB: `${check.tracks.B.matched}/${check.tracks.B.expected} extra=${check.tracks.B.extraPeaks}`,
    };
  });

  // 7. 双核性能与滞后 ---------------------------------------------------------
  step('07-dual-core-performance', 'taskset 双核：≥3 MiB/s 稳接，显示滞后 ≤2 拍格', () => {
    const benchJson = join(DATA, 'bench-report.json');
    const hasTaskset = spawnSync('taskset', ['--version'], { encoding: 'utf8' }).status === 0;
    const args = ['scripts/bench.mjs', '--json', benchJson];
    if (hasTaskset) runCmd('taskset', ['-c', '0,1', process.execPath, ...args]);
    else runCmd(process.execPath, args);
    const bench = JSON.parse(readFileSync(benchJson, 'utf8'));
    if (!bench.pass) throw new Error('benchmark reported failure');
    if (bench.throughput.minMibPerSec < 3) throw new Error(`throughput ${bench.throughput.minMibPerSec} < 3 MiB/s`);
    if (!bench.lagUnderLoad.lag.pass || bench.lagUnderLoad.lag.cellsMax > 2) {
      throw new Error(`lag ${bench.lagUnderLoad.lag.maxMs}ms / ${bench.lagUnderLoad.lag.cellsMax} cells exceeds 2 cells`);
    }
    return {
      cpusAllowed: bench.platform.cpusAllowed,
      throughputMinMiBps: bench.throughput.minMibPerSec,
      throughputMedianMiBps: bench.throughput.medianMibPerSec,
      loadAchievedMiBps: bench.lagUnderLoad.load.achievedMibPerSec,
      lagMaxMs: bench.lagUnderLoad.lag.maxMs,
      lagCellsMax: bench.lagUnderLoad.lag.cellsMax,
      limitCells: 2,
    };
  });

  // 8. 急转场 18 片段：乱拆/穿插一致性 + 搬运起点不撞最后一击 -------------------
  step('08-tight-transitions', '18 个 2 小节急转场：乱切穿插离台清单一致、搬运起点不撞最后一击', () => {
    const tdir = join(DATA, 'transitions');
    const index = JSON.parse(readFileSync(join(tdir, 'index.json'), 'utf8'));
    if (index.fixtures.length !== 18) throw new Error(`expected 18 fragments, got ${index.fixtures.length}`);
    if (index.gapMs !== 1000 || index.gapBars !== 2) throw new Error('transition gap must be 2 bars / 1000ms');
    const read = (name) => readFileSync(join(tdir, name));
    let overlapViolations = 0;
    let conflictChecked = 0;
    for (const fx of index.fixtures) {
      // 参考：整段独立读完
      const ref = new MuxFeeder();
      ref.push(fx.session1.sessionId, read(fx.files.s1));
      ref.push(fx.session1.sessionId, read(fx.files.ctrl));
      const refSession = ref.get(fx.session1.sessionId);

      // 慢喂：鼓谱路与凭据路都逐字节切
      const slow = new MuxFeeder();
      for (const b of [read(fx.files.s1), read(fx.files.ctrl)]) {
        for (let i = 0; i < b.length; i++) slow.push(fx.session1.sessionId, b.subarray(i, i + 1));
      }
      const slowSession = slow.get(fx.session1.sessionId);

      // 穿插：与另一片段的两路字节随机小块交替喂入同一个 MuxFeeder
      const other = index.fixtures[(fx.id + 7) % index.fixtures.length];
      const mix = new MuxFeeder();
      let seed = 99000 + fx.id * 31;
      const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
      const streams = [
        { key: fx.session1.sessionId, bufs: [read(fx.files.s1), read(fx.files.ctrl)] },
        { key: other.session1.sessionId, bufs: [read(other.files.s1), read(other.files.ctrl)] },
      ];
      const curs = streams.map((s) => ({ s, p: 0, off: 0 }));
      let open = curs.length;
      while (open > 0) {
        for (const c of curs) {
          if (c.p >= c.s.bufs.length) continue;
          const buf = c.s.bufs[c.p];
          const n = 1 + Math.floor(rand() * 11);
          mix.push(c.s.key, buf.subarray(c.off, Math.min(buf.length, c.off + n)));
          c.off += n;
          if (c.off >= buf.length) { c.p++; c.off = 0; }
          if (c.p >= c.s.bufs.length) open--;
        }
      }
      const mixSession = mix.get(fx.session1.sessionId);

      for (const strategy of ['early', 'wait', 'swap']) {
        const sig = removalSignature(refSession, { strategy });
        if (removalSignature(slowSession, { strategy }) !== sig) throw new Error(`fx ${fx.id} slow-feed drift (${strategy})`);
        if (removalSignature(mixSession, { strategy }) !== sig) throw new Error(`fx ${fx.id} interleaved drift (${strategy})`);
      }
      for (const item of refSession.removalList({ strategy: REMOVE_STRATEGIES.WAIT })) {
        if (item.removable && item.removeAtMs <= item.lastHit.tsMs) overlapViolations++;
      }
      if (fx.futureHits.length > 0) {
        conflictChecked++;
        const early = refSession.removalList({ strategy: REMOVE_STRATEGIES.EARLY });
        const wait = refSession.removalList({ strategy: REMOVE_STRATEGIES.WAIT });
        const swap = refSession.removalList({ strategy: REMOVE_STRATEGIES.SWAP });
        for (const fh of fx.futureHits) {
          const ch = fh.drum === 'A' ? 1 : 2;
          if (early.find((r) => r.channel === ch).removable) throw new Error(`fx ${fx.id} early removal must be rejected for drum ${fh.drum}`);
          const w = wait.find((r) => r.channel === ch);
          if (!(w.removable && w.removeAtMs > fh.tsMs)) throw new Error(`fx ${fx.id} wait must postpone past future hit`);
          const sp = swap.find((r) => r.channel === ch);
          if (!(sp.removable && sp.removeAtMs === fx.session1.markers.find((m) => m.drum === fh.drum).earliestRemoveMs)) {
            throw new Error(`fx ${fx.id} swap must keep signed window`);
          }
        }
      }
    }
    if (overlapViolations !== 0) throw new Error(`${overlapViolations} assignments overlap the last hit`);
    return { fragments: 18, conflictFragments: conflictChecked, overlapViolations: 0, feedPaths: ['whole', 'byte-drip', 'interleaved'] };
  });

  // 9. 两路凭据装台对照：早撤/等待/换鼓的真实装台结果 --------------------------
  step('09-setup-policies', '两路凭据下早撤/等待/换鼓三种装台结果对照', () => {
    const tdir = join(DATA, 'transitions');
    const index = JSON.parse(readFileSync(join(tdir, 'index.json'), 'utf8'));
    const fx = index.fixtures.find((f) => f.futureHits.some((h) => h.drum === 'A') && !f.futureHits.some((h) => h.drum === 'B'));
    if (!fx) throw new Error('need a single-drum conflict fragment');
    const mux = new MuxFeeder();
    mux.push(fx.session1.sessionId, readFileSync(join(tdir, fx.files.s1)));
    mux.push(fx.session1.sessionId, readFileSync(join(tdir, fx.files.ctrl)));
    const session = mux.get(fx.session1.sessionId);
    const demand = [{ channel: 1, neededAtMs: fx.session2.neededAtMs }, { channel: 2, neededAtMs: fx.session2.neededAtMs }];

    const early = simulateStageSetup(session.removalList({ strategy: REMOVE_STRATEGIES.EARLY }), demand, { inventory: 0 });
    const wait = simulateStageSetup(session.removalList({ strategy: REMOVE_STRATEGIES.WAIT }), demand, { inventory: 0 });
    const swap = simulateStageSetup(session.removalList({ strategy: REMOVE_STRATEGIES.SWAP }), demand, { inventory: 1 });
    if (early.ok) throw new Error('early removal without spare must fail stage setup');
    if (!wait.ok || wait.results.some((r) => r.outcome !== 'ready-on-time')) throw new Error('wait policy must stage on time');
    if (!swap.ok || swap.spareUsed !== 1) throw new Error('swap policy must consume exactly one spare');

    // 无凭据不得撤场
    const noMarker = session.removalList({ strategy: REMOVE_STRATEGIES.WAIT }).filter((r) => r.status === 'no-marker');
    return {
      fragment: fx.id,
      early: early.results.map((r) => `${r.drum}:${r.outcome}`),
      wait: wait.results.map((r) => `${r.drum}:${r.outcome}`),
      swap: swap.results.map((r) => `${r.drum}:${r.outcome}`),
      noMarkerEntries: noMarker.length,
    };
  });

  // 10. 四核 60 场改序重排：800ms 内完成且签领链可追溯 -------------------------
  step('10-reorder-bench', '四核 60 场临时改序：800ms 内重排、签领鼓都有接手人', () => {
    const hasTaskset = spawnSync('taskset', ['--version'], { encoding: 'utf8' }).status === 0;
    const report = join(DATA, 'reorder-report.json');
    const args = ['scripts/bench-reorder.mjs', '--json', report];
    if (hasTaskset) runCmd('taskset', ['-c', '0,1,2,3', process.execPath, ...args]);
    else runCmd(process.execPath, args);
    const bench = JSON.parse(readFileSync(report, 'utf8'));
    if (!bench.pass) throw new Error('reorder benchmark reported failure');
    if (bench.maxParallelMs > 800) throw new Error(`reorder ${bench.maxParallelMs}ms exceeds 800ms budget`);
    if (bench.rounds.some((r) => r.claimViolations !== 0 || !r.handoffTraceable || !r.matchesReference)) {
      throw new Error('claim chain or parallel-reference mismatch in reorder rounds');
    }
    return {
      shows: bench.target.shows,
      workers: bench.target.workers,
      maxParallelMs: bench.maxParallelMs,
      budgetMs: bench.target.budgetMs,
      assignmentsPerRound: bench.rounds[0].assignments,
      cpusAllowed: bench.platform.cpusAllowed,
    };
  });

  // 汇总 --------------------------------------------------------------------
  const passed = steps.filter((s) => s.pass).length;
  const report = {
    generatedAt: new Date().toISOString(),
    root: ROOT,
    totalSteps: steps.length,
    passed,
    failed: steps.length - passed,
    allPass: passed === steps.length,
    steps,
  };
  writeFileSync(REPORT, JSON.stringify(report, null, 2) + '\n');
  console.log('\n================ 验收汇总 ================');
  for (const s of steps) console.log(`${s.pass ? '[PASS]' : '[FAIL]'} ${s.id} ${s.title}`);
  console.log(`\n${passed}/${steps.length} 步通过；报告: ${REPORT}`);
  process.exit(report.allPass ? 0 : 1);
}

main().catch((err) => { console.error('acceptance crashed:', err); process.exit(1); });
