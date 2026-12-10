// 生成“鼓手记录”与样例流（以及分鼓 WAV 音轨）。
// 这是唯一的乐谱事实来源：帧里只写 时标/音号/通道/力度，绝不写鼓别；
// 鼓别由本脚本按“该帧在流中的位置上生效的配对”独立计算后写入记录，
// 验收时再让引擎只吃二进制流去复原，两边逐锤比对。

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FrameType,
  encodeFrame,
  encodeStreamInfo,
  encodeDeclaration,
  encodeSwitchMarker,
  encodeHit,
  encodeStreamEnd,
  DrumId,
} from '../src/protocol.mjs';
import { renderDrumTrack, encodeWav } from '../src/audio-synth.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DATA = join(ROOT, 'data');
const TRACKS = join(DATA, 'tracks');
mkdirSync(TRACKS, { recursive: true });

const BPM = 120;
const BEAT_MS = 60000 / BPM; // 500ms / 拍格
const BEATS_PER_EPOCH = 8;
const EPOCH_COUNT = 9; // 初始映射 + 8 次切换
const TOTAL_BEATS = BEATS_PER_EPOCH * EPOCH_COUNT; // 72
const DURATION_MS = TOTAL_BEATS * BEAT_MS; // 36000
const SHARED_NOTE = 60;
const TOTAL_HITS = 90;
const A = DrumId.A;
const B = DrumId.B;

// 每个映射纪元的通道 -> 实体鼓配对；8 次切换逐次翻转。
const PAIRINGS = [
  { 0: A, 1: B }, // E0 epoch1  初始
  { 0: B, 1: A }, // E1 epoch2  S1
  { 0: A, 1: B }, // E2 epoch3  S2
  { 0: B, 1: A }, // E3 epoch4  S3
  { 0: A, 1: B }, // E4 epoch5  S4  <- 双锤陷阱
  { 0: B, 1: A }, // E5 epoch6  S5
  { 0: A, 1: B }, // E6 epoch7  S6
  { 0: B, 1: A }, // E7 epoch8  S7
  { 0: A, 1: B }, // E8 epoch9  S8
];

const CHANNEL_PATTERN = [0, 1, 0, 1, 1, 0, 1, 0, 0, 1];
const OFFSET_PATTERN = [0, 0.5, 1.5, 2, 2.5, 3.5, 4, 5, 6, 7];

const drumLetter = (id) => (id === A ? 'A' : 'B');
const pairingEntries = (p) => [{ channel: 0, drum: p[0] }, { channel: 1, drum: p[1] }];
const pairingLetters = (p) => ({ 0: drumLetter(p[0]), 1: drumLetter(p[1]) });

const recordHits = [];
const streamFrames = [];
let s1DeclareFrame = null;

function addHit({ epochIndex, index, beat, channel, velocity, placement = 'epoch' }) {
  const seq = recordHits.length + 1;
  const tsMs = Math.round(beat * BEAT_MS);
  const drumId = PAIRINGS[epochIndex][channel];
  const hit = {
    seq,
    tsMs,
    beat: Number(beat.toFixed(3)),
    note: SHARED_NOTE,
    channel,
    velocity,
    drum: drumLetter(drumId),
    drumId,
    mappingEpoch: epochIndex + 1,
    epochIndex,
    placement,
  };
  recordHits.push(hit);
  streamFrames.push(encodeHit({ seq, tsMs, note: SHARED_NOTE, channel, velocity }));
  return hit;
}

function velocityFor(seq, epochIndex, index) {
  return 72 + ((seq * 29 + epochIndex * 17 + index * 7) % 55); // 72..126
}

// --- 流头：信息 + 初始声明（switchId=0，立即生效）---------------------------
streamFrames.push(encodeFrame(
  FrameType.STREAM_INFO,
  encodeStreamInfo({ bpm: BPM, beatMs: BEAT_MS, sharedNote: SHARED_NOTE, totalHits: TOTAL_HITS, title: 'ensemble-stage-sample-90' }),
));
streamFrames.push(encodeFrame(
  FrameType.DECLARE,
  encodeDeclaration({ epoch: 1, switchId: 0, sharedNote: SHARED_NOTE, mappings: pairingEntries(PAIRINGS[0]) }),
));

// --- E0 十锤 ---------------------------------------------------------------
for (let i = 0; i < 10; i++) {
  addHit({ epochIndex: 0, index: i, beat: OFFSET_PATTERN[i], channel: CHANNEL_PATTERN[i], velocity: velocityFor(recordHits.length + 1, 0, i) });
}

const switches = [];

