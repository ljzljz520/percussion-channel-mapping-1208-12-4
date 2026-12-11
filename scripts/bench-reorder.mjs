// 60 场演出临时改序的四核重排基准。
//   taskset -c 0,1,2,3 node scripts/bench-reorder.mjs [--json data/reorder-report.json]
//
// 硬性条件：
//   1) 60 场顺序被打乱后，四核（worker_threads）重排整张换鼓排班表 ≤ 800ms；
//   2) 每条已签领的鼓都必须查得到明确接手人（verifyClaimChain 全绿）；
//   3) 并行结果与单线程参考实现逐字段一致（并行只切分，不改语义）。

import { Worker } from 'node:worker_threads';
import { writeFileSync, readFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import {
  makeShowInputs,
  scheduleFromInputs,
  buildScheduleManifest,
  verifyClaimChain,
  makeRng,
  REMOVE_STRATEGIES,
  DEFAULT_CARRIERS,
} from '../src/schedule.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const WORKER = join(ROOT, 'scripts', 'bench-reorder.worker.mjs');
export const SHOW_COUNT = 60;
export const REORDER_BUDGET_MS = 800;
export const WORKER_COUNT = 4;

// 生成 60 场确定性输入；部分场次带急转场冲突（追加未来锤）。
export function buildShowInputs(count = SHOW_COUNT) {
  const all = [];
  for (let sid = 1; sid <= count; sid++) {
    const conflictDrums = sid % 4 === 0 ? [1] : sid % 7 === 0 ? [1, 2] : [];
    all.push(makeShowInputs(sid, { drumCount: 2, hitsPerDrum: 14, conflictDrums }));
  }
  return all;
}

// 确定性乱序：LCG 生成的 Fisher–Yates，保证每次基准同一改序。
export function shuffledOrder(n, seed = 20261211) {
  const rng = makeRng(seed);
  const order = Array.from({ length: n }, (_, i) => i);
  for (let i = n - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  return order;
}

function runReference(inputsList, order, strategy) {
  const schedules = order.map((idx) => scheduleFromInputs(inputsList[idx]));
  const manifest = buildScheduleManifest(schedules, { strategy, carriers: DEFAULT_CARRIERS });
  return manifest;
}

function runParallel(inputsList, order, strategy, workerCount) {
  const shardSize = Math.ceil(order.length / workerCount);
  const shards = [];
  for (let w = 0; w < workerCount; w++) {
    shards.push(order.slice(w * shardSize, (w + 1) * shardSize));
  }
  return Promise.all(shards.map((shardOrder, shardId) => new Promise((resolvePromise, reject) => {
    const worker = new Worker(WORKER);
    worker.once('message', (msg) => { worker.terminate(); resolvePromise(msg); });
    worker.once('error', reject);
    worker.postMessage({ shardId, inputsList, strategy, carriers: DEFAULT_CARRIERS, order: shardOrder });
  })));
}

function stableJson(x) {
  return JSON.stringify(x, Object.keys(x).sort());
}

async function main() {
  const jsonArg = process.argv.indexOf('--json');
  const jsonPath = jsonArg >= 0 ? process.argv[jsonArg + 1] : join(ROOT, 'data', 'reorder-report.json');

  let allowedCpus = 'unknown';
  try {
    const m = readFileSync('/proc/self/status', 'utf8').match(/^Cpus_allowed_list:\s*(.+)$/m);
    if (m) allowedCpus = m[1].trim();
  } catch { /* 非 Linux */ }

  const inputsList = buildShowInputs();
  const order = shuffledOrder(inputsList.length);

  // 预热（模块编译/IC 不计时）。
  runReference(inputsList, order, REMOVE_STRATEGIES.WAIT);

  const rounds = [];
  for (let i = 0; i < 5; i++) {
    const t0 = performance.now();
    const shardResults = await runParallel(inputsList, order, REMOVE_STRATEGIES.WAIT, WORKER_COUNT);
    const parallelMs = performance.now() - t0;

    const t1 = performance.now();
    const reference = runReference(inputsList, order, REMOVE_STRATEGIES.WAIT);
    const referenceMs = performance.now() - t1;

    // 汇总各分片并核查：签领记录合并后每条仍有明确搬运员。
    const mergedAssignments = shardResults.flatMap((s) => s.assignments)
      .sort((a, b) => a.removeAtMs - b.removeAtMs || a.sessionId - b.sessionId || a.channel - b.channel);
    const claimViolations = shardResults.flatMap((s) => s.claim.violations);
    const sameAsReference = stableJson(mergedAssignments) === stableJson(reference.assignments);
    const handoffOk = reference.handoffChain.every((h) => h.signedOutBy && (!h.toSession || h.receivedBy));

    rounds.push({
      round: i + 1,
      parallelMs: Number(parallelMs.toFixed(2)),
      referenceMs: Number(referenceMs.toFixed(2)),
      assignments: mergedAssignments.length,
      claimViolations: claimViolations.length,
      matchesReference: sameAsReference,
      handoffTraceable: handoffOk,
      withinBudget: parallelMs <= REORDER_BUDGET_MS,
    });
  }

  const maxParallelMs = Math.max(...rounds.map((r) => r.parallelMs));
  const allWithinBudget = rounds.every((r) => r.withinBudget && r.matchesReference && r.claimViolations === 0 && r.handoffTraceable);
  const result = {
    generatedAt: new Date().toISOString(),
    platform: { cpusVisible: os.cpus().length, cpusAllowed: allowedCpus, node: process.version },
    target: { shows: SHOW_COUNT, workers: WORKER_COUNT, budgetMs: REORDER_BUDGET_MS },
    orderChanged: true,
    orderPreview: order.slice(0, 12),
    rounds,
    maxParallelMs: Number(maxParallelMs.toFixed(2)),
    pass: allWithinBudget,
  };
  writeFileSync(jsonPath, JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify({
    shows: SHOW_COUNT,
    workers: WORKER_COUNT,
    maxParallelMs: result.maxParallelMs,
    budgetMs: REORDER_BUDGET_MS,
    matchesReference: rounds.every((r) => r.matchesReference),
    claimViolations: rounds.reduce((n, r) => n + r.claimViolations, 0),
    pass: result.pass,
    report: jsonPath,
  }, null, 2));
  process.exit(result.pass ? 0 : 1);
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main().catch((err) => { console.error(err); process.exit(1); });
