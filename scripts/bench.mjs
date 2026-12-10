// 双核容量与显示滞后基准。设计为可在 taskset -c 0,1 下运行：
//   node scripts/bench.mjs [--json data/bench-report.json]
// 1) 连续 5 轮把约 3 MiB 合法帧流送入 FrameParser+EnsembleEngine，测稳定吞吐；
// 2) 5 秒内以 ~3 MiB/s 持续灌流量的同时，用与浏览器相同的 TimelineScheduler
//    + createStageView 派发 201 个鼓面敲击，统计调度->画面模型更新的滞后，
//    对照“不超过 2 个拍格”（BPM120：1 拍格=500ms，上限 1000ms）。

import { writeFileSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import { FrameParser, encodeHit } from '../src/protocol.mjs';
import { EnsembleEngine } from '../src/engine.mjs';
import { TimelineScheduler, createStageView, beatCellMs } from '../src/stage-view.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TARGET_BYTES = 3 * 1024 * 1024;
const BPM = 120;
const CELL_MS = beatCellMs(BPM);
const LAG_LIMIT_MS = 2 * CELL_MS;

function buildTrafficBuffer(targetBytes) {
  const parts = [];
  let size = 0;
  let seq = 1;
  while (size < targetBytes) {
    const frame = encodeHit({
      seq: seq++,
      tsMs: (seq % 40000) * 1,
      note: 60,
      channel: seq % 2,
      velocity: 60 + (seq % 67),
    });
    parts.push(frame);
    size += frame.length;
  }
  return { buffer: Buffer.concat(parts), frames: parts.length };
}

function runThroughputRound(buffer) {
  const parser = new FrameParser();
  const engine = new EnsembleEngine();
  const t0 = performance.now();
  const frames = parser.push(buffer);
  for (const f of frames) engine.handleFrame(f);
  const elapsedMs = performance.now() - t0;
  return {
    bytes: buffer.length,
    frames: frames.length,
    hits: engine.hits.length,
    elapsedMs: Number(elapsedMs.toFixed(3)),
    mibPerSec: Number((buffer.length / 1024 / 1024 / (elapsedMs / 1000)).toFixed(2)),
    parserErrors: parser.errors.length,
  };
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

function runLagUnderLoad(durationMs = 5000) {
  const events = [];
  for (let i = 0; i <= durationMs / 25; i++) {
    events.push({ seq: 100000 + i, tsMs: i * 25, note: 60, channel: i % 2, velocity: 90, drum: i % 2 ? 'B' : 'A', epoch: 9 });
  }
  const view = createStageView();
  const lags = [];
  let dispatches = 0;

  const scheduler = new TimelineScheduler(events, {
    onDispatch: (hit, info) => {
      view.applyHit(hit, performance.now()); // 与前端同一画面模型路径
      lags.push(info.lagMs);
      dispatches++;
    },
  });

  // 按题面容量持续灌流：3 MiB/s × 5s = 15 MiB；64KiB 块。
  // 节拍器按墙钟计算“此刻应已喂多少”，每个 tick 把欠账块补齐，
  // 定时器抖动只会触发补发，不会把实际供流速率拖到 3 MiB/s 以下。
  const RATE_BPS = 3 * 1024 * 1024;
  const { buffer: template } = buildTrafficBuffer(TARGET_BYTES);
  const CHUNK = 64 * 1024;
  const chunk = template.subarray(0, CHUNK);
  const parser = new FrameParser();
  const engine = new EnsembleEngine();
  let fedBytes = 0;
  const paceStart = performance.now();
  let feedTimer = null;

  return new Promise((resolve) => {
    const feedStep = () => {
      const elapsedMs = performance.now() - paceStart;
      const targetBytes = (RATE_BPS / 1000) * elapsedMs;
      let guard = 0;
      while (fedBytes + chunk.length <= targetBytes && guard < 10000) {
        const frames = parser.push(chunk);
        for (const f of frames) engine.handleFrame(f);
        fedBytes += chunk.length;
        guard++;
      }
      if (performance.now() - paceStart < durationMs) {
        feedTimer = setTimeout(feedStep, 20);
      }
    };
    feedTimer = setTimeout(feedStep, 0);

    scheduler.play({ speed: 1, onEnd: () => {
      if (feedTimer) clearTimeout(feedTimer);
      const sorted = [...lags].sort((a, b) => a - b);
      const maxLag = lags.reduce((m, x) => Math.max(m, x), 0);
      const achievedMibPerSec = Number((fedBytes / 1024 / 1024 / (durationMs / 1000)).toFixed(2));
      resolve({
        durationMs,
        events: events.length,
        dispatches,
        lag: {
          maxMs: Number(maxLag.toFixed(2)),
          avgMs: Number((lags.reduce((a, b) => a + b, 0) / Math.max(1, lags.length)).toFixed(2)),
          p95Ms: Number(percentile(sorted, 95).toFixed(2)),
          p99Ms: Number(percentile(sorted, 99).toFixed(2)),
          limitMs: LAG_LIMIT_MS,
          cellsMax: Number((maxLag / CELL_MS).toFixed(3)),
          pass: maxLag <= LAG_LIMIT_MS,
        },
        load: {
          targetMibPerSec: 3,
          fedBytes,
          chunks: Math.round(fedBytes / chunk.length),
          achievedMibPerSec,
          pass: achievedMibPerSec >= 2.7,
        },
      });
    } });
  });
}

async function main() {
  const jsonArg = process.argv.indexOf('--json');
  const jsonPath = jsonArg >= 0 ? process.argv[jsonArg + 1] : join(ROOT, 'data', 'bench-report.json');

  let allowedCpus = 'unknown';
  try {
    const status = readFileSync('/proc/self/status', 'utf8');
    const m = status.match(/^Cpus_allowed_list:\s*(.+)$/m);
    if (m) allowedCpus = m[1].trim();
  } catch { /* 非 Linux */ }

  const throughputRounds = [];
  const big = buildTrafficBuffer(TARGET_BYTES);
  for (let i = 0; i < 5; i++) throughputRounds.push(runThroughputRound(big.buffer));
  const minRate = Math.min(...throughputRounds.map((r) => r.mibPerSec));
  const medianRate = throughputRounds.map((r) => r.mibPerSec).sort((a, b) => a - b)[2];
  const throughputPass = minRate >= 3;

  const lagResult = await runLagUnderLoad();
  const result = {
    generatedAt: new Date().toISOString(),
    platform: { cpusVisible: os.cpus().length, cpusAllowed: allowedCpus, model: os.cpus()[0]?.model, node: process.version },
    target: { minMibPerSec: 3, cellMs: CELL_MS, lagLimitMs: LAG_LIMIT_MS },
    throughput: {
      bufferBytes: big.buffer.length,
      framesPerRound: big.frames,
      rounds: throughputRounds,
      minMibPerSec: minRate,
      medianMibPerSec: medianRate,
      pass: throughputPass,
    },
    lagUnderLoad: lagResult,
    pass: throughputPass && lagResult.lag.pass && lagResult.load.pass,
  };
  writeFileSync(jsonPath, JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify({
    throughputMinMiBps: minRate,
    throughputMedianMiBps: medianRate,
    throughputPass,
    loadAchievedMiBps: lagResult.load.achievedMibPerSec,
    loadPass: lagResult.load.pass,
    lagMaxMs: lagResult.lag.maxMs,
    lagP95Ms: lagResult.lag.p95Ms,
    lagCellsMax: lagResult.lag.cellsMax,
    lagPass: lagResult.lag.pass,
    pass: result.pass,
    report: jsonPath,
  }, null, 2));
  process.exit(result.pass ? 0 : 1);
}

main().catch((err) => { console.error(err); process.exit(1); });
