// 重排基准 worker：在工作线程里对分片场次做排班，主线程只做汇总。
import { parentPort } from 'node:worker_threads';
import { scheduleFromInputs, buildScheduleManifest, verifyClaimChain } from '../src/schedule.mjs';

parentPort.on('message', (msg) => {
  const { shardId, inputsList, strategy, carriers, order } = msg;
  const schedules = order.map((idx) => scheduleFromInputs(inputsList[idx]));
  const manifest = buildScheduleManifest(schedules, { strategy, carriers });
  const claim = verifyClaimChain(manifest);
  parentPort.postMessage({
    shardId,
    assignments: manifest.assignments,
    handoffChain: manifest.handoffChain,
    sessions: manifest.sessions,
    claim,
  });
});
