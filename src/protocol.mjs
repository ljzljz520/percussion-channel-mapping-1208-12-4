// 合奏台线协议：长度前缀 + CRC32 的分帧流。
//
// 帧布局（小端）：
//   0..1  magic      0xA5 0x5A
//   2     type       帧类型
//   3     flags      保留标志
//   4..5  len        payload 字节数 (u16)
//   6..   payload
//   末4   crc32      覆盖 type|flags|len|payload（不含 magic）
//
// 设计要点：解析器只在整帧（含 CRC）到齐后才交出帧；乐器声明在 payload
// 未攒齐前不会以任何形式暴露给引擎，因此逐字节慢喂不可能提前换鼓。

export const FRAME_MAGIC = new Uint8Array([0xa5, 0x5a]);
export const HEADER_LEN = 6;
export const CRC_LEN = 4;
export const MAX_PAYLOAD = 0xffff;

export const FrameType = Object.freeze({
  STREAM_INFO: 0x01,
  DECLARE: 0x10,
  SWITCH_OPEN: 0x20,
  SWITCH_CLOSE: 0x21,
  HIT: 0x30,
  STREAM_END: 0x3f,
  // 换鼓排班两路凭据：
  //   REMOVE_MARKER 走“撤场签核路”：舞台监督签发的离台许可
  //   FUTURE_HIT    走“鼓谱追加路”：急转场时追加的未来一锤
  REMOVE_MARKER: 0x40,
  FUTURE_HIT: 0x41,
});

export const DrumId = Object.freeze({ A: 1, B: 2 });
export const DRUM_NAME = Object.freeze({ 1: 'A', 2: 'B' });
export const DRUM_COLOR = Object.freeze({ 1: '#e85d4a', 2: '#2fb6c9' });

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

class Writer {
  constructor(cap = 64) {
    this.buf = new Uint8Array(cap);
    this.len = 0;
  }
  ensure(n) {
    if (this.len + n <= this.buf.length) return;
    let cap = this.buf.length;
    while (cap < this.len + n) cap *= 2;
    const next = new Uint8Array(cap);
    next.set(this.buf.subarray(0, this.len));
    this.buf = next;
  }
  u8(v) { this.ensure(1); this.buf[this.len++] = v & 0xff; }
  u16(v) { this.ensure(2); this.buf[this.len++] = v & 0xff; this.buf[this.len++] = (v >>> 8) & 0xff; }
  u32(v) {
    this.ensure(4);
    this.buf[this.len++] = v & 0xff;
    this.buf[this.len++] = (v >>> 8) & 0xff;
    this.buf[this.len++] = (v >>> 16) & 0xff;
    this.buf[this.len++] = (v >>> 24) & 0xff;
  }
  bytes(b) { this.ensure(b.length); this.buf.set(b, this.len); this.len += b.length; }
  result() { return this.buf.subarray(0, this.len); }
}

class Reader {
  constructor(bytes) { this.b = bytes; this.o = 0; }
  u8() { return this.b[this.o++]; }
  u16() { const v = this.b[this.o] | (this.b[this.o + 1] << 8); this.o += 2; return v >>> 0; }
  u32() {
    const v = (this.b[this.o] | (this.b[this.o + 1] << 8) | (this.b[this.o + 2] << 16) | (this.b[this.o + 3] << 24)) >>> 0;
    this.o += 4;
    return v;
  }
  take(n) { const out = this.b.subarray(this.o, this.o + n); this.o += n; return out; }
}

export function encodeFrame(type, payload = new Uint8Array(0), flags = 0) {
  if (payload.length > MAX_PAYLOAD) throw new Error('payload too large');
  const body = new Uint8Array(HEADER_LEN - 2 + payload.length);
  const view = new DataView(body.buffer);
  body[0] = type;
  body[1] = flags;
  view.setUint16(2, payload.length, true);
  body.set(payload, 4);
  const crc = crc32(body);
  const out = new Uint8Array(FRAME_MAGIC.length + HEADER_LEN - 2 + payload.length + CRC_LEN);
  out[0] = FRAME_MAGIC[0];
  out[1] = FRAME_MAGIC[1];
  out.set(body, 2);
  const dv = new DataView(out.buffer);
  dv.setUint32(out.length - CRC_LEN, crc, true);
  return out;
}

// ---- 业务 payload 编解码 -------------------------------------------------

export function encodeStreamInfo({ bpm, beatMs, sharedNote, totalHits, title = 'ensemble-sample' }) {
  const w = new Writer(64);
  w.u16(bpm);
  w.u32(Math.round(beatMs));
  w.u8(sharedNote);
  w.u32(totalHits);
  const name = new TextEncoder().encode(title);
  w.u8(name.length);
  w.bytes(name);
  return w.result();
}

