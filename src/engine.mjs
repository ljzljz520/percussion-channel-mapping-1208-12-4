// 合奏归因引擎：只按“帧在字节流中的位置 + 当时已提交的乐器声明”归因。
// 引擎不看墙钟、不按 (时标,音号) 去重，因此逐字节慢喂、分块快喂、
// 相同时间戳与音号的双锤都得到确定且一致的归属。

import {
  FrameType,
  FrameParser,
  decodeStreamInfo,
  decodeDeclaration,
  decodeSwitchMarker,
  decodeHit,
  decodeStreamEnd,
  DRUM_NAME,
} from './protocol.mjs';

export class EnsembleEngine {
  constructor() {
    this.streamInfo = null;
    this.committedEpoch = 0;
    this.activeMapping = new Map(); // channel(u8) -> drum(DrumId)
    this.pendingDecls = new Map(); // switchId -> declaration
    this.openSwitches = new Map(); // switchId -> { epoch }
    this.closedSwitches = new Map(); // switchId -> { epoch }
    this.hits = [];
    this.declarationLog = [];
    this.switchLog = [];
    this.rejected = [];
    this.events = [];
    this.ended = false;
    this.onEvent = null;
  }

  emit(event) {
    this.events.push(event);
    if (typeof this.onEvent === 'function') this.onEvent(event);
    return event;
  }

  get mappingSnapshot() {
    const map = {};
    for (const [ch, drum] of [...this.activeMapping.entries()].sort((a, b) => a[0] - b[0])) {
      map[ch] = DRUM_NAME[drum] ?? `?${drum}`;
    }
    return map;
  }

  getState() {
    return {
      bpm: this.streamInfo?.bpm ?? null,
      beatMs: this.streamInfo?.beatMs ?? null,
      sharedNote: this.streamInfo?.sharedNote ?? null,
      epoch: this.committedEpoch,
      mapping: this.mappingSnapshot,
      hits: this.hits.length,
      declarations: this.declarationLog.length,
      switches: this.switchLog.length,
      rejected: this.rejected.length,
      ended: this.ended,
    };
  }

  commitDeclaration(decl, via) {
    const mapping = new Map(decl.mappings.map((m) => [m.channel, m.drum]));
    this.activeMapping = mapping;
    this.committedEpoch = decl.epoch;
    const record = {
      kind: 'declaration-committed',
      epoch: decl.epoch,
      switchId: decl.switchId,
      sharedNote: decl.sharedNote,
      mapping: this.mappingSnapshot,
      via,
      atHitCount: this.hits.length,
    };
    this.declarationLog.push(record);
    return this.emit(record);
  }

  rejectDeclaration(decl, reason) {
    const record = {
      kind: 'declaration-rejected',
      epoch: decl.epoch,
      switchId: decl.switchId,
      mapping: decl.mappings.map((m) => ({ channel: m.channel, drum: DRUM_NAME[m.drum] ?? m.drum })),
      reason,
      atHitCount: this.hits.length,
    };
    this.rejected.push(record);
    this.declarationLog.push({ ...record, kind: 'declaration-rejected' });
    return this.emit(record);
  }

  handleFrame(frame) {
    const out = [];
    const handle = (e) => { out.push(e); return e; };

    switch (frame.type) {
      case FrameType.STREAM_INFO: {
        this.streamInfo = decodeStreamInfo(frame.payload);
        handle(this.emit({ kind: 'stream-info', ...this.streamInfo }));
        break;
      }

      case FrameType.DECLARE: {
        const decl = decodeDeclaration(frame.payload);
        if (decl.epoch <= this.committedEpoch) {
          handle(this.rejectDeclaration(decl, 'stale-epoch'));
          break;
        }
        if (decl.switchId === 0) {
          this.pendingDecls.delete(0);
          handle(this.commitDeclaration(decl, 'initial'));
          break;
        }
        this.pendingDecls.set(decl.switchId, decl);
        handle(this.emit({
          kind: 'declaration-assembled',
          epoch: decl.epoch,
          switchId: decl.switchId,
          mapping: decl.mappings.map((m) => ({ channel: m.channel, drum: DRUM_NAME[m.drum] ?? m.drum })),
          awaiting: this.closedSwitches.has(decl.switchId) ? 'close-seen' : 'switch-close',
        }));
        const close = this.closedSwitches.get(decl.switchId);
        if (close && close.epoch === decl.epoch) {
          this.pendingDecls.delete(decl.switchId);
          handle(this.commitDeclaration(decl, 'close'));
        }
        break;
      }

      case FrameType.SWITCH_OPEN: {
        const marker = decodeSwitchMarker(frame.payload);
        this.openSwitches.set(marker.switchId, marker);
        this.switchLog.push({ phase: 'open', ...marker, atHitCount: this.hits.length });
        handle(this.emit({ kind: 'switch-open', ...marker }));
        break;
      }

      case FrameType.SWITCH_CLOSE: {
        const marker = decodeSwitchMarker(frame.payload);
        this.closedSwitches.set(marker.switchId, marker);
        this.switchLog.push({ phase: 'close', ...marker, atHitCount: this.hits.length });
        handle(this.emit({ kind: 'switch-close', ...marker }));
        const decl = this.pendingDecls.get(marker.switchId);
        if (decl) {
          if (decl.epoch !== marker.epoch) {
            handle(this.emit({ kind: 'switch-mismatch', switchId: marker.switchId, closeEpoch: marker.epoch, declEpoch: decl.epoch }));
          } else if (decl.epoch <= this.committedEpoch) {
            this.pendingDecls.delete(marker.switchId);
            handle(this.rejectDeclaration(decl, 'stale-epoch'));
          } else {
            this.pendingDecls.delete(marker.switchId);
            handle(this.commitDeclaration(decl, 'close'));
          }
        } else {
          handle(this.emit({ kind: 'switch-close-awaiting-declaration', ...marker }));
        }
        break;
      }

      case FrameType.HIT: {
        const raw = decodeHit(frame.payload);
        const drumId = this.activeMapping.get(raw.channel) ?? null;
        const beatMs = this.streamInfo?.beatMs ?? null;
        const hit = {
          ...raw,
          drum: drumId === null ? null : DRUM_NAME[drumId],
          drumId,
          epoch: this.committedEpoch,
          beat: beatMs ? raw.tsMs / beatMs : null,
        };
        this.hits.push(hit);
        handle(this.emit({ kind: 'hit', ...hit }));
        break;
      }

      case FrameType.STREAM_END: {
        const end = decodeStreamEnd(frame.payload);
        this.ended = true;
        handle(this.emit({ kind: 'stream-end', ...end, attributed: this.hits.filter((h) => h.drum).length }));
        break;
      }

      default:
        handle(this.emit({ kind: 'unknown-frame', type: frame.type }));
    }
    return out;
  }

  report() {
    return {
      streamInfo: this.streamInfo,
      finalMapping: this.mappingSnapshot,
      committedEpoch: this.committedEpoch,
      hits: this.hits,
      declarations: this.declarationLog,
      switches: this.switchLog,
      rejected: this.rejected,
      errors: [],
      ended: this.ended,
    };
  }
}

// 便捷：把整段字节一次性送入解析器+引擎。
export function analyzeBytes(bytes) {
  const parser = new FrameParser();
  const engine = new EnsembleEngine();
  const frames = parser.push(bytes);
  for (const frame of frames) engine.handleFrame(frame);
  return { parser, engine, report: engine.report() };
}
