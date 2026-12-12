"""生成首页动画的精灵图集与清单。

输入：out/sprites/ 里抠好的七个关键姿势（规整像素格，1 像素 = 1 像素）。
输出：src/assets/stage/atlas.png 与 atlas.json（每个精灵在图集里的位置、尺寸、锚点）。

关键帧之外的全部补间帧都在这里用像素运算生成：眨眼、去道具、失去支撑时的倾斜、
落地压扁与双腿摆动。位置、缩放、旋转这类补间由运行时逐帧计算，不在这里烘焙。
"""
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from png import Image  # noqa: E402
from sprites import NEIGH8, dark, opaque, trimmed  # noqa: E402
import stage_art as A  # noqa: E402

OUTLINE = (34, 26, 37, 255)


def is_skin(c):
    return c[3] >= 128 and c[0] > 200 and c[0] - c[2] > 50 and c[1] < 215


def is_blue(c):
    return c[3] >= 128 and c[2] > c[0] + 10 and not dark(c)


def is_light(c):
    return c[3] >= 128 and c[0] > 185 and c[1] > 170 and c[2] > 150


def is_eye_white(c):
    return c[3] >= 128 and min(c[:3]) > 230


def is_eye_gray(c):
    return c[3] >= 128 and abs(c[0] - c[2]) < 22 and 300 <= sum(c[:3]) < 520


def blank_like(img):
    return Image(img.width, img.height)


def copy_cells(src, cells):
    out = blank_like(src)
    for x, y in cells:
        out.put(x, y, src.get(x, y))
    return out


def around(cells):
    out = set()
    for x, y in cells:
        for dx, dy in NEIGH8:
            out.add((x + dx, y + dy))
    return out


def take_prop(img, body):
    """道具 = 本体格子 + 贴着本体的深色描边，去掉悬空的描边碎点。"""
    cells = body | {p for p in around(body) if p not in body and opaque(img.get(*p)) and dark(img.get(*p))}
    solid = {p for p in cells if opaque(img.get(*p)) and not dark(img.get(*p))}
    return {p for p in cells if (opaque(img.get(*p)) and (not dark(img.get(*p)) or any((p[0] + dx, p[1] + dy) in solid for dx, dy in NEIGH8)))}


def make_bare(img, cells):
    """去掉道具后的角色：手留在原地，原来被道具描边占着的格子重新描成角色的边。"""
    skin = {(x, y) for x, y in cells if is_skin(img.get(x, y))}
    kept = set()
    for y in range(img.height):
        for x in range(img.width):
            if (x, y) not in cells or (x, y) in skin:
                kept.add((x, y))
    # 道具去掉后悬空的碎块：只留角色主体，以及和主体连在一起的手。
    solid = {p for p in kept if opaque(img.get(*p))}
    seen, landed = set(), set()
    for cell in solid:
        if cell in seen:
            continue
        comp, stack = set(), [cell]
        while stack:
            cur = stack.pop()
            if cur in seen:
                continue
            seen.add(cur)
            comp.add(cur)
            stack.extend((cur[0] + dx, cur[1] + dy) for dx, dy in NEIGH8 if (cur[0] + dx, cur[1] + dy) in solid)
        if len(comp) >= 12:
            landed |= comp
    kept = {p for p in kept if p in landed or any((p[0] + dx, p[1] + dy) in landed for dx, dy in NEIGH8)}
    out = copy_cells(img, kept)
    for x, y in cells - skin:
        if any((x + dx, y + dy) in kept and opaque(img.get(x + dx, y + dy)) and not dark(img.get(x + dx, y + dy)) for dx, dy in NEIGH8):
            out.put(x, y, OUTLINE)
    return out


def prop_laptop(img):
    """敲电脑姿势里的笔记本：屏幕 + 键盘底座。返回 (道具精灵, 道具覆盖的格子)。"""
    body = {(x, y) for y in range(44, 68) for x in range(34, 67) if is_blue(img.get(x, y))}
    # 同一区域里还有发梢的冰蓝色，只留最大的一块（笔记本）。
    seen, parts = set(), []
    for cell in body:
        if cell in seen:
            continue
        part, stack = set(), [cell]
        while stack:
            cur = stack.pop()
            if cur in seen:
                continue
            seen.add(cur)
            part.add(cur)
            stack.extend((cur[0] + dx, cur[1] + dy) for dx, dy in ((1, 0), (-1, 0), (0, 1), (0, -1)) if (cur[0] + dx, cur[1] + dy) in body)
        parts.append(part)
    body = max(parts, key=len)
    # 底座被手挡住的部分用键盘颜色补齐：底座左沿从 (45,61) 斜到 (35,66)。
    base = img.get(48, 62)
    filled = set()
    for y in range(61, 67):
        left = 35 + (66 - y) * 2
        for x in range(left, 52):
            if (x, y) not in body and opaque(img.get(x, y)) and not is_light(img.get(x, y)):
                body.add((x, y))
                filled.add((x, y))
    prop = take_prop(img, body)
    out = blank_like(img)
    for x, y in prop:
        out.put(x, y, base if (x, y) in filled else img.get(x, y))
    return out, prop


