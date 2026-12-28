"""按动画统计头部/脚底水平漂移，用于检查"头发左右平移"与锚定稳定性。

用法：python check_motion.py <atlas.json> <atlas.png>
输出：每个动画每一帧的头顶区域中心 x、脚底区域中心 x，以及最大漂移。
判定：头顶中心帧间漂移 > 2px 视为可疑（头发独立平移）；脚底中心漂移 > 1px 视为锚定不稳。
"""
import json
import sys
from pathlib import Path

from PIL import Image

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

HEAD_ROWS = 24
FOOT_ROWS = 6


def opaque_span(crop, y0, y1):
    xs = []
    for y in range(max(0, y0), min(crop.height, y1)):
        for x in range(crop.width):
            if crop.getpixel((x, y))[3] > 0:
                xs.append(x)
    if not xs:
        return None
    return min(xs), max(xs), (min(xs) + max(xs)) / 2


def main(atlas_json, atlas_png):
    meta = json.loads(Path(atlas_json).read_text(encoding="utf-8"))
    image = Image.open(atlas_png).convert("RGBA")
    problems = []
    for name, anim in meta.get("animations", {}).items():
        heads, feet = [], []
        for frame in anim["frames"]:
            s = meta["sprites"][frame]
            crop = image.crop((s["x"], s["y"], s["x"] + s["w"], s["y"] + s["h"]))
            head = opaque_span(crop, 0, HEAD_ROWS)
            foot = opaque_span(crop, crop.height - FOOT_ROWS, crop.height)
            heads.append((frame, head[2] if head else None))
            feet.append((frame, foot[2] if foot else None))
        head_values = [v for _, v in heads if v is not None]
        foot_values = [v for _, v in feet if v is not None]
        head_drift = (max(head_values) - min(head_values)) if head_values else 0
        foot_drift = (max(foot_values) - min(foot_values)) if foot_values else 0
        flag = []
        if head_drift > 2:
            flag.append(f"头部漂移 {head_drift:.1f}px")
        if foot_drift > 1:
            flag.append(f"脚底漂移 {foot_drift:.1f}px")
        if flag:
            problems.append((name, flag, heads, feet))
        print(f"{name:12s} frames={len(anim['frames']):2d} 头顶漂移={head_drift:4.1f}px 脚底漂移={foot_drift:4.1f}px {'⚠ ' + '，'.join(flag) if flag else ''}")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1], sys.argv[2]))
