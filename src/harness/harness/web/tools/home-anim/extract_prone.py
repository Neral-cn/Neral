"""把「趴在工具箱顶部」参考图重采样成规整像素格（1 像素 = 1 像素）。

参考图的像素块大小在 9–12 px 之间浮动，没有严格的全局网格。这里对行、列各做一次动态规划：
在「格线落在颜色突变处」和「格宽接近平均块宽」之间取平衡，得到一组不等距的格线，
再对每个格子取众数颜色。之后由 build_atlas.py 负责抠出角色。

用法: python -I tools/home-anim/extract_prone.py <参考图> <输出 native png>
"""
import os
import sys
from collections import Counter

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from pixelate import edge_counts  # noqa: E402
from png import Image  # noqa: E402


def grid_lines(counts, length, target=10.5, low=8, high=13, weight=3.0):
    """动态规划找格线：得分 = 格线处的颜色突变数 − weight × (格宽 − target)²。"""
    best = [float('-inf')] * (length + 1)
    back = [0] * (length + 1)
    best[0] = 0.0
    for x in range(low, length + 1):
        for step in range(low, high + 1):
            prev = x - step
            if prev < 0 or best[prev] == float('-inf'):
                continue
            score = best[prev] + counts[x] - weight * (step - target) ** 2
            if score > best[x]:
                best[x] = score
                back[x] = prev
    lines = [length]
    while lines[-1] > 0:
        lines.append(back[lines[-1]])
    return lines[::-1]


def pixelate(img, target=10.5):
    box = (40, 40, img.width - 40, img.height - 40)
    px = img.crop(box[0], box[1], box[2] - box[0], box[3] - box[1])
    xs = grid_lines(edge_counts(px, True), px.width, target)
    ys = grid_lines(edge_counts(px, False), px.height, target)
    out = Image(len(xs) - 1, len(ys) - 1)
    buf, w = img.buf, img.width
    for cy in range(len(ys) - 1):
        for cx in range(len(xs) - 1):
            buckets = Counter()
            sums = {}
            for y in range(box[1] + ys[cy], box[1] + ys[cy + 1]):
                base = (y * w + box[0] + xs[cx]) * 4
                for x in range(xs[cx + 1] - xs[cx]):
                    i = base + x * 4
                    if buf[i + 3] > 128:
                        key = (buf[i] // 16, buf[i + 1] // 16, buf[i + 2] // 16)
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
                acc = sums[buckets.most_common(1)[0][0]]
                out.put(cx, cy, (acc[0] // acc[3], acc[1] // acc[3], acc[2] // acc[3], 255))
    widths = Counter(xs[i + 1] - xs[i] for i in range(len(xs) - 1))
    heights = Counter(ys[i + 1] - ys[i] for i in range(len(ys) - 1))
    print('cells', out.width, out.height, '| widths', sorted(widths.items()), '| heights', sorted(heights.items()))
    return out


# 弹窗的外框（规整像素格里的坐标）：上沿是第 57 行，左沿是第 22 列。
PANEL_TOP = 57
PANEL_LEFT = 22
# 两只手搭在弹窗上沿之外的部分：每只手在弹窗外框以下占的格子 [x0, x1] × [y0, y1]。
HAND_SPANS = [
    (27, 33, 59, 60),
    (48, 58, 59, 61),
]


def cut_character(native):
    """从整张图里抠出角色：弹窗上沿以上的全部，加上两只手搭过上沿的部分。

    返回 (精灵, 精灵左上角在整张图里的位置)。
    """
    out = Image(native.width, native.height)
    for y in range(PANEL_TOP):
        for x in range(native.width):
            c = native.get(x, y)
            if c[3]:
                out.put(x, y, c)
    # 身体贴着上沿的那一行：外套和腿的底边（与弹窗上沿重合）。
    for x in range(PANEL_LEFT + 43, native.width):
        c = native.get(x, PANEL_TOP)
        if c[3]:
            out.put(x, PANEL_TOP, c)
    # 上沿两行里属于手的格子：两只手之间的那一段上沿不要。
    for x0, x1, y0, y1 in HAND_SPANS:
        for y in range(PANEL_TOP, PANEL_TOP + 2):
            for x in range(x0 - 4, x1 + 1):
                c = native.get(x, y)
                if c[3]:
                    out.put(x, y, c)
        for y in range(y0, y1 + 1):
            for x in range(x0, x1 + 1):
                c = native.get(x, y)
                if c[3]:
                    out.put(x, y, c)
    xs = [x for y in range(out.height) for x in range(out.width) if out.get(x, y)[3]]
    ys = [y for y in range(out.height) for x in range(out.width) if out.get(x, y)[3]]
    x0, x1, y0, y1 = min(xs), max(xs) + 1, min(ys), max(ys) + 1
    return out.crop(x0, y0, x1 - x0, y1 - y0), (x0, y0)


if __name__ == '__main__':
    src, dst = sys.argv[1], sys.argv[2]
    native = pixelate(Image.load(src))
    native.save(dst)
    sprite, (x0, y0) = cut_character(native)
    sprite.save(os.path.join(os.path.dirname(dst), '..', 'sprites', '趴在工具箱顶部.png'))
    print('sprite', sprite.width, sprite.height, 'origin', (x0, y0), 'anchor', (PANEL_LEFT - x0, PANEL_TOP - y0))
