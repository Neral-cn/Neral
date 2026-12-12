"""把参考图里不规则大小的像素块，重采样成规整的 1 像素 = 1 像素精灵。

参考图是 AI 生成的像素画，像素块大小在 5–8 px 之间浮动，没有严格的全局网格。
这里先在候选间距与相位里找「按中心取样再放大回去」误差最小的一组，再用众数取样输出。
"""
import os
import sys
from collections import Counter

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from png import Image  # noqa: E402


def cells(length, pitch, phase):
    """把 [0, length) 切成若干格，返回每格 [start, end)。"""
    out = []
    i = 0
    while True:
        a = int(round(phase + i * pitch))
        b = int(round(phase + (i + 1) * pitch))
        if a >= length:
            break
        out.append((max(a, 0), min(b, length)))
        i += 1
    return out


def edge_counts(px, horizontal, threshold=60):
    """每一列（或每一行）上颜色突变的次数，只统计两个像素都不透明的位置。"""
    w, h, buf = px.width, px.height, px.buf
    counts = [0] * ((w if horizontal else h) + 1)
    if horizontal:
        for y in range(h):
            base = y * w * 4
            for x in range(1, w):
                i = base + x * 4
                j = i - 4
                if buf[i + 3] > 128 and buf[j + 3] > 128 and abs(buf[i] - buf[j]) + abs(buf[i + 1] - buf[j + 1]) + abs(buf[i + 2] - buf[j + 2]) > threshold:
                    counts[x] += 1
    else:
        for y in range(1, h):
            base = y * w * 4
            up = base - w * 4
            for x in range(w):
                i = base + x * 4
                j = up + x * 4
                if buf[i + 3] > 128 and buf[j + 3] > 128 and abs(buf[i] - buf[j]) + abs(buf[i + 1] - buf[j + 1]) + abs(buf[i + 2] - buf[j + 2]) > threshold:
                    counts[y] += 1
    return counts


def fit_axis(counts, lo=5.8, hi=7.8, step=0.02, phases=8, tolerance=1):
    """找让最多边缘落在格线上、同时格线最少的间距与相位。

    得分 = 落在格线 ±tolerance 内的边缘占比 − 格线占整条轴的比例。
    间距越小格线越密，第一项趋于 1 但第二项也趋于 1；间距过大会漏掉边缘。
    """
    length = len(counts) - 1
    total = sum(counts)
    best = (-1, 0, 0)
    pitches = [lo + k * step for k in range(int(round((hi - lo) / step)) + 1)]
    for pitch in pitches:
        for k in range(phases):
            phase = pitch * k / phases
            lines = set()
            i = 0
            while True:
                b = int(round(phase + i * pitch))
                if b >= length:
                    break
                for d in range(-tolerance, tolerance + 1):
                    lines.add(b + d)
                i += 1
            matched = sum(counts[x] for x in lines if 0 <= x < length)
            score = matched / total - i / length
            if score > best[0]:
                best = (score, pitch, phase)
    return best


def fit_grid(img, box):
    """返回 (pitch_x, phase_x, pitch_y, phase_y)。"""
    x0, y0, x1, y1 = box
    px = img.crop(x0, y0, x1 - x0, y1 - y0)
    sx, fx, phx = fit_axis(edge_counts(px, True))
    sy, fy, phy = fit_axis(edge_counts(px, False))
    print(f'   fit score x={sx:.3f} y={sy:.3f}')
    return fx, phx, fy, phy


def downsample(img, box, fx, phx, fy, phy, quant=16, alpha_cut=128):
    """众数取样：每个格子里出现最多的量化颜色胜出，再取该颜色像素的平均值。"""
    x0, y0, x1, y1 = box
    xs = cells(x1 - x0, fx, phx)
    ys = cells(y1 - y0, fy, phy)
    out = Image(len(xs), len(ys))
    buf = img.buf
    w = img.width
    for cy, (ya, yb) in enumerate(ys):
        for cx, (xa, xb) in enumerate(xs):
            buckets = Counter()
            sums = {}
            for y in range(y0 + ya, y0 + yb):
                base = (y * w + x0 + xa) * 4
                for x in range(xb - xa):
                    i = base + x * 4
                    if buf[i + 3] > alpha_cut:
                        key = (buf[i] // quant, buf[i + 1] // quant, buf[i + 2] // quant)
                        buckets[key] += 1
                        acc = sums.get(key)
                        if acc is None:
                            sums[key] = [buf[i], buf[i + 1], buf[i + 2], 1]
                        else:
                            acc[0] += buf[i]
                            acc[1] += buf[i + 1]
                            acc[2] += buf[i + 2]
                            acc[3] += 1
            if buckets:
                key = buckets.most_common(1)[0][0]
                acc = sums[key]
                out.put(cx, cy, (acc[0] // acc[3], acc[1] // acc[3], acc[2] // acc[3], 255))
    return out


if __name__ == '__main__':
    src, x0, y0, x1, y1, out_path, scale = sys.argv[1:8]
    img = Image.load(src)
    box = (int(x0), int(y0), int(x1), int(y1))
    fx, phx, fy, phy = fit_grid(img, box)
    print(f'pitch x={fx:.2f} phase x={phx:.2f} | pitch y={fy:.2f} phase y={phy:.2f}')
    small = downsample(img, box, fx, phx, fy, phy)
    print('size', small.width, small.height)
    small.save(out_path.replace('.png', '_native.png'))
    small.scaled(int(scale), background=(120, 120, 120, 255)).save(out_path)
