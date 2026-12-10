#!/usr/bin/env python3
"""独立“现场实录”生成器：读取鼓手记录，用与 Node 端 audio-synth.mjs
不同的实现（相位积分 + 多段泛音 + 一阶滤波噪声）合成混音 WAV。
验收时由 reference_check.py 只凭音频做 onset/鼓别核对，作为独立对照。"""
import json
import math
import random
import struct
import sys
import wave
from array import array
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
RECORD = ROOT / "data" / "drummer-record.json"
OUT = ROOT / "data" / "live-recording.wav"

SR = 44100
TAIL_MS = 1500

# 与 JS 端不同的另一套音色参数
VOICE = {
    "A": dict(f0=148.0, f1=52.0, glide=0.22, decay=0.62, lp=1100.0,
              partials=((1.0, 1.0), (1.49, 0.28), (2.02, 0.12)), noise_cut=1200.0,
              noise_decay=0.05, gain=0.92),
    "B": dict(f0=300.0, f1=120.0, glide=0.14, decay=0.38, lp=0.0,
              partials=((1.0, 0.85), (2.01, 0.30), (3.02, 0.12)), noise_cut=3600.0,
              noise_decay=0.03, gain=0.8),
}


def render_hit(drum, velocity, seq):
    cfg = VOICE[drum]
    rng = random.Random(9000 + seq * 131)
    vel = max(1, min(127, velocity)) / 127.0
    n = int((cfg["decay"] + 0.06) * SR)
    clip = [0.0] * n
    phases = [0.0] * len(cfg["partials"])
    lp_state = 0.0
    alpha_lp = math.exp(-2 * math.pi * cfg["noise_cut"] / SR)
    for i in range(n):
        t = i / SR
        g = min(1.0, t / cfg["glide"])
        freq = cfg["f1"] + (cfg["f0"] - cfg["f1"]) * (1.0 - g) ** 2.0
        body = 0.0
        for k, (mult, amp) in enumerate(cfg["partials"]):
            phases[k] += 2 * math.pi * freq * mult / SR
            body += amp * math.sin(phases[k])
        env = math.exp(-t / (cfg["decay"] / 3.4))
        body *= env * cfg["gain"] * (0.32 + 0.68 * vel)

        noise = rng.uniform(-1.0, 1.0)
        if cfg["noise_cut"] > 0:
            lp_state += (1.0 - alpha_lp) * (noise - lp_state)
            noise_part = lp_state if drum == "A" else noise - lp_state
        else:
            noise_part = noise
        nenv = math.exp(-t / (cfg["noise_decay"] / 2.4))
        noise_part *= nenv * (0.45 if drum == "A" else 0.6) * (0.4 + 0.6 * vel)

        clip[i] = math.tanh(body + noise_part)
    return clip


def main():
    rec = json.loads(RECORD.read_text(encoding="utf-8"))
    duration_ms = rec["durationMs"] + TAIL_MS
    total = int(duration_ms / 1000 * SR)
    master = [0.0] * total

    for h in rec["hits"]:
        clip = render_hit(h["drum"], h["velocity"], h["seq"])
        start = int(h["tsMs"] / 1000 * SR)
        gain = 0.9 if h["drum"] == "A" else 0.85
        for i, v in enumerate(clip):
            pos = start + i
            if pos >= total:
                break
            master[pos] += v * gain

    peak = max(abs(v) for v in master) or 1.0
    norm = 0.9 / peak if peak > 0.9 else 1.0
    pcm = array("h")
    for v in master:
        s = math.tanh(v * norm)
        pcm.append(int(max(-1.0, min(1.0, s)) * 32767))

    OUT.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(OUT), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(SR)
        wf.writeframes(pcm.tobytes())

    print(f"live recording written: {OUT} ({duration_ms/1000:.1f}s, {len(rec['hits'])} hits, peak={peak:.3f})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