// --- 8 次换鼓切换 ----------------------------------------------------------
for (let sw = 1; sw <= 8; sw++) {
  const newEpochIndex = sw; // S_sw 后进入 E_sw
  const newEpoch = sw + 1;
  const boundaryBeat = sw * BEATS_PER_EPOCH;
  const boundaryMs = boundaryBeat * BEAT_MS;

  streamFrames.push(encodeSwitchMarker(FrameType.SWITCH_OPEN, { switchId: sw, epoch: newEpoch }));

  // S4 陷阱：切换记号张开期间、新声明提交之前，送出旧映射的最后一锤。
  let oldTwin = null;
  if (sw === 4) {
    oldTwin = addHit({
      epochIndex: 3,
      index: 9,
      beat: boundaryBeat, // 32 拍 -> 16000ms
      channel: 0,
      velocity: 110,
      placement: 'inside-switch-open-old-mapping',
    });
  }

  const declFrame = encodeFrame(
    FrameType.DECLARE,
    encodeDeclaration({ epoch: newEpoch, switchId: sw, sharedNote: SHARED_NOTE, mappings: pairingEntries(PAIRINGS[newEpochIndex]) }),
  );
  streamFrames.push(declFrame);
  if (sw === 1) s1DeclareFrame = declFrame;

  streamFrames.push(encodeSwitchMarker(FrameType.SWITCH_CLOSE, { switchId: sw, epoch: newEpoch }));

  // 新映射启动后的本纪元十锤；S4 的第一锤即“新映射第一锤”双锤之一。
  // E3 的第 10 锤（边界旧锤）已在 S4 记号张开期间发出，这里只发前 9 锤。
  const epochHitCount = sw === 3 ? 9 : 10;
  for (let i = 0; i < epochHitCount; i++) {
    const isNewTwin = sw === 4 && i === 0;
    addHit({
      epochIndex: newEpochIndex,
      index: i,
      beat: boundaryBeat + OFFSET_PATTERN[i],
      channel: isNewTwin ? 0 : CHANNEL_PATTERN[i],
      velocity: isNewTwin ? 110 : velocityFor(recordHits.length + 1, newEpochIndex, i),
      placement: isNewTwin ? 'after-switch-close-new-mapping-twin' : 'epoch',
    });
  }

  switches.push({
    switchId: sw,
    atBeat: boundaryBeat,
    atMs: boundaryMs,
    oldMappingEpoch: sw,
    newMappingEpoch: newEpoch,
    pairingBefore: pairingLetters(PAIRINGS[sw - 1]),
    pairingAfter: pairingLetters(PAIRINGS[newEpochIndex]),
  });
}

// --- 迟到的旧声明：S1 声明帧的原样重放，此时已到 epoch 9，必须被拒 ----------
streamFrames.push(s1DeclareFrame);

streamFrames.push(encodeStreamEnd({ totalHits: TOTAL_HITS }));

if (recordHits.length !== TOTAL_HITS) {
  throw new Error(`hit count mismatch: ${recordHits.length} !== ${TOTAL_HITS}`);
}

const trapOld = recordHits.find((h) => h.placement === 'inside-switch-open-old-mapping');
const trapNew = recordHits.find((h) => h.placement === 'after-switch-close-new-mapping-twin');
if (!trapOld || !trapNew) throw new Error('twin pair missing');
if (trapOld.tsMs !== trapNew.tsMs || trapOld.note !== trapNew.note || trapOld.channel !== trapNew.channel) {
  throw new Error('twin pair must share timestamp/note/channel');
}
if (trapOld.drum === trapNew.drum) throw new Error('twin pair must land on different drums');

const streamBytes = Buffer.concat(streamFrames.map((f) => Buffer.from(f)));
writeFileSync(join(DATA, 'sample.stream'), streamBytes);

const record = {
  format: 'ensemble-drummer-record/v1',
  description: '鼓手原始记录：90 锤的时标/音号/通道与实体鼓归属（独立于流解析）',
  bpm: BPM,
  beatMs: BEAT_MS,
  gridCell: 'quarter-note',
  sharedNote: SHARED_NOTE,
  totalHits: recordHits.length,
  totalBeats: TOTAL_BEATS,
  durationMs: DURATION_MS,
  switches,
  trap: {
    switchId: 4,
    atMs: trapOld.tsMs,
    atBeat: trapOld.beat,
    note: trapOld.note,
    channel: trapOld.channel,
    oldSeq: trapOld.seq,
    oldDrum: trapOld.drum,
    oldMappingEpoch: trapOld.mappingEpoch,
    newSeq: trapNew.seq,
    newDrum: trapNew.drum,
    newMappingEpoch: trapNew.mappingEpoch,
  },
  lateOldDeclaration: {
    frame: 'replay-of-switch-1-declaration',
    epoch: 2,
    expected: 'rejected-stale-epoch',
  },
  hits: recordHits,
};
writeFileSync(join(DATA, 'drummer-record.json'), JSON.stringify(record, null, 2) + '\n');

const csvLines = ['seq,tsMs,beat,note,channel,velocity,drum,mappingEpoch,placement'];
for (const h of recordHits) {
  csvLines.push([h.seq, h.tsMs, h.beat, h.note, h.channel, h.velocity, h.drum, h.mappingEpoch, h.placement].join(','));
}
writeFileSync(join(DATA, 'drummer-record.csv'), csvLines.join('\n') + '\n');

// --- 分鼓可单独听的 WAV 轨（Node 合成路径；与浏览器共用 audio-synth） -------
const trackDurationMs = DURATION_MS + 1500;
for (const drum of ['A', 'B']) {
  const samples = renderDrumTrack(recordHits, drum, { sampleRate: 44100, durationMs: trackDurationMs });
  const wav = encodeWav(samples, 44100);
  writeFileSync(join(TRACKS, `drum-${drum}.wav`), Buffer.from(wav));
}

const countA = recordHits.filter((h) => h.drum === 'A').length;
const countB = recordHits.filter((h) => h.drum === 'B').length;
console.log(JSON.stringify({
  streamBytes: streamBytes.length,
  frames: streamFrames.length,
  hits: recordHits.length,
  drumA: countA,
  drumB: countB,
  switches: switches.length,
  trap: record.trap,
  files: [
    'data/sample.stream',
    'data/drummer-record.json',
    'data/drummer-record.csv',
    'data/tracks/drum-A.wav',
    'data/tracks/drum-B.wav',
  ],
}, null, 2));
