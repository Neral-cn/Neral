"""抠出其余五个姿势：失去支撑、空中下坠、落到对话框、被吸入、出来后出现。"""
import os
import sys
from collections import deque

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from png import Image  # noqa: E402
from sprites import (NEIGH4, NEIGH8, blank, components, dark, find_dot, icon_cells, keep_main_and_nearby, opaque, strip_icon, trimmed)  # noqa: E402


def opaque_cells(img):
    return {(x, y) for y in range(img.height) for x in range(img.width) if opaque(img.get(x, y))}


def extract_free(img):
    """角色与图标、输入框都不接触：按图标形状去掉图标，再保留最大连通块。"""
    dot = find_dot(img)
    cx, cy, x0, y0, x1, y1 = dot
    radius = (x1 - x0 + 1) / 2
    # 这三张里图标已经横转 90°：六条短柱在 30°、90°……而不是 0°、60°……。
    icon = icon_cells((cx, cy), dot, radius * (33 / 14), radius * 5.5, radius * 0.82, (img.width, img.height), angles=(30, 90, 150, 210, 270, 330), grow=2.2)
    keep = keep_main_and_nearby(img, strip_icon(img, icon))
    return keep, dot


def is_fill(c):
    """输入框的填充色：偏中性的暖白。外套和鞋面的米色更黄，不算填充。"""
    return opaque(c) and min(c[:3]) >= 222 and c[1] >= 224 and c[0] - c[2] <= 18


def extract_land(img):
    """角色坐在输入框上沿：去掉输入框的填充和边框，再保留最大连通块。"""
    all_cells = opaque_cells(img)
    dark_count = [sum(1 for x in range(img.width) if dark(img.get(x, y))) for y in range(img.height)]
    light_count = [sum(1 for x in range(img.width) if opaque(img.get(x, y)) and not dark(img.get(x, y))) for y in range(img.height)]
    # 上边框：深色格子超过三成宽，并且往下几行是铺满整行的浅色填充（排除图标的横向短柱）。
    top = next(y for y in range(img.height // 2, img.height) if dark_count[y] > img.width * 0.3 and light_count[y + 4] > img.width * 0.5)
    bottom = next(y for y in range(top + 3, img.height) if dark_count[y] > img.width * 0.3)
    inside = {p for p in all_cells if top < p[1] < bottom}
    # 鞋面的白色和填充同色，靠描边隔开：从填充区出发，只沿填充色的格子灌水。
    # 灌到的都算输入框；灌不到的（鞋里的白色、填充里的噪点）再按下面的规则筛。
    # 角色的腿和鞋从上边框一直挡到下边框，把填充隔成左右两半，所以从最左和最右各灌一次。
    right = max(x for x, _ in inside)
    seeds = [
        next(p for p in sorted(inside) if is_fill(img.get(*p))),
        next(p for p in sorted(inside) if is_fill(img.get(*p)) and p[0] >= right - 4),
    ]
    fill = set(seeds)
    queue = deque(seeds)
    while queue:
        x, y = queue.popleft()
        for dx, dy in NEIGH4:
            p = (x + dx, y + dy)
            if p in inside and p not in fill and is_fill(img.get(*p)):
                fill.add(p)
                queue.append(p)
    # 紧贴上边框的那一行里，被鞋顶隔开的几小格填充也算输入框。
    fill |= {p for p in inside if p[1] == top + 1 and is_fill(img.get(*p))}
    # 填充区里偶尔有一两格偏黄的噪点：浅色、面积小、且贴着已灌到的填充区的，算输入框。
    light = {p for p in inside - fill if min(img.get(*p)[:3]) >= 185}
    for block in components(light):
        if len(block) <= 6 and sum(1 for p in block if any((p[0] + dx, p[1] + dy) in fill for dx, dy in NEIGH4)) * 2 >= len(block):
            fill |= block
    box = set(fill)
    box |= {p for p in inside if p[0] >= right - 1}
    # 上边框：只保留贴着角色非深色格子的那一格（手的下描边、腿穿过边框的部分）。
    body = {p for p in all_cells if p not in box and not dark(img.get(*p))}
    for y in (top, top + 1):
        for x in range(img.width):
            p = (x, y)
            if p in all_cells and p not in box and dark(img.get(*p)):
                if not any((x + dx, y + dy) in body for dx, dy in NEIGH8):
                    box.add(p)
    # 下边框：只保留鞋底下方的描边。描边和填充交界处的灰色过渡格不算角色，
    # 否则会把鞋底下面的一整段边框都留下来。
    solid_body = {p for p in body if min(img.get(*p)[:3]) >= 185 or abs(img.get(*p)[0] - img.get(*p)[2]) >= 20}
    for y in range(bottom, img.height):
        for x in range(img.width):
            p = (x, y)
            if p in all_cells and p not in box and not any((x + dx, y + dy) in solid_body for dx, dy in NEIGH8):
                box.add(p)
    keep = keep_main_and_nearby(img, all_cells - box)
    return keep, (top, bottom, right)


def extract_portal(img):
    """转场姿势：图标中心有一团深色遮罩盖住角色。图标、遮罩与角色描边同色，
    所以按「不贴着角色非深色格子的深色格子都算图标或遮罩」来分离。"""
    all_cells = opaque_cells(img)
    interior = {p for p in all_cells if not dark(img.get(*p))}
    outline = {p for p in all_cells if dark(img.get(*p)) and any((p[0] + dx, p[1] + dy) in interior for dx, dy in NEIGH8)}
    keep = keep_main_and_nearby(img, interior | outline)
    return keep


if __name__ == '__main__':
    native, out_dir = sys.argv[1], sys.argv[2]
    os.makedirs(out_dir, exist_ok=True)
    for name in ('翻转后失去支撑.png', '空中下坠.png', '落到对话框.png'):
        img = Image.load(os.path.join(native, name))
        keep, info = extract_free(img) if name != '落到对话框.png' else extract_land(img)
        blank(img, opaque_cells(img) - keep).save(os.path.join(out_dir, name))
        sprite, origin = trimmed(blank(img, opaque_cells(img) - keep))
        print(name, info, 'sprite', sprite.width, sprite.height, 'origin', origin)
    for name in ('进入项目被吸入.png', '退出项目后出来.png'):
        img = Image.load(os.path.join(native, name))
        keep = extract_portal(img)
        out = blank(img, opaque_cells(img) - keep)
        out.save(os.path.join(out_dir, name))
        sprite, origin = trimmed(out)
        print(name, 'sprite', sprite.width, sprite.height, 'origin', origin)