export function decodeStreamInfo(p) {
  const r = new Reader(p);
  const bpm = r.u16();
  const beatMs = r.u32();
  const sharedNote = r.u8();
  const totalHits = r.u32();
  const nameLen = r.u8();
  const title = new TextDecoder().decode(r.take(nameLen));
  return { bpm, beatMs, sharedNote, totalHits, title };
}

// DECLARE: epoch u32, switchId u32, sharedNote u8, count u8,
//          每项 channel u8, drum u8（DrumId）
export function encodeDeclaration({ epoch, switchId, sharedNote, mappings }) {
  const w = new Writer(32 + mappings.length * 2);
  w.u32(epoch);
  w.u32(switchId);
  w.u8(sharedNote);
  w.u8(mappings.length);
  for (const m of mappings) { w.u8(m.channel); w.u8(m.drum); }
  return w.result();
}

export function decodeDeclaration(p) {
  const r = new Reader(p);
  const epoch = r.u32();
  const switchId = r.u32();
  const sharedNote = r.u8();
  const count = r.u8();
  const mappings = [];
  for (let i = 0; i < count; i++) mappings.push({ channel: r.u8(), drum: r.u8() });
  return { epoch, switchId, sharedNote, mappings };
}

export function encodeSwitchMarker(type, { switchId, epoch }) {
  const w = new Writer(16);
  w.u32(switchId);
  w.u32(epoch);
  return encodeFrame(type, w.result());
}

export function decodeSwitchMarker(p) {
  const r = new Reader(p);
  return { switchId: r.u32(), epoch: r.u32() };
}

// HIT: seq u32, tsMs u32, note u8, channel u8, velocity u8, flags u8
export const HIT_PAYLOAD_LEN = 16;
export function encodeHit(h) {
  const w = new Writer(HIT_PAYLOAD_LEN);
  w.u32(h.seq);
  w.u32(h.tsMs);
  w.u8(h.note);
  w.u8(h.channel);
  w.u8(h.velocity);
  w.u8(h.flags ?? 0);
  return encodeFrame(FrameType.HIT, w.result());
}

export function decodeHit(p) {
  const r = new Reader(p);
  return {
    seq: r.u32(),
    tsMs: r.u32(),
    note: r.u8(),
    channel: r.u8(),
    velocity: r.u8(),
    flags: r.u8(),
  };
}

export function encodeStreamEnd({ totalHits }) {
  const w = new Writer(8);
  w.u32(totalHits);
  return encodeFrame(FrameType.STREAM_END, w.result());
}

export function decodeStreamEnd(p) {
  return { totalHits: new Reader(p).u32() };
}

// REMOVE_MARKER（撤场签）：sessionId u32, seq u32, drum u8, issuedAtMs u32,
//   earliestRemoveMs u32, carrierLen u8, carrier 名称字节
// 只承载“许可在 earliestRemoveMs 之后撤某面鼓”，不承载任何击打事实；
// 鼓能不能撤的另一半凭据（最后一击）仍只来自 HIT 流。
export function encodeRemoveMarker(m) {
  const w = new Writer(24);
  w.u32(m.sessionId);
  w.u32(m.seq);
  w.u8(m.drum);
  w.u32(Math.round(m.issuedAtMs));
  w.u32(Math.round(m.earliestRemoveMs));
  const name = new TextEncoder().encode(m.carrier ?? '');
  w.u8(name.length);
  w.bytes(name);
  return encodeFrame(FrameType.REMOVE_MARKER, w.result());
}

export function decodeRemoveMarker(p) {
  const r = new Reader(p);
  const sessionId = r.u32();
  const seq = r.u32();
  const drum = r.u8();
  const issuedAtMs = r.u32();
  const earliestRemoveMs = r.u32();
  const nameLen = r.u8();
  const carrier = new TextDecoder().decode(r.take(nameLen));
  return { sessionId, seq, drum, issuedAtMs, earliestRemoveMs, carrier };
}

// FUTURE_HIT（追加未来一锤）：与 HIT 同体，另带 sessionId u32 前缀。
// 它走鼓谱追加路：在撤场签已签发之后到达，宣告这面鼓之后还有一锤。
export function encodeFutureHit(f) {
  const w = new Writer(20);
  w.u32(f.sessionId);
  w.u32(f.seq);
  w.u32(f.tsMs);
  w.u8(f.note);
  w.u8(f.channel);
  w.u8(f.velocity);
  w.u8(f.flags ?? 0);
  return encodeFrame(FrameType.FUTURE_HIT, w.result());
}

