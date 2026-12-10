#!/usr/bin/env python3
"""独立验收对照器（只依赖标准库）：
1) 解析 data/paper-score.svg 中的 data-seq 打点，与 drummer-record.json 逐锤比对；
2) 对 data/live-recording.wav 做 onset 检测 + 低/高频能量核对，
   验证 90 锤（含同时刻双锤）的时间与鼓别都能从“现场实录”听出来；
3) 对 Node 渲染的 data/tracks/drum-A.wav、drum-B.wav 分别做 onset 匹配，
   验证可单独听的鼓轨只含本鼓归属锤。
结果写入 data/reference-check.json；任一硬失败则退出码 1。"""
import json
import math
import sys
import wave
from array import array
from pathlib import Path
import xml.etree.ElementTree as ET

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
RECORD = DATA / "drummer-record.json"
PAPER = DATA / "paper-score.svg"
LIVE = DATA / "live-recording.wav"
TRACKS = {d: DATA / "tracks" / f"drum-{d}.wav" for d in ("A", "B")}
REPORT = DATA / "reference-check.json"

SVG_NS = "http://www.w3.org/2000/svg"
TIME_TOL_MS = 90.0


def read_wav(path):
    with wave.open(str(path), "rb") as wf:
        nch = wf.getnchannels()
        sw = wf.getsampwidth()
        sr = wf.getframerate()
        raw = wf.readframes(wf.getnframes())
    if sw != 2:
        raise RuntimeError(f"unsupported sample width {sw} in {path}")
    pcm = array("h")
    pcm.frombytes(raw)
    if nch == 2:
        mono = [0.0] * (len(pcm) // 2)
        for i in range(len(mono)):
            mono[i] = (pcm[2 * i] + pcm[2 * i + 1]) / 65536.0
    else:
        mono = [v / 32768.0 for v in pcm]
    return sr, mono


def rms(values):
    if not values:
        return 0.0
    return math.sqrt(sum(v * v for v in values) / len(values))


def band_scores(x, sr, t_ms, win_sec=0.13):
    """返回攻击窗内 低鼓体能量(<700Hz) 与 亮击点能量(>2500Hz)。"""
    start = max(0, int((t_ms / 1000.0 - 0.004) * sr))
    n = int(win_sec * sr)
    end = min(len(x), start + n)
    c_low = math.exp(-2 * math.pi * 700 / sr)
    c_hi = math.exp(-2 * math.pi * 2500 / sr)
    lp700 = 0.0
    lp2500 = 0.0
    low_vals = []
    high_vals = []
    for i in range(start, end):
        v = x[i]
        lp700 += (1 - c_low) * (v - lp700)
        lp2500 += (1 - c_hi) * (v - lp2500)
        low_vals.append(lp700)
        high_vals.append(v - lp2500)
    return rms(low_vals), rms(high_vals)


def band_signal(x, sr, band):
    """返回某鼓别的攻击频段信号：A=低鼓体/低通击点(<~800Hz)，B=高亮击点(>~2200Hz)。"""
    c = math.exp(-2 * math.pi * (800 if band == "low" else 2200) / sr)
    lp = 0.0
    out = [0.0] * len(x)
    for i, v in enumerate(x):
        lp += (1 - c) * (v - lp)
        out[i] = lp if band == "low" else v - lp
    return out


def envelope_diff_peaks(x, sr, band="wide", hop=128, win=256, min_gap_ms=100):
    """在指定频段上计算 RMS 包络的正跳变，贪心 NMS 取攻击峰。
    返回 [(t_ms, score)]，score 为相邻帧 RMS 增量。"""
    sig = x if band == "wide" else band_signal(x, sr, band)
    env = []
    for start in range(0, max(0, len(sig) - win + 1), hop):
        env.append(rms(sig[start:start + win]))
    diff = [0.0] * len(env)
    diff[0] = env[0]
    for i in range(1, len(env)):
        diff[i] = max(0.0, env[i] - env[i - 1])
    max_d = max(diff, default=0.0)
    thr = max(0.004, 0.12 * max_d)
    cand = [(i, diff[i]) for i in range(len(diff)) if diff[i] >= thr]
    cand.sort(key=lambda z: -z[1])
    accepted = []
    for i, s in cand:
        t_ms = i * hop / sr * 1000.0
        if all(abs(t_ms - a[0]) >= min_gap_ms for a in accepted):
            accepted.append((t_ms, s))
    accepted.sort(key=lambda z: z[0])
    return accepted, max_d


def transient_score_at(x, sr, band, t_ms, half_win_ms=70):
    """在期望时标 ±half_win 内取频段包络最大正跳变（逐锤证据）。"""
    peaks, max_d = envelope_diff_peaks(x, sr, band)
    best = 0.0
    for t, s in peaks:
        if abs(t - t_ms) <= half_win_ms:
            best = max(best, s)
    # 直接在细帧上补算窗内最大值，避免 NMS/阈值把证据抹掉
    sig = x if band == "wide" else band_signal(x, sr, band)
    hop, win = 128, 256
    t0 = max(0, int((t_ms / 1000.0 - half_win_ms / 1000.0) * sr))
    t1 = min(len(sig) - win, int((t_ms / 1000.0 + half_win_ms / 1000.0) * sr))
    prev = None
    for start in range(t0, max(t0 + 1, t1), hop):
        e = rms(sig[start:start + win])
        if prev is not None:
            best = max(best, max(0.0, e - prev))
        prev = e
    return best, max_d


def cluster_onsets(onsets, gap_ms=45):
    clusters = []
    for o in sorted(onsets, key=lambda z: z["t_ms"]):
        if clusters and o["t_ms"] - clusters[-1]["t_ms"] <= gap_ms:
            if o["strength"] > clusters[-1]["strength"]:
                clusters[-1] = o
        else:
            clusters.append(dict(o))
    return clusters


def nearest_onset(t_ms, onsets, tol=TIME_TOL_MS):
    best = None
    best_d = tol
    for o in onsets:
        d = abs(o["t_ms"] - t_ms)
        if d <= best_d:
            best_d = d
            best = o
    return best, best_d


def check_paper(rec):
    root = ET.parse(PAPER).getroot()
    circles = root.findall(f".//{{{SVG_NS}}}circle[@data-seq]")
    dots = {}
    for c in circles:
        dots[int(c.get("data-seq"))] = {
            "drum": c.get("data-drum"),
            "beat": float(c.get("data-beat")),
            "ts": int(c.get("data-ts")),
            "channel": int(c.get("data-channel")),
            "epoch": int(c.get("data-epoch")),
        }
    mismatches = []
    for h in rec["hits"]:
        d = dots.get(h["seq"])
        if d is None:
            mismatches.append({"seq": h["seq"], "problem": "missing-dot"})
            continue
        if d["drum"] != h["drum"]:
            mismatches.append({"seq": h["seq"], "problem": "drum", "paper": d["drum"], "record": h["drum"]})
        if abs(d["beat"] - h["beat"]) > 1e-6:
            mismatches.append({"seq": h["seq"], "problem": "beat", "paper": d["beat"], "record": h["beat"]})
        if d["ts"] != h["tsMs"] or d["channel"] != h["channel"] or d["epoch"] != h["mappingEpoch"]:
            mismatches.append({"seq": h["seq"], "problem": "attributes", "paper": d, "record": {
                "ts": h["tsMs"], "channel": h["channel"], "epoch": h["mappingEpoch"]}})
    extra = sorted(set(dots) - {h["seq"] for h in rec["hits"]})
    return {"dots": len(dots), "expected": len(rec["hits"]), "mismatches": mismatches, "extraSeqs": extra,
            "ok": len(dots) == len(rec["hits"]) and not mismatches and not extra}


def check_live(rec):
    sr, x = read_wav(LIVE)
    # 全局宽带 onset 簇只作数量级旁证
    wide_peaks, _ = envelope_diff_peaks(x, sr, 'wide')
    clusters = cluster_onsets([{"t_ms": t, "strength": s} for t, s in wide_peaks])
    tail = x[int((rec["durationMs"] + 800) / 1000 * sr):]
    floor = rms(tail) if tail else 0.0

    # 每面鼓在自己的攻击频段上标定“一锤”的证据门槛（取全局最大跳变的 12%）。
    band_max = {}
    band_thr = {}
    for drum, band in (("A", "low"), ("B", "high")):
        _, max_d = envelope_diff_peaks(x, sr, band)
        band_max[drum] = max_d
        band_thr[drum] = max(0.006, 0.12 * max_d)

    hit_checks = []
    matched = 0
    failures = []
    for h in rec["hits"]:
        band = "low" if h["drum"] == "A" else "high"
        score, _ = transient_score_at(x, sr, band, h["tsMs"])
        el, eh = band_scores(x, sr, h["tsMs"])
        band_ok = score >= band_thr[h["drum"]]
        body_ok = (el > max(0.02, floor * 4 + 0.01)) if h["drum"] == "A" else (eh > max(0.006, floor * 6 + 0.004))
        ok = band_ok and body_ok
        if ok:
            matched += 1
        else:
            failures.append({"seq": h["seq"], "drum": h["drum"], "tsMs": h["tsMs"],
                             "transient": round(score, 5), "thr": round(band_thr[h["drum"]], 5),
                             "lowRms": round(el, 4), "highRms": round(eh, 4), "floor": round(floor, 5)})
        hit_checks.append({"seq": h["seq"], "drum": h["drum"], "ok": ok, "transient": round(score, 5)})
    return {
        "sampleRate": sr,
        "widePeaks": len(wide_peaks),
        "clusters": len(clusters),
        "expectedUniqueTimes": len({h["tsMs"] for h in rec["hits"]}),
        "bandThreshold": {k: round(v, 5) for k, v in band_thr.items()},
        "hitsMatched": matched,
        "totalHits": len(rec["hits"]),
        "floorRms": round(floor, 5),
        "failures": failures,
        "ok": matched == len(rec["hits"]),
    }


def band_diff(x, sr, band, hop=128, win=256):
    sig = x if band == "wide" else band_signal(x, sr, band)
    env = [rms(sig[s:s + win]) for s in range(0, max(0, len(sig) - win + 1), hop)]
    diff = [0.0] * len(env)
    diff[0] = env[0]
    for i in range(1, len(env)):
        diff[i] = max(0.0, env[i] - env[i - 1])
    times = [i * hop / sr * 1000.0 for i in range(len(env))]
    return times, diff


def check_track(drum, rec):
    sr, x = read_wav(TRACKS[drum])
    band = "low" if drum == "A" else "high"
    times, diff = band_diff(x, sr, band)
    expected = [h for h in rec["hits"] if h["drum"] == drum]

    def window_score(t_ms, half=70):
        return max((d for t, d in zip(times, diff) if abs(t - t_ms) <= half), default=0.0)

    scores = [(h, window_score(h["tsMs"])) for h in expected]
    min_score = min((s for _, s in scores), default=0.0)
    # 检测线取本轨最弱真实锤的证据水平：高于它的跳变才可能是“额外的一锤”。
    bar = min_score * 0.8
    cand_idx = [i for i, d in enumerate(diff) if d >= bar]
    cand_idx.sort(key=lambda i: -diff[i])
    candidates = []
    for i in cand_idx:
        t = times[i]
        if all(abs(t - ct) >= 120 for ct, _ in candidates):
            candidates.append((t, diff[i]))
    candidates.sort(key=lambda z: z[0])

    # 候选峰与记录锤一对一就近匹配
    used = set()
    matches = []
    for h, _ in scores:
        best = None
        best_d = TIME_TOL_MS
        for ci, (t, _s) in enumerate(candidates):
            if ci in used:
                continue
            d = abs(t - h["tsMs"])
            if d <= best_d:
                best_d, best = d, ci
        if best is not None:
            used.add(best)
            matches.append({"seq": h["seq"], "distMs": round(best_d, 1)})
    extra = [candidates[ci] for ci in range(len(candidates)) if ci not in used]
    max_dist = max((m["distMs"] for m in matches), default=0)
    ok = (len(matches) == len(expected) and not extra and max_dist <= 60
          and min_score > 0.01)
    return {"drum": drum, "sampleRate": sr, "band": band, "expected": len(expected),
            "candidatePeaks": len(candidates), "matched": len(matches),
            "extraPeaks": len(extra), "extraTimesMs": [round(t, 1) for t, _ in extra][:10],
            "maxDistMs": round(max_dist, 1), "minHitScore": round(min_score, 5),
            "detectBar": round(bar, 5), "ok": ok}


def main():
    rec = json.loads(RECORD.read_text(encoding="utf-8"))
    paper = check_paper(rec)
    live = check_live(rec)
    tracks = {d: check_track(d, rec) for d in ("A", "B")}
    ok = paper["ok"] and live["ok"] and all(t["ok"] for t in tracks.values())
    report = {"ok": ok, "paper": paper, "live": live, "tracks": tracks}
    REPORT.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    print(f"[paper] dots={paper['dots']}/{paper['expected']} mismatches={len(paper['mismatches'])} ok={paper['ok']}")
    if paper["mismatches"][:3]:
        print("  ", json.dumps(paper["mismatches"][:3], ensure_ascii=False))
    print(f"[live ] widePeaks={live['widePeaks']} clusters={live['clusters']} "
          f"expectedUniqueTimes={live['expectedUniqueTimes']} bandMatched={live['hitsMatched']}/{live['totalHits']} ok={live['ok']}")
    for f in live["failures"][:8]:
        print("  FAIL", json.dumps(f, ensure_ascii=False))
    for d, t in tracks.items():
        print(f"[track-{d}] expected={t['expected']} candidates={t['candidatePeaks']} "
              f"matched={t['matched']} extra={t['extraPeaks']} maxDist={t['maxDistMs']}ms "
              f"minScore={t['minHitScore']} bar={t['detectBar']} ok={t['ok']}")
        if t["extraTimesMs"]:
            print("  extra times:", t["extraTimesMs"])
    print("REFERENCE CHECK:", "PASS" if ok else "FAIL", f"-> {REPORT}")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