def prop_board(img):
    """白板规划姿势里的白板和记号笔。返回 (道具精灵, 道具覆盖的格子)。"""
    body = {(x, y) for y in range(51, 60) for x in range(35, 48) if is_blue(img.get(x, y))}
    for y in range(40, 62):
        for x in range(46, 69):
            c = img.get(x, y)
            if opaque(c) and not is_skin(c):
                body.add((x, y))
    prop = take_prop(img, body)
    out = blank_like(img)
    for x, y in prop:
        out.put(x, y, img.get(x, y))
    return out, prop


def blink(img, left, right, skin_left, skin_right):
    """闭眼：把眼白、虹膜和瞳孔换成肤色，再各画一条深色的眼缝。"""
    out = Image.from_rgba(img.width, img.height, img.buf)
    for (x0, y0, x1, y1), skin in ((left, skin_left), (right, skin_right)):
        for y in range(y0, y1 + 1):
            for x in range(x0, x1 + 1):
                c = out.get(x, y)
                if is_eye_white(c) or is_eye_gray(c) or (dark(c) and (x, y) != (x0, y0)):
                    out.put(x, y, skin)
        line_y = y1 - 1
        for x in range(x0, x1 + 1):
            out.put(x, line_y, OUTLINE)
    return out


def close_eyes(img, rects):
    """闭眼：把眼白和虹膜换成脸颊的肤色，睫毛线（已有的深色）留着就是闭着的眼。"""
    out = Image.from_rgba(img.width, img.height, img.buf)
    skin = img.get(22, 37)
    for x0, y0, x1, y1 in rects:
        for y in range(y0, y1 + 1):
            for x in range(x0, x1 + 1):
                if is_eye_white(out.get(x, y)) or is_eye_gray(out.get(x, y)):
                    out.put(x, y, skin)
    return out


def shear_top(img, pivot_y, slope, margin):
    """让 pivot_y 以上的部分逐行向左倾斜（slope 为每行偏移的像素数），画布左侧留出 margin。"""
    out = Image(img.width + margin, img.height)
    for y in range(img.height):
        shift = margin - round((pivot_y - y) * slope) if y < pivot_y else margin
        for x in range(img.width):
            c = img.get(x, y)
            if c[3]:
                out.put(x + shift, y, c)
    return out


def squash_top(img, rows, pivot_y):
    """把 pivot_y 以上的部分整体向下压 rows 行（接触面不动）。"""
    out = blank_like(img)
    for y in range(img.height):
        src_y = y - rows if y < pivot_y else y
        for x in range(img.width):
            c = img.get(x, src_y)
            if c[3]:
                out.put(x, y, c)
    return out


def swing_legs(img, split_x, top_y, dx, dy=0):
    """把 split_x 右侧、top_y 以下的腿和鞋整体平移 (dx, dy)，空出来的位置用旁边的裤子颜色补上。"""
    out = Image.from_rgba(img.width, img.height, img.buf)
    for y in range(top_y, img.height):
        row = [(x, img.get(x, y)) for x in range(split_x, img.width)]
        fill = img.get(split_x + 2, y)
        for x in range(split_x, img.width):
            out.put(x, y, (0, 0, 0, 0))
        for x, c in row:
            if c[3]:
                out.put(x + dx, y + dy, c)
        if dx > 0:
            for x in range(split_x, split_x + dx):
                if not opaque(out.get(x, y)) and opaque(fill):
                    out.put(x, y, fill)
    return out


def pack(sprites, pad=2):
    """简单的逐行装箱，返回 (图集, {名字: (x, y)})。"""
    width = 420
    x = y = row_h = 0
    places = {}
    for name, img in sprites:
        if x + img.width + pad > width:
            x = 0
            y += row_h + pad
            row_h = 0
        places[name] = (x, y)
        x += img.width + pad
        row_h = max(row_h, img.height)
    atlas = Image(width, y + row_h)
    for name, img in sprites:
        px, py = places[name]
        atlas.paste(img, px, py)
    return atlas, places


