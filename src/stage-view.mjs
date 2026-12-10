// 鼓面显示模型：与 DOM 无关的纯状态。浏览器用它驱动 SVG 涟漪，
// 验收用它在 Node 里测量“调度时刻 -> 画面状态更新”的滞后。

export const HEAD_RADIUS = 88; // viewBox 200x200 中鼓面半径
export const HEAD_CENTER = 100;

// 由敲击序号确定性地把落点散布到鼓面各处（不依赖任何外部随机状态）。
export function impactPosition(seq) {
  const angle = (seq * 2.399963229728653) % (Math.PI * 2); // 黄金角
  const radius = 20 + ((seq * 13) % 58); // 20..77，落在鼓面内
  return {
    x: HEAD_CENTER + radius * Math.cos(angle),
    y: HEAD_CENTER + radius * Math.sin(angle),
    radius,
    angle,
  };
}

export function beatCellMs(bpm) {
  return 60000 / bpm; // 一个拍格 = 一个四分音符
}

export function createStageView({ rippleTtlMs = 720 } = {}) {
  const heads = {
    A: { hits: 0, flashes: [], last: null },
    B: { hits: 0, flashes: [], last: null },
  };
  let totalFlashes = 0;

  function applyHit(hit, nowMs) {
    const drum = hit.drum;
    if (drum !== 'A' && drum !== 'B') return null;
    const pos = impactPosition(hit.seq);
    const flash = {
      id: `${hit.seq}-${hit.tsMs}`,
      seq: hit.seq,
      tsMs: hit.tsMs,
      drum,
      velocity: hit.velocity,
      epoch: hit.epoch,
      ...pos,
      bornAt: nowMs,
      ttl: rippleTtlMs,
      rippleRadius: 10 + (hit.velocity / 127) * 26,
    };
    const head = heads[drum];
    head.hits += 1;
    head.last = flash;
    head.flashes.push(flash);
    if (head.flashes.length > 24) head.flashes.shift();
    totalFlashes += 1;
    return flash;
  }

  function expire(nowMs) {
    let removed = 0;
    for (const drum of ['A', 'B']) {
      const before = heads[drum].flashes.length;
      heads[drum].flashes = heads[drum].flashes.filter((f) => nowMs - f.bornAt < f.ttl);
      removed += before - heads[drum].flashes.length;
    }
    return removed;
  }

  return { heads, applyHit, expire, get totalFlashes() { return totalFlashes; } };
}

// 时间线调度器：按事件 tsMs 与播放速度，用前瞻定时器分派视觉/音频回调，
// 并记录每次分派相对计划时刻的滞后（毫秒）。定时器与时钟可注入，便于测试。
export class TimelineScheduler {
  constructor(events, {
    now = () => performance.now(),
    // 箭头包装固定 globalThis 接收者：浏览器里 window.setTimeout 是 WebIDL
    // 品牌函数，若以 this.setTimer(...) 形式调用会抛 Illegal invocation。
    setTimeout: setTimer = (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimeout: clearTimer = (id) => globalThis.clearTimeout(id),
    onDispatch = () => {}, tickMs = 20, lookaheadMs = 140,
  } = {}) {
    this.events = [...events].sort((a, b) => a.tsMs - b.tsMs || a.seq - b.seq);
    this.now = now;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.onDispatch = onDispatch;
    this.tickMs = tickMs;
    this.lookaheadMs = lookaheadMs;
    this.tickTimer = null;
    this.pending = new Set();
    this.playing = false;
    this.speed = 1;
    this.startWall = 0;
    this.startTimelineMs = 0;
    this.cursor = 0;
    this.lagSamples = [];
    this.maxLagMs = 0;
    this.lastLagMs = 0;
    this.onEnd = null;
  }

  get timelineNowMs() {
    return this.startTimelineMs + (this.now() - this.startWall) * this.speed;
  }

  _later(fn, delay) {
    const id = this.setTimer(() => {
      this.pending.delete(id);
      fn();
    }, delay);
    this.pending.add(id);
    return id;
  }

  play({ speed = 1, fromMs = 0, onEnd = null } = {}) {
    this.stop();
    if (onEnd) this.onEnd = onEnd;
    this.speed = speed;
    this.startTimelineMs = fromMs;
    this.startWall = this.now();
    this.cursor = this.events.findIndex((e) => e.tsMs >= fromMs - 1e-6);
    if (this.cursor < 0) this.cursor = this.events.length;
    this.playing = true;
    this.lagSamples = [];
    this.maxLagMs = 0;
    this.lastLagMs = 0;
    this._tick();
    return this;
  }

  stop() {
    this.playing = false;
    if (this.tickTimer !== null) { this.clearTimer(this.tickTimer); this.tickTimer = null; }
    for (const id of this.pending) this.clearTimer(id);
    this.pending.clear();
  }

  _scheduleOne(event) {
    const scheduledWall = this.startWall + (event.tsMs - this.startTimelineMs) / this.speed;
    const delay = Math.max(0, scheduledWall - this.now());
    this._later(() => {
      if (!this.playing) return;
      const firedWall = this.now();
      const lag = Math.max(0, firedWall - scheduledWall);
      this.lastLagMs = lag;
      if (lag > this.maxLagMs) this.maxLagMs = lag;
      this.lagSamples.push(lag);
      this.onDispatch(event, { scheduledWall, firedWall, lagMs: lag });
    }, delay);
  }

  _tick() {
    if (!this.playing) return;
    const tl = this.timelineNowMs;
    const horizon = tl + this.lookaheadMs / this.speed;
    while (this.cursor < this.events.length && this.events[this.cursor].tsMs <= horizon) {
      const e = this.events[this.cursor++];
      if (e.tsMs >= this.startTimelineMs - 1e-6) this._scheduleOne(e);
    }
    if (this.cursor >= this.events.length) {
      const last = this.events[this.events.length - 1];
      const endDelay = last ? Math.max(0, (last.tsMs - this.startTimelineMs) / this.speed + 250 - (this.now() - this.startWall)) : 0;
      this._later(() => {
        if (!this.playing) return;
        this.playing = false;
        if (this.onEnd) this.onEnd({ maxLagMs: this.maxLagMs, samples: this.lagSamples.length });
      }, endDelay);
      return; // 不再续 tick
    }
    this.tickTimer = this.setTimer(() => this._tick(), this.tickMs);
  }
}
