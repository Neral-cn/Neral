"""测量每张参考图的像素网格（间距与相位），并列出深色连通块，用来定位图标圆点。

用法: gridfit.py <参考图目录>
"""
import cmath
import math
import os
import sys
from collections import deque

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from png import Image  # noqa: E402


def edge_profiles(img):
    """返回 (列方向边缘强度, 行方向边缘强度)：相邻两个不透明像素颜色突变的位置。"""
    w, h, buf = img.width, img.height, img.buf
    cols = [0] * (w + 1)
    rows = [0] * (h + 1)
    for y in range(h):
        base = y * w * 4
        for x in range(1, w):
            i = base + x * 4
            j = i - 4
            if buf[i + 3] > 128 and buf[j + 3] > 128:
                if abs(buf[i] - buf[j]) + abs(buf[i + 1] - buf[j + 1]) + abs(buf[i + 2] - buf[j + 2]) > 30:
                    cols[x] += 1
    for y in range(1, h):
        base = y * w * 4
        up = base - w * 4
        for x in range(w):
            i = base + x * 4
            j = up + x * 4
            if buf[i + 3] > 128 and buf[j + 3] > 128:
                if abs(buf[i] - buf[j]) + abs(buf[i + 1] - buf[j + 1]) + abs(buf[i + 2] - buf[j + 2]) > 30:
                    rows[y] += 1
    return cols, rows


def fit(profile, lo=5.0, hi=9.0, step=0.005):
    """在候选间距里找让边缘最集中在一组等距线上的间距，返回 (pitch, phase, score)。"""
    best = (0, 0, -1)
    total = sum(profile)
    for k in range(int((hi - lo) / step) + 1):
        p = lo + k * step
        acc = 0j
        for x, v in enumerate(profile):
            if v:
                acc += v * cmath.exp(-2j * math.pi * x / p)
        score = abs(acc) / total
        if score > best[2]:
            best = (p, (cmath.phase(acc) / (2 * math.pi)) * p % p, score)
    return best


def dark_components(img, dark, tol=10, min_area=400):
    """找出与 dark 颜色接近的连通块，返回 [(area, x0, y0, x1, y1)]。"""
    w, h, buf = img.width, img.height, img.buf
    seen = bytearray(w * h)

    def is_dark(i):
        return buf[i + 3] > 128 and abs(buf[i] - dark[0]) <= tol and abs(buf[i + 1] - dark[1]) <= tol and abs(buf[i + 2] - dark[2]) <= tol

    out = []
    for y in range(h):
        for x in range(w):
            if seen[y * w + x] or not is_dark((y * w + x) * 4):
                continue
            q = deque([(x, y)])
            seen[y * w + x] = 1
            area = 0
            x0 = x1 = x
            y0 = y1 = y
            while q:
                cx, cy = q.popleft()
                area += 1
                x0 = min(x0, cx)
                x1 = max(x1, cx)
                y0 = min(y0, cy)
                y1 = max(y1, cy)
                for nx, ny in ((cx + 1, cy), (cx - 1, cy), (cx, cy + 1), (cx, cy - 1)):
                    if 0 <= nx < w and 0 <= ny < h and not seen[ny * w + nx] and is_dark((ny * w + nx) * 4):
                        seen[ny * w + nx] = 1
                        q.append((nx, ny))
            if area >= min_area:
                out.append((area, x0, y0, x1, y1))
    return sorted(out, reverse=True)


def main(ref_dir):
    for name in sorted(os.listdir(ref_dir)):
        if not name.lower().endswith('.png'):
            continue
        img = Image.load(os.path.join(ref_dir, name))
        cols, rows = edge_profiles(img)
        px, phx, sx = fit(cols)
        py, phy, sy = fit(rows)
        print(f'== {name}: pitch x={px:.3f} phase x={phx:.2f} ({sx:.2f}) | pitch y={py:.3f} phase y={phy:.2f} ({sy:.2f})')
        dark = (34, 26, 38)
        for area, x0, y0, x1, y1 in dark_components(img, dark)[:10]:
            print(f'   dark area={area:6d} bbox=({x0},{y0})-({x1},{y1}) size={x1 - x0 + 1}x{y1 - y0 + 1}')


if __name__ == '__main__':
    main(sys.argv[1])