def main(sprite_dir, out_dir):
    os.makedirs(out_dir, exist_ok=True)
    names = {
        'type': '敲电脑.png', 'board': '白板规划.png', 'tip': '翻转后失去支撑.png', 'fall': '空中下坠.png',
        'land': '落到对话框.png', 'suck': '进入项目被吸入.png', 'emerge': '退出项目后出来.png',
        'prone': '趴在工具箱顶部.png',
    }
    base = {}
    for key, file in names.items():
        sprite, _ = trimmed(Image.load(os.path.join(sprite_dir, file)))
        base[key] = sprite

    sprites = []
    anchors = {}
    bares = {}

    def add(name, img, anchor):
        sprites.append((name, img))
        anchors[name] = anchor

    # 坐姿：坐点落在右上斜柱上沿。
    add('type', base['type'], (18, 83))
    add('board', base['board'], (18, 83))
    # 失去支撑与下坠：同一个姿势，锚点取髋部。
    add('tip', base['tip'], (42, 62))
    add('fall', base['fall'], (43, 63))
    # 落地：锚点取臀部与输入框上沿的接触点。
    add('land', base['land'], (30, 77))
    # 被吸入、出来：锚点取各自参考图里图标中心在精灵里的位置。
    add('suck', base['suck'], (22, 76))
    add('emerge', base['emerge'], (7, 98))

    for key in ('type', 'board'):
        img = base[key]
        skin_left = img.get(28, 43)
        skin_right = img.get(31, 39)
        add(key + '_blink', blink(img, (20, 42, 26, 44), (33, 37, 37, 41), skin_left, skin_right), anchors[key])
        if key == 'type':
            prop, cells = prop_laptop(img)
        else:
            prop, cells = prop_board(img)
        bare = make_bare(img, cells)
        bares[key] = bare
        add(key + '_bare', bare, anchors[key])
        tilt = shear_top(bare, 46, 0.11, 6)
        add(key + '_tilt', tilt, (anchors[key][0] + 6, anchors[key][1]))
        prop_sprite, _ = trimmed(prop)
        add('prop_' + key, prop_sprite, (prop_sprite.width // 2, prop_sprite.height // 2))

    # 敲键盘：身体（去掉手）+ 两只手各一层，运行时让手交替上下 1 像素。
    type_img = base['type']
    left, right = A.hand_sets(type_img)
    body = A.without_hands(type_img, (left, right))
    skin_left = type_img.get(28, 43)
    skin_right = type_img.get(31, 39)
    add('type_body', body, anchors['type'])
    add('type_body_blink', blink(body, (20, 42, 26, 44), (33, 37, 37, 41), skin_left, skin_right), anchors['type'])
    hand_l, (lx, ly) = A.layer(type_img, left)
    hand_r, (rx, ry) = A.layer(type_img, right)
    add('hand_l', hand_l, (anchors['type'][0] - lx, anchors['type'][1] - ly))
    add('hand_r', hand_r, (anchors['type'][0] - rx, anchors['type'][1] - ry))

    # 抱着项目箱、扔出去：扔出后回到没有电脑的坐姿。
    held = A.hold(bares['type'], type_img, left, right)
    add('hold', held, anchors['type'])
    add('hold_tilt', shear_top(held, 46, 0.11, 6), (anchors['type'][0] + 6, anchors['type'][1]))
    box = A.cargo()
    add('cargo', box, (box.width // 2, box.height // 2))
    box_cw = A.rotate_cw(box)
    add('cargo_cw', box_cw, (box_cw.width // 2, box_cw.height // 2))
    box_180 = A.rotate_180(box)
    add('cargo_180', box_180, (box_180.width // 2, box_180.height // 2))
    box_ccw = A.rotate_ccw(box)
    add('cargo_ccw', box_ccw, (box_ccw.width // 2, box_ccw.height // 2))
    flat = A.cargo_flat()
    add('cargo_flat', flat, (flat.width // 2, flat.height // 2))

    # 趴在工具箱弹窗顶部：姿势直接取参考图，锚点是弹窗左上角在精灵里的位置。
    prone = base['prone']
    add('prone', prone, (4, 46))
    add('prone_blink', close_eyes(prone, [(14, 35, 20, 38), (26, 31, 33, 35)]), (4, 46))

    land = base['land']
    add('land_squash', squash_top(land, 2, 58), anchors['land'])
    add('land_swing_a', swing_legs(land, 43, 72, 2, -1), anchors['land'])
    add('land_swing_b', swing_legs(land, 43, 72, -1, 0), anchors['land'])

    atlas, places = pack(sprites)
    atlas.save(os.path.join(out_dir, 'atlas.png'))
    manifest = {
        'sprites': {
            name: {'x': places[name][0], 'y': places[name][1], 'w': img.width, 'h': img.height, 'ax': anchors[name][0], 'ay': anchors[name][1]}
            for name, img in sprites
        },
    }
    with open(os.path.join(out_dir, 'atlas.json'), 'w', encoding='utf-8') as fh:
        json.dump(manifest, fh, ensure_ascii=False, indent=1)
    print('atlas', atlas.width, atlas.height, 'sprites', len(sprites))
    for name, img in sprites:
        print(f'   {name:14s} {img.width}x{img.height} anchor {anchors[name]}')


if __name__ == '__main__':
    main(sys.argv[1], sys.argv[2])
