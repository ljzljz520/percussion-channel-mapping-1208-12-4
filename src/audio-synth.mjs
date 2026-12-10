// 纯函数鼓合成：Node 端渲染分鼓 WAV，浏览器端用同一函数生成 AudioBuffer。
// 鼓 A（低鼓/堂鼓）：低频下滑正弦 + 低通噪声击点，音色暖而沉。
// 鼓 B（高鼓/板鼓）：高频下滑三角波 + 高通噪声击点，音色亮而短。

export const DRUM_SYNTH = Object.freeze({
  A: {
    baseFreq: 158,
    endFreq: 56,
    glideSec: 0.20,
    decaySec: 0.55,
    noiseCutoff: 1400,
    noiseDecaySec: 0.045,
    bodyGain: 0.95,
    noiseGain: 0.5,
  },
  B: {
    baseFreq: 330,
    endFreq: 132,
    glideSec: 0.13,
    decaySec: 0.34,
    noiseCutoff: 3200,
    noiseDecaySec: 0.028,
    bodyGain: 0.8,
    noiseGain: 0.55,
  },
});

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// 单锤波形，返回从 0 时刻开始的 Float32 片段。
export function synthesizeHit(drum, velocity = 100, sampleRate = 44100, seed = 1) {
  const cfg = DRUM_SYNTH[drum] ?? DRUM_SYNTH.A;
  const vel = Math.max(1, Math.min(127, velocity)) / 127;
  const totalSec = cfg.decaySec + 0.05;
  const n = Math.ceil(totalSec * sampleRate);
  const out = new Float32Array(n);
  const rand = mulberry32((seed * 2654435761) >>> 0);

  let phase = 0;
  let lp = 0;
  let hpPrev = 0;
  let hpInPrev = 0;
  // 一阶低通系数（噪声击点用）
  const lpAlpha = 1 - Math.exp(-2 * Math.PI * cfg.noiseCutoff / sampleRate);
  const hpAlpha = 1 - Math.exp(-2 * Math.PI * cfg.noiseCutoff / sampleRate);

  for (let i = 0; i < n; i++) {
    const t = i / sampleRate;
    const glide = Math.min(1, t / cfg.glideSec);
    const freq = cfg.endFreq + (cfg.baseFreq - cfg.endFreq) * Math.pow(1 - glide, 2.2);
    phase += (2 * Math.PI * freq / sampleRate);
    const bodyEnv = Math.exp(-t / (cfg.decaySec / 3.2));
    let body;
    if (drum === 'B') {
      const s = Math.sin(phase);
      body = (2 / Math.PI) * Math.asin(s); // 三角波
      body += 0.25 * Math.sin(phase * 2);
    } else {
      body = Math.sin(phase) + 0.35 * Math.sin(phase * 1.5 + 0.4);
    }
    body *= bodyEnv * cfg.bodyGain * (0.35 + 0.65 * vel);

    const noise = rand() * 2 - 1;
    lp += lpAlpha * (noise - lp);
    const hp = noise - lp; // 近似高通
    void hpPrev; void hpInPrev;
    const noiseEnv = Math.exp(-t / (cfg.noiseDecaySec / 2.2));
    const noisePart = (drum === 'B' ? hp : lp) * noiseEnv * cfg.noiseGain * (0.4 + 0.6 * vel);

    out[i] = Math.tanh(body + noisePart);
  }
  return out;
}

// 把某面鼓的全部敲击铺到一条时间轴上。
export function renderDrumTrack(hits, drum, { sampleRate = 44100, durationMs, seedBase = 7 } = {}) {
  const endMs = durationMs ?? Math.max(0, ...hits.map((h) => h.tsMs)) + 1200;
  const total = Math.ceil((endMs / 1000) * sampleRate);
  const track = new Float32Array(total);
  hits
    .filter((h) => h.drum === drum)
    .sort((a, b) => a.tsMs - b.tsMs || a.seq - b.seq)
    .forEach((h) => {
      const clip = synthesizeHit(drum, h.velocity, sampleRate, h.seq * 1000 + seedBase);
      const start = Math.round((h.tsMs / 1000) * sampleRate);
      for (let i = 0; i < clip.length && start + i < total; i++) {
        track[start + i] += clip[i];
      }
    });
  return normalize(track, 0.9);
}

export function renderMix(hits, { sampleRate = 44100, durationMs } = {}) {
  const endMs = durationMs ?? Math.max(0, ...hits.map((h) => h.tsMs)) + 1200;
  const total = Math.ceil((endMs / 1000) * sampleRate);
  const mix = new Float32Array(total);
  for (const drum of ['A', 'B']) {
    const track = renderDrumTrack(hits, drum, { sampleRate, durationMs: endMs });
    for (let i = 0; i < total; i++) mix[i] += track[i] * 0.85;
  }
  return normalize(mix, 0.92);
}

export function normalize(samples, ceiling = 0.9) {
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = Math.abs(samples[i]);
    if (v > peak) peak = v;
  }
  if (peak > ceiling) {
    const g = ceiling / peak;
    for (let i = 0; i < samples.length; i++) samples[i] *= g;
  }
  return samples;
}

// 16-bit PCM WAV 编码，返回 Uint8Array（浏览器/Node 通用）。
export function encodeWav(samples, sampleRate = 44100) {
  const bytesPerSample = 2;
  const dataLen = samples.length * bytesPerSample;
  const buf = new Uint8Array(44 + dataLen);
  const dv = new DataView(buf.buffer);
  const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) buf[off + i] = s.charCodeAt(i); };
  writeStr(0, 'RIFF');
  dv.setUint32(4, 36 + dataLen, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true); // PCM
  dv.setUint16(22, 1, true); // mono
  dv.setUint32(24, sampleRate, true);
  dv.setUint32(28, sampleRate * bytesPerSample, true);
  dv.setUint16(32, bytesPerSample, true);
  dv.setUint16(34, 16, true);
  writeStr(36, 'data');
  dv.setUint32(40, dataLen, true);
  let o = 44;
  for (let i = 0; i < samples.length; i++, o += 2) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    dv.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return buf;
}
