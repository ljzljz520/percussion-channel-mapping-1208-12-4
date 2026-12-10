import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  FrameParser,
  FrameType,
  encodeFrame,
  encodeStreamInfo,
  encodeDeclaration,
  encodeSwitchMarker,
  encodeHit,
  encodeStreamEnd,
} from '../src/protocol.mjs';
import { EnsembleEngine, analyzeBytes } from '../src/engine.mjs';
import { createStageView, impactPosition, TimelineScheduler } from '../src/stage-view.mjs';
import { synthesizeHit, encodeWav } from '../src/audio-synth.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const A = 1;
const B = 2;

function buildTrapStream() {
  const frames = [];
  frames.push(encodeFrame(FrameType.STREAM_INFO, encodeStreamInfo({ bpm: 120, beatMs: 500, sharedNote: 60, totalHits: 2 })));
  frames.push(encodeFrame(FrameType.DECLARE, encodeDeclaration({ epoch: 1, switchId: 0, sharedNote: 60, mappings: [{ channel: 0, drum: A }, { channel: 1, drum: B }] })));
  // S1：{ch0:B, ch1:A}
  frames.push(encodeSwitchMarker(FrameType.SWITCH_OPEN, { switchId: 1, epoch: 2 }));
  frames.push(encodeHit({ seq: 1, tsMs: 16000, note: 60, channel: 0, velocity: 110 })); // 旧映射 ch0->A
  const newDecl = encodeFrame(FrameType.DECLARE, encodeDeclaration({ epoch: 2, switchId: 1, sharedNote: 60, mappings: [{ channel: 0, drum: B }, { channel: 1, drum: A }] }));
  frames.push(newDecl);
  frames.push(encodeSwitchMarker(FrameType.SWITCH_CLOSE, { switchId: 1, epoch: 2 }));
  frames.push(encodeHit({ seq: 2, tsMs: 16000, note: 60, channel: 0, velocity: 110 })); // 新映射 ch0->B
  frames.push(encodeStreamEnd({ totalHits: 2 }));
  const offsets = [];
  let acc = 0;
  for (const f of frames) { acc += f.length; offsets.push(acc); }
  return { bytes: Buffer.concat(frames), frames, offsets, newDeclEnd: offsets[4], closeEnd: offsets[5], initialDeclEnd: offsets[1] };
}

describe('protocol framing', () => {
  test('整段分帧往返且 CRC 正确', () => {
    const { bytes, frames: encoded } = buildTrapStream();
    const parser = new FrameParser();
    const got = parser.push(bytes);
    assert.equal(got.length, encoded.length);
    assert.deepEqual(parser.errors, []);
    for (let i = 0; i < got.length; i++) assert.deepEqual(got[i].raw, encoded[i]);
  });

  test('逐字节喂入与整段喂入得到相同帧', () => {
    const { bytes } = buildTrapStream();
    const p1 = new FrameParser();
    const fast = p1.push(bytes).map((f) => f.type);
    const p2 = new FrameParser();
    const slow = [];
    for (let i = 0; i < bytes.length; i++) slow.push(...p2.push(bytes.subarray(i, i + 1)));
    assert.deepEqual(slow.map((f) => f.type), fast);
    assert.equal(p2.tail - p2.head, 0); // 全部帧消费完，无残尾
  });

  test('CRC 损坏后能重新同步到后续帧', () => {
    const h1 = encodeHit({ seq: 1, tsMs: 1, note: 60, channel: 0, velocity: 80 });
    const h2 = encodeHit({ seq: 2, tsMs: 2, note: 60, channel: 1, velocity: 90 });
    const bytes = Buffer.concat([h1, h2]);
    bytes[8] ^= 0xff; // 破坏第一帧 payload 中的一个字节
    const parser = new FrameParser();
    const got = parser.push(bytes);
    assert.ok(parser.errors.some((e) => e.kind === 'crc'));
    const recovered = got.find((f) => f.type === FrameType.HIT && f.payload[0] === 2);
    assert.ok(recovered, 'second frame should resync and decode');
    assert.equal(recovered.payload[4], 2); // tsMs=2 的低字节
  });
});

