"""在规整像素格上抠出角色：去掉图标、输入框、速度线和噪点。"""
import math
import os
import sys
from collections import deque

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from png import Image  # noqa: E402

NEIGH8 = [(dx, dy) for dy in (-1, 0, 1) for dx in (-1, 0, 1) if (dx, dy) != (0, 0)]
NEIGH4 = [(1, 0), (-1, 0), (0, 1), (0, -1)]


def opaque(c):
    return c[3] >= 128


def dark(c):
    """图标与角色描边共用的深色。"""
    return c[3] >= 128 and c[0] + c[1] + c[2] < 135


def components(cells):
    """把一组格子按 4 邻接拆成连通块，按大小从大到小返回。"""
    remaining = set(cells)
    out = []
    while remaining:
        start = remaining.pop()
        block = {start}
        queue = deque([start])
        while queue:
            x, y = queue.popleft()
            for dx, dy in NEIGH4:
                p = (x + dx, y + dy)
                if p in remaining:
                    remaining.discard(p)
                    block.add(p)
                    queue.append(p)
        out.append(block)
    return sorted(out, key=len, reverse=True)


def near(block, target, distance):
    """block 里是否有格子与 target 的格子相距不超过 distance（切比雪夫距离）。"""
    for x, y in block:
        for dy in range(-distance, distance + 1):
            for dx in range(-distance, distance + 1):
                if (x + dx, y + dy) in target:
                    return True
    return False


def keep_main_and_nearby(img, keep, distance=1):
    """保留最大连通块及其附近的碎块（眼睛、嘴、鞋上的叉），去掉远处的图标、输入框、速度线和噪点。"""
    blocks = components(keep)
    if not blocks:
        return set()
    main = blocks[0]
    out = set(main)
    for block in blocks[1:]:
        if near(block, main, distance):
            out |= block
    return out


def find_dot(img):
    """找图标中心圆点：近似正方形、边长 12–24 格的深色连通块。返回 (cx, cy, x0, y0, x1, y1)。"""
    cells = {(x, y) for y in range(img.height) for x in range(img.width) if dark(img.get(x, y))}
    for block in components(cells):
        xs = [p[0] for p in block]
        ys = [p[1] for p in block]
        x0, x1, y0, y1 = min(xs), max(xs), min(ys), max(ys)
        w, h = x1 - x0 + 1, y1 - y0 + 1
        if 12 <= w <= 24 and 12 <= h <= 24 and abs(w - h) <= 3 and len(block) > 90:
            return (x0 + x1) / 2, (y0 + y1) / 2, x0, y0, x1, y1
    raise RuntimeError('找不到图标圆点')


def ray_cells(center, angle_deg, r_in, r_out, hw, size, grow=0.0):
    """一条圆头短柱覆盖的格子。r_in / r_out 是两端圆心到图标中心的距离。"""
    cx, cy = center
    a = math.radians(angle_deg)
    dx, dy = math.sin(a), -math.cos(a)
    out = set()
    reach = r_out + hw + grow + 1
    for y in range(max(0, int(cy - reach)), min(size[1], int(cy + reach) + 1)):
        for x in range(max(0, int(cx - reach)), min(size[0], int(cx + reach) + 1)):
            px, py = x - cx, y - cy
            t = px * dx + py * dy
            t = min(max(t, r_in), r_out)
            qx, qy = px - t * dx, py - t * dy
            if qx * qx + qy * qy <= (hw + grow) ** 2:
                out.add((x, y))
    return out


def icon_cells(center, dot_box, r_in, r_out, hw, size, angles=(0, 60, 120, 180, 240, 300), grow=0.0):
    """图标（圆点 + 六条短柱）覆盖的格子。"""
    cx, cy, x0, y0, x1, y1 = dot_box
    rx, ry = (x1 - x0 + 1) / 2 + grow, (y1 - y0 + 1) / 2 + grow
    out = set()
    for y in range(max(0, int(cy - ry - 1)), min(size[1], int(cy + ry + 2))):
        for x in range(max(0, int(cx - rx - 1)), min(size[0], int(cx + rx + 2))):
            if ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2 <= 1:
                out.add((x, y))
    for angle in angles:
        out |= ray_cells(center, angle, r_in, r_out, hw, size, grow)
    return out


def strip_icon(img, icon):
    """去掉图标：图标范围内的深色格子算图标，除非它紧贴着角色的非深色格子（那是角色自己的描边）。"""
    size = (img.width, img.height)
    icon_dark = {p for p in icon if dark(img.get(*p))}
    keep = {(x, y) for y in range(img.height) for x in range(img.width) if opaque(img.get(x, y)) and (x, y) not in icon_dark}
    interior = {p for p in keep if not dark(img.get(*p))}
    outline = set()
    for x, y in icon_dark:
        if any((x + dx, y + dy) in interior for dx, dy in NEIGH8):
            outline.add((x, y))
    return keep | outline


def blank(img, remove):
    """返回去掉 remove 这些格子的新图。"""
    out = Image.from_rgba(img.width, img.height, img.buf)
    for x, y in remove:
        out.put(x, y, (0, 0, 0, 0))
    return out


def trimmed(img):
    """裁到不透明格子的包围盒。"""
    box = img.bounds(127)
    if not box:
        return img
    x0, y0, x1, y1 = box
    return img.crop(x0, y0, x1 - x0 + 1, y1 - y0 + 1), (x0, y0)