export function decodeFutureHit(p) {
  const r = new Reader(p);
  return {
    sessionId: r.u32(),
    seq: r.u32(),
    tsMs: r.u32(),
    note: r.u8(),
    channel: r.u8(),
    velocity: r.u8(),
    flags: r.u8(),
  };
}

// ---- 增量分帧解析器（头指针队列，避免逐帧复制剩余缓冲的 O(n²)） ----------

export class FrameParser {
  constructor(initialCap = 1 << 16) {
    this.buf = new Uint8Array(initialCap);
    this.head = 0; // 有效区间 [head, tail)
    this.tail = 0;
    this.frames = [];
    this.errors = [];
    this.totalBytes = 0;
  }

  _compact() {
    if (this.head === 0) return;
    const valid = this.tail - this.head;
    if (valid > 0) this.buf.copyWithin(0, this.head, this.tail);
    this.head = 0;
    this.tail = valid;
  }

  // 当前正在组装的帧进度（供 UI 显示“声明字节攒齐”）。
  get progress() {
    const b = this.buf;
    const s = this.head;
    const avail = this.tail - this.head;
    if (avail < HEADER_LEN) return { phase: 'magic', have: avail, need: HEADER_LEN, type: null };
    if (b[s] !== FRAME_MAGIC[0] || b[s + 1] !== FRAME_MAGIC[1]) {
      return { phase: 'resync', have: avail, need: HEADER_LEN, type: null };
    }
    const type = b[s + 2];
    const len = b[s + 4] | (b[s + 5] << 8);
    const frameLen = HEADER_LEN + len + CRC_LEN;
    if (avail < frameLen) {
      const payloadHave = Math.max(0, Math.min(len, avail - HEADER_LEN));
      return { phase: 'payload', type, payloadLen: len, payloadHave, payloadNeed: len, frameHave: avail, frameNeed: frameLen };
    }
    return { phase: 'complete', type, payloadLen: len, frameHave: frameLen, frameNeed: frameLen };
  }

  push(chunk) {
    const incoming = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
    this.totalBytes += incoming.length;
    if (this.tail + incoming.length > this.buf.length) {
      const valid = this.tail - this.head;
      let cap = this.buf.length;
      while (cap < valid + incoming.length) cap *= 2;
      const next = new Uint8Array(cap);
      if (valid > 0) next.set(this.buf.subarray(this.head, this.tail), 0);
      this.buf = next;
      this.head = 0;
      this.tail = valid;
    }
    this.buf.set(incoming, this.tail);
    this.tail += incoming.length;
    this._drain();
    const out = this.frames;
    this.frames = [];
    return out;
  }

  _drain() {
    for (;;) {
      const b = this.buf;
      const start = this.head;
      const end = this.tail;
      const avail = end - start;
      if (avail < HEADER_LEN) { this._compact(); return; }
      if (b[start] !== FRAME_MAGIC[0] || b[start + 1] !== FRAME_MAGIC[1]) {
        // 失步：逐字节扫描下一个 magic。
        let i = start + 1;
        while (i < end - 1 && !(b[i] === FRAME_MAGIC[0] && b[i + 1] === FRAME_MAGIC[1])) i++;
        const dropTo = i < end - 1 ? i : end;
        this.errors.push({ kind: 'resync', droppedBytes: dropTo - start });
        this.head = dropTo;
        if (this.head === this.tail) { this.head = 0; this.tail = 0; }
        continue;
      }
      const type = b[start + 2];
      const flags = b[start + 3];
      const len = b[start + 4] | (b[start + 5] << 8);
      const frameLen = HEADER_LEN + len + CRC_LEN;
      if (avail < frameLen) { this._compact(); return; }
      const body = b.subarray(start + 2, start + HEADER_LEN + len);
      const payload = b.subarray(start + HEADER_LEN, start + HEADER_LEN + len).slice();
      const crcAt = start + frameLen - CRC_LEN;
      const crcGot = (b[crcAt] | (b[crcAt + 1] << 8) | (b[crcAt + 2] << 16) | (b[crcAt + 3] << 24)) >>> 0;
      const crcCalc = crc32(body);
      if (crcGot !== crcCalc) {
        this.errors.push({ kind: 'crc', type, expected: crcCalc, got: crcGot });
        this.head = start + 2; // 丢掉 magic，下一轮扫描重同步
        continue;
      }
      this.frames.push({ type, flags, payload, raw: b.subarray(start, start + frameLen).slice() });
      this.head = start + frameLen;
    }
  }
}