describe('engine mapping semantics', () => {
  test('逐字节慢喂：声明未攒齐/闭合前绝不换映射，双锤按位置分鼓', () => {
    const { bytes, initialDeclEnd, newDeclEnd, closeEnd } = buildTrapStream();
    const parser = new FrameParser();
    const engine = new EnsembleEngine();
    const transitions = [];
    let lastEpoch = 0;
    for (let i = 0; i < bytes.length; i++) {
      for (const f of parser.push(bytes.subarray(i, i + 1))) engine.handleFrame(f);
      if (engine.committedEpoch !== lastEpoch) {
        transitions.push({ byteIndexExclusive: i + 1, epoch: engine.committedEpoch, hitCount: engine.hits.length });
        lastEpoch = engine.committedEpoch;
      }
      // 硬不变量：新声明帧的字节区间内（直到其最后一字节）纪元不得变为 2
      if (i + 1 < newDeclEnd && engine.committedEpoch === 2) {
        throw new Error(`mapping switched early at byte ${i + 1} during declaration assembly`);
      }
    }
    assert.deepEqual(transitions, [
      { byteIndexExclusive: initialDeclEnd, epoch: 1, hitCount: 0 },
      { byteIndexExclusive: closeEnd, epoch: 2, hitCount: 1 },
    ]);
    assert.equal(engine.hits.length, 2);
    const [oldTwin, newTwin] = engine.hits;
    assert.equal(oldTwin.tsMs, newTwin.tsMs);
    assert.equal(oldTwin.note, newTwin.note);
    assert.equal(oldTwin.channel, newTwin.channel);
    assert.equal(oldTwin.drum, 'A');
    assert.equal(newTwin.drum, 'B');
    assert.equal(oldTwin.epoch, 1);
    assert.equal(newTwin.epoch, 2);
  });

  test('迟到的旧纪元声明被拒绝，配对不互换', () => {
    const engine = new EnsembleEngine();
    const parser = new FrameParser();
    const feed = (frameBytes) => {
      for (const f of parser.push(frameBytes)) engine.handleFrame(f);
    };
    feed(encodeFrame(FrameType.STREAM_INFO, encodeStreamInfo({ bpm: 120, beatMs: 500, sharedNote: 60, totalHits: 1 })));
    feed(encodeFrame(FrameType.DECLARE, encodeDeclaration({ epoch: 1, switchId: 0, sharedNote: 60, mappings: [{ channel: 0, drum: A }, { channel: 1, drum: B }] })));
    feed(encodeSwitchMarker(FrameType.SWITCH_OPEN, { switchId: 1, epoch: 2 }));
    feed(encodeFrame(FrameType.DECLARE, encodeDeclaration({ epoch: 2, switchId: 1, sharedNote: 60, mappings: [{ channel: 0, drum: B }, { channel: 1, drum: A }] })));
    feed(encodeSwitchMarker(FrameType.SWITCH_CLOSE, { switchId: 1, epoch: 2 }));
    assert.deepEqual(engine.mappingSnapshot, { 0: 'B', 1: 'A' });
    // 迟到的 E1 旧声明（含旧配对），整帧重放
    feed(encodeFrame(FrameType.DECLARE, encodeDeclaration({ epoch: 1, switchId: 0, sharedNote: 60, mappings: [{ channel: 0, drum: A }, { channel: 1, drum: B }] })));
    assert.equal(engine.committedEpoch, 2);
    assert.deepEqual(engine.mappingSnapshot, { 0: 'B', 1: 'A' });
    assert.equal(engine.rejected.length, 1);
    assert.equal(engine.rejected[0].reason, 'stale-epoch');
  });

  test('内置样例流与鼓手记录 90 锤丝毫不差', { skip: !existsSync(join(ROOT, 'data', 'sample.stream')) }, () => {
    const stream = readFileSync(join(ROOT, 'data', 'sample.stream'));
    const record = JSON.parse(readFileSync(join(ROOT, 'data', 'drummer-record.json'), 'utf8'));
    const { report } = analyzeBytes(stream);
    assert.equal(report.hits.length, 90);
    for (const expected of record.hits) {
      const actual = report.hits[expected.seq - 1];
      assert.ok(actual, `missing seq ${expected.seq}`);
      assert.equal(actual.drum, expected.drum, `seq ${expected.seq} drum`);
      assert.equal(actual.tsMs, expected.tsMs);
      assert.equal(actual.note, expected.note);
      assert.equal(actual.channel, expected.channel);
      assert.equal(actual.epoch, expected.mappingEpoch);
    }
    assert.equal(report.rejected.length, 1);
    assert.equal(report.rejected[0].epoch, 2);
    assert.equal(report.committedEpoch, 9);
    assert.equal(report.declarations.filter((d) => d.kind === 'declaration-committed').length, 9);
    const t = record.trap;
    assert.equal(report.hits[t.oldSeq - 1].drum, t.oldDrum);
    assert.equal(report.hits[t.newSeq - 1].drum, t.newDrum);
  });
});

describe('stage view and audio', () => {
  test('落点确定性且在鼓面内，涟漪到期清除', () => {
    const p1 = impactPosition(40);
    const p2 = impactPosition(40);
    assert.deepEqual(p1, p2);
    assert.ok(Math.hypot(p1.x - 100, p1.y - 100) <= 88);
    const view = createStageView({ rippleTtlMs: 100 });
    const flash = view.applyHit({ seq: 40, tsMs: 16000, drum: 'B', velocity: 110 }, 0);
    assert.equal(flash.drum, 'B');
    assert.equal(view.heads.B.hits, 1);
    assert.equal(view.expire(50), 0);
    assert.equal(view.heads.B.flashes.length, 1);
    assert.equal(view.expire(150), 1);
    assert.equal(view.heads.B.flashes.length, 0);
  });

  test('鼓合成输出有限样本且 WAV 头正确', () => {
    const a = synthesizeHit('A', 100, 44100, 1);
    const b = synthesizeHit('B', 100, 44100, 2);
    assert.ok(a.length > 10000 && b.length > 5000);
    assert.ok(a.every((v) => Number.isFinite(v)));
    const wav = encodeWav(a, 44100);
    assert.equal(String.fromCharCode(...wav.subarray(0, 4)), 'RIFF');
    assert.equal(String.fromCharCode(...wav.subarray(8, 12)), 'WAVE');
    const dv = new DataView(wav.buffer);
    assert.equal(dv.getUint16(22, true), 1);
    assert.equal(dv.getUint32(24, true), 44100);
  });

  test('调度器真实定时器按序分派并记录滞后', async () => {
    const events = [0, 30, 60].map((tsMs, i) => ({ seq: i + 1, tsMs, drum: i % 2 ? 'B' : 'A', velocity: 90 }));
    const dispatches = [];
    const scheduler = new TimelineScheduler(events, { onDispatch: (h, info) => dispatches.push({ seq: h.seq, lag: info.lagMs }) });
    await new Promise((resolve) => scheduler.play({ onEnd: resolve }));
    assert.equal(dispatches.length, 3);
    assert.deepEqual(dispatches.map((d) => d.seq), [1, 2, 3]);
    assert.ok(Math.max(...dispatches.map((d) => d.lag)) < 250);
  });
});
