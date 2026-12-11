// 急转场夹具生成器：18 个“只留 2 小节换场空隙”的双场次片段。
//
// 每个片段产出两路字节：
//   hit-S<id>.stream      鼓谱路：STREM_INFO/HIT/STREAM_END（帧内不带场次号）
//   ctrl-S<id>.stream     凭据路：REMOVE_MARKER 撤场签 + 部分片段的 FUTURE_HIT
// 两路可在任意字节边界切开、与另一场次穿插喂入 MuxFeeder。
//
// 时间结构（BPM120，1 拍格 500ms，2 小节 = 8 拍 = 4000ms 内完成撤场决策；
// 题面“只留 2 小节换场空隙”体现为两场最后一击与首场需求之间只隔 1000ms）：
//   场次1 击打 0..3500ms；换场空隙 3500..4500ms（1000ms = 2 小节的紧迫窗口）；
//   场次2 需求时刻 4500ms 起。撤场签 earliestRemoveMs=4000ms。
// 冲突片段在 4300ms 追加一面鼓的未来一锤（FUTURE_HIT），且其签核与追加
// 指令分别落在 ctrl / 另一段 ctrl 字节里——两路独立。

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FrameType,
  encodeFrame,
  encodeStreamInfo,
  encodeHit,
  encodeStreamEnd,
  encodeRemoveMarker,
  encodeFutureHit,
  DrumId,
} from '../src/protocol.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'data', 'transitions');
mkdirSync(OUT, { recursive: true });

export const BPM = 120;
export const BEAT_MS = 500;
export const GAP_MS = 1000;          // 2 小节紧迫换场空隙
export const S1_LAST_HIT_MS = 3500;
export const MARKER_ISSUED_MS = 3600;
export const MARKER_EARLIEST_MS = 4000;
export const FUTURE_HIT_MS = 4300;   // 空隙内的追加未来锤
export const S2_NEEDED_AT_MS = 4500;
export const FRAGMENT_COUNT = 18;

function hitStream(sessionId, title, hits) {
  const frames = [
    encodeFrame(FrameType.STREAM_INFO, encodeStreamInfo({
      bpm: BPM, beatMs: BEAT_MS, sharedNote: 60, totalHits: hits.length, title,
    })),
    ...hits.map((h) => encodeHit(h)),
    encodeStreamEnd({ totalHits: hits.length }),
  ];
  return Buffer.concat(frames.map((f) => Buffer.from(f)));
}

