#!/usr/bin/env python3
"""独立纸谱制图：只读取鼓手记录 data/drummer-record.json，
用与流解析完全不同的代码路径生成带打点的纸谱 SVG。
每个圆点带 data-seq/data-drum/data-beat，供 reference_check.py 反向核对。"""
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
RECORD = ROOT / "data" / "drummer-record.json"
OUT = ROOT / "data" / "paper-score.svg"

COLOR = {"A": "#e85d4a", "B": "#2fb6c9"}
DARK = "#1f2733"
GRID = "#d8dee9"
BAR = "#9aa7b8"
AMBER = "#d99a2b"

MARGIN_L = 132
MARGIN_R = 48
TOP = 170
LANE_H = 190
LANE_GAP = 70
PPB = 24  # 每拍像素
TOTAL_BEATS = 72
PLOT_W = TOTAL_BEATS * PPB
W = MARGIN_L + PLOT_W + MARGIN_R
H = TOP + 2 * LANE_H + LANE_GAP + 156
TRAP_BAND_Y = TOP + 2 * LANE_H + LANE_GAP + 30  # 650，两鼓道下方注释带


def esc(s):
    return (str(s).replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;"))


def main():
    rec = json.loads(RECORD.read_text(encoding="utf-8"))
    beat_ms = rec["beatMs"]
    parts = []
    parts.append(
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}" viewBox="0 0 {W} {H}" '
        f'font-family="Noto Sans CJK SC, WenQuanYi Zen Hei, Microsoft YaHei, PingFang SC, sans-serif">'
    )
    parts.append(f'<rect width="{W}" height="{H}" fill="#fbf7ef"/>')

    parts.append(f'<text x="{MARGIN_L}" y="46" font-size="30" font-weight="700" fill="{DARK}">合奏台 · 纸谱打点（鼓手记录独立制图）</text>')
    parts.append(
        f'<text x="{MARGIN_L}" y="78" font-size="16" fill="#51606f">'
        f'BPM {rec["bpm"]}　拍格 = 四分音符 {beat_ms:g} ms　共用音号 {rec["sharedNote"]}　'
        f'共 {rec["totalHits"]} 锤 / {len(rec["switches"])} 次换鼓切换</text>'
    )
    # 图例（与标题同行右侧）
    lx = W - 330
    for i, d in enumerate(("A", "B")):
        x = lx + i * 150
        parts.append(f'<circle cx="{x}" cy="40" r="10" fill="{COLOR[d]}" stroke="#fff" stroke-width="2"/>')
        parts.append(f'<text x="{x + 16}" y="46" font-size="17" fill="{DARK}">鼓 {d}</text>')

    lane_y = {"A": TOP + LANE_H // 2, "B": TOP + LANE_H + LANE_GAP + LANE_H // 2}

    # 切换边界竖线与标记（顶部独立标记行，避免与副标题/小节号重叠）
    for sw in rec["switches"]:
        x = MARGIN_L + sw["atBeat"] * PPB
        parts.append(
            f'<line x1="{x}" y1="{TOP - 48}" x2="{x}" y2="{TOP + 2 * LANE_H + LANE_GAP + 18}" '
            f'stroke="{AMBER}" stroke-width="1.6" stroke-dasharray="6 5" opacity="0.85"/>'
        )
        parts.append(
            f'<polygon points="{x},{TOP - 66} {x - 9},{TOP - 48} {x + 9},{TOP - 48}" fill="{AMBER}"/>'
        )
        parts.append(
            f'<text x="{x}" y="{TOP - 72}" font-size="13" font-weight="700" fill="#8a5d12" text-anchor="middle">'
            f'S{sw["switchId"]}</text>'
        )

    # 拍网格 + 拍号
    for b in range(TOTAL_BEATS + 1):
        x = MARGIN_L + b * PPB
        is_bar = b % 4 == 0
        parts.append(
            f'<line x1="{x}" y1="{TOP - 22}" x2="{x}" y2="{TOP + 2 * LANE_H + LANE_GAP + 14}" '
            f'stroke="{BAR if is_bar else GRID}" stroke-width="{1.4 if is_bar else 0.7}" '
            + ("" if is_bar else ' opacity="0.7"') + "/>"
        )
        if is_bar and b < TOTAL_BEATS:
            parts.append(
                f'<text x="{x + 3}" y="{TOP - 30}" font-size="12" fill="#6b7888">第 {b // 4 + 1} 小节</text>'
            )
    # 半拍细线
    for b2 in range(TOTAL_BEATS * 2 + 1):
        if b2 % 2 == 0:
            continue
        x = MARGIN_L + (b2 / 2) * PPB
        parts.append(
            f'<line x1="{x}" y1="{TOP}" x2="{x}" y2="{TOP + 2 * LANE_H + LANE_GAP}" '
            f'stroke="#e7ebf1" stroke-width="0.6"/>'
        )

    # 两条鼓道
    for d in ("A", "B"):
        y0 = TOP if d == "A" else TOP + LANE_H + LANE_GAP
        cy = lane_y[d]
        parts.append(
            f'<rect x="{MARGIN_L}" y="{y0}" width="{PLOT_W}" height="{LANE_H}" rx="14" '
            f'fill="#ffffff" stroke="{GRID}" stroke-width="1.5"/>'
        )
        parts.append(
            f'<rect x="{MARGIN_L}" y="{y0}" width="10" height="{LANE_H}" rx="5" fill="{COLOR[d]}"/>'
        )
        parts.append(
            f'<text x="{MARGIN_L - 18}" y="{cy - 6}" font-size="26" font-weight="700" fill="{COLOR[d]}" text-anchor="end">鼓 {d}</text>'
        )
        parts.append(
            f'<text x="{MARGIN_L - 18}" y="{cy + 22}" font-size="13" fill="#6b7888" text-anchor="end">实体鼓道</text>'
        )

    # 双锤陷阱连线与高亮（底部独立注释带，宽度按整句文案预留）
    trap = rec["trap"]
    xt = MARGIN_L + trap["atBeat"] * PPB
    band_w = 1240
    band_x = (W - band_w) // 2
    parts.append(
        f'<rect x="{band_x}" y="{TRAP_BAND_Y}" width="{band_w}" height="46" rx="10" '
        f'fill="#fff4e0" stroke="{AMBER}" stroke-width="1.6"/>'
    )
    parts.append(
        f'<text x="{W // 2}" y="{TRAP_BAND_Y + 30}" font-size="17" font-weight="700" '
        f'fill="#8a5d12" text-anchor="middle">'
        f'双锤陷阱 #{trap["oldSeq"]}(旧映射→鼓{trap["oldDrum"]}) 与 #{trap["newSeq"]}(新映射→鼓{trap["newDrum"]}) '
        f'同时标 {trap["atMs"]}ms / 音号 {trap["note"]} / 通道 {trap["channel"]} —— 同刻同音同通道，按闭合前后生效映射分鼓'
        f'</text>'
    )
    # 从 S4 陷阱位置向注释带引一条细指示线
    parts.append(
        f'<line x1="{xt}" y1="{TOP + 2 * LANE_H + LANE_GAP + 20}" x2="{xt}" y2="{TRAP_BAND_Y}" '
        f'stroke="{AMBER}" stroke-width="1.2" stroke-dasharray="3 4" opacity="0.9"/>'
    )

    # 打点
    for h in rec["hits"]:
        d = h["drum"]
        x = MARGIN_L + h["beat"] * PPB
        y = lane_y[d] + (h["seq"] % 3 - 1) * 10  # 同刻双锤在不同鼓道，无需错开；微小抖动仅为可读性
        r = 7 + (h["velocity"] / 127) * 5
        highlight = h["seq"] in (trap["oldSeq"], trap["newSeq"])
        if highlight:
            parts.append(
                f'<circle cx="{x}" cy="{y}" r="{r + 7}" fill="none" stroke="{AMBER}" stroke-width="2.5"/>'
            )
        parts.append(
            f'<circle class="dot" data-seq="{h["seq"]}" data-drum="{d}" data-beat="{h["beat"]}" '
            f'data-ts="{h["tsMs"]}" data-channel="{h["channel"]}" data-epoch="{h["mappingEpoch"]}" '
            f'cx="{x:.2f}" cy="{y:.2f}" r="{r:.2f}" fill="{COLOR[d]}" stroke="#ffffff" stroke-width="1.6">'
            f'<title>#{h["seq"]} 鼓{d} {h["tsMs"]}ms 音{h["note"]} 通道{h["channel"]} 力度{h["velocity"]} E{h["mappingEpoch"]}</title>'
            f'</circle>'
        )

    # 页脚
    parts.append(
        f'<text x="{MARGIN_L}" y="{H - 24}" font-size="13" fill="#7a8796">'
        f'对照方式：reference_check.py 解析本 SVG 全部 data-seq 打点并与 drummer-record.json 逐锤比对；'
        f'现场实录 live-recording.wav 由独立 Python 合成路径生成。</text>'
    )
    parts.append("</svg>")

    OUT.write_text("\n".join(parts), encoding="utf-8")
    dots = len(rec["hits"])
    print(f"paper score written: {OUT} ({W}x{H}, {dots} dots)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