export function buildFragment(id) {
  // 确定性变化：每片段两面鼓的最后一击时刻在空隙前小幅扰动，但不越过 3500ms。
  const wobble = (id * 137) % 4; // 0..3 个 50ms 档
  const lastHitA = S1_LAST_HIT_MS - wobble * 50;
  const lastHitB = S1_LAST_HIT_MS - ((id * 89) % 5) * 50;
  const s1Hits = [];
  const s2Hits = [];
  let seq = 1;
  for (let t = 0; t <= 3000; t += 500) {
    s1Hits.push({ seq: seq++, tsMs: t, note: 60, channel: DrumId.A, velocity: 90 });
    s1Hits.push({ seq: seq++, tsMs: t + 250, note: 60, channel: DrumId.B, velocity: 95 });
  }
  s1Hits.push({ seq: seq++, tsMs: lastHitA, note: 60, channel: DrumId.A, velocity: 110 });
  s1Hits.push({ seq: seq++, tsMs: lastHitB, note: 60, channel: DrumId.B, velocity: 112 });

  // 冲突安排：id % 3 != 0 的片段有一面鼓在空隙内被追加未来锤；
  // 其中 id % 6 == 4 的片段两面鼓都追加（多路并发冲突）。
  const futureA = id % 3 !== 0;
  const futureB = id % 6 === 4;
  const ctrlFrames = [
    encodeRemoveMarker({ sessionId: id, seq: 1, drum: DrumId.A, issuedAtMs: MARKER_ISSUED_MS, earliestRemoveMs: MARKER_EARLIEST_MS, carrier: '搬运一班·阿海' }),
    encodeRemoveMarker({ sessionId: id, seq: 2, drum: DrumId.B, issuedAtMs: MARKER_ISSUED_MS, earliestRemoveMs: MARKER_EARLIEST_MS, carrier: '搬运二班·阿岚' }),
  ];
  const futures = [];
  let fseq = 9000 + id * 10;
  if (futureA) {
    const f = { sessionId: id, seq: fseq++, tsMs: FUTURE_HIT_MS, note: 60, channel: DrumId.A, velocity: 100 };
    futures.push(f);
    ctrlFrames.push(encodeFutureHit(f));
  }
  if (futureB) {
    const f = { sessionId: id, seq: fseq++, tsMs: FUTURE_HIT_MS + 100, note: 60, channel: DrumId.B, velocity: 102 };
    futures.push(f);
    ctrlFrames.push(encodeFutureHit(f));
  }

  let s2seq = 1;
  for (let t = S2_NEEDED_AT_MS; t <= S2_NEEDED_AT_MS + 3000; t += 500) {
    s2Hits.push({ seq: s2seq++, tsMs: t, note: 60, channel: DrumId.A, velocity: 88 });
    s2Hits.push({ seq: s2seq++, tsMs: t + 250, note: 60, channel: DrumId.B, velocity: 92 });
  }

  const s1Bytes = hitStream(id, `tight-${id}-session1`, s1Hits);
  const s2Bytes = hitStream(id + 1000, `tight-${id}-session2`, s2Hits);
  const ctrlBytes = Buffer.concat(ctrlFrames.map((f) => Buffer.from(f)));

  const fixture = {
    id,
    bpm: BPM,
    beatMs: BEAT_MS,
    gapMs: GAP_MS,
    session1: {
      sessionId: id,
      lastHit: { A: lastHitA, B: lastHitB },
      markers: [
        { drum: 'A', seq: 1, issuedAtMs: MARKER_ISSUED_MS, earliestRemoveMs: MARKER_EARLIEST_MS },
        { drum: 'B', seq: 2, issuedAtMs: MARKER_ISSUED_MS, earliestRemoveMs: MARKER_EARLIEST_MS },
      ],
    },
    session2: { sessionId: id + 1000, neededAtMs: S2_NEEDED_AT_MS, drums: ['A', 'B'] },
    futureHits: futures.map((f) => ({ drum: f.channel === DrumId.A ? 'A' : 'B', seq: f.seq, tsMs: f.tsMs })),
    conflict: { A: futureA, B: futureB },
    files: {
      s1: `hit-S1-${String(id).padStart(2, '0')}.stream`,
      s2: `hit-S2-${String(id).padStart(2, '0')}.stream`,
      ctrl: `ctrl-${String(id).padStart(2, '0')}.stream`,
    },
  };
  writeFileSync(join(OUT, fixture.files.s1), s1Bytes);
  writeFileSync(join(OUT, fixture.files.s2), s2Bytes);
  writeFileSync(join(OUT, fixture.files.ctrl), ctrlBytes);
  return fixture;
}

function main() {
  const fixtures = [];
  for (let id = 0; id < FRAGMENT_COUNT; id++) fixtures.push(buildFragment(id));
  const index = {
    format: 'tight-transitions/v1',
    count: FRAGMENT_COUNT,
    gapMs: GAP_MS,
    gapBars: 2,
    beatMs: BEAT_MS,
    markerEarliestMs: MARKER_EARLIEST_MS,
    futureHitMs: FUTURE_HIT_MS,
    s2NeededAtMs: S2_NEEDED_AT_MS,
    conflictFragments: fixtures.filter((f) => f.futureHits.length > 0).map((f) => f.id),
    fixtures,
  };
  writeFileSync(join(OUT, 'index.json'), JSON.stringify(index, null, 2) + '\n');
  console.log(JSON.stringify({
    fragments: FRAGMENT_COUNT,
    conflictFragments: index.conflictFragments.length,
    outDir: 'data/transitions',
  }, null, 2));
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main();
