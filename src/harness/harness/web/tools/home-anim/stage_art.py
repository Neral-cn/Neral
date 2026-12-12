"""舞台新增精灵的像素运算：手部图层、抱着的项目箱及其旋转帧。

所有函数都只做整数像素的平移、转置、翻转，不做插值，保持硬边像素。
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from png import Image  # noqa: E402
from sprites import NEIGH4, NEIGH8, dark, opaque  # noqa: E402

OUTLINE = (34, 26, 37, 255)


def is_skin(c):
    return c[3] >= 128 and c[0] > 200 and c[0] - c[2] > 50 and c[1] < 215


def is_fringe(c):
    return 0 < c[3] < 128


def blank(w, h):
    return Image(w, h)


def copy_cells(src, cells):
    out = blank(src.width, src.height)
    for x, y in cells:
        out.put(x, y, src.get(x, y))
    return out


def trimmed(img):
    """裁到不透明像素的包围盒，返回 (精灵, 左上角在原图里的位置)。"""
    xs = [x for y in range(img.height) for x in range(img.width) if img.get(x, y)[3]]
    ys = [y for y in range(img.height) for x in range(img.width) if img.get(x, y)[3]]
    if not xs:
        return blank(1, 1), (0, 0)
    x0, x1, y0, y1 = min(xs), max(xs) + 1, min(ys), max(ys) + 1
    return img.crop(x0, y0, x1 - x0, y1 - y0), (x0, y0)


# ---------- 手 ----------
def hand_sets(img):
    """敲电脑姿势里的两只手：皮肤像素 + 贴着皮肤的描边。左边是屏幕左侧那只手。"""
    skin = {(x, y) for y in range(55, 66) for x in range(33, 52) if is_skin(img.get(x, y))}
    left_skin = {cell for cell in skin if cell[0] <= 39 and cell[1] >= 59}
    right_skin = skin - left_skin

    def outline(cells, taken):
        out = set()
        for x, y in cells:
            for dx, dy in NEIGH8:
                p = (x + dx, y + dy)
                c = img.get(*p)
                if p not in cells and p not in taken and (dark(c) or is_fringe(c)):
                    out.add(p)
        return out

    left = left_skin | outline(left_skin, set())
    right = right_skin | outline(right_skin, left)
    return left, right


def without_hands(img, sets):
    """去掉手之后的底图。手原来的位置用同一列上、离手最近的非手像素补上。"""
    hands = set().union(*sets)
    out = Image.from_rgba(img.width, img.height, img.buf)
    for x, y in hands:
        fill = (0, 0, 0, 0)
        for step in range(1, 12):
            below = img.get(x, y + step)
            above = img.get(x, y - step)
            if (x, y + step) not in hands and opaque(below):
                fill = below
                break
            if (x, y - step) not in hands and opaque(above):
                fill = above
                break
        out.put(x, y, fill)
    return out


def layer(img, cells):
    """把一组格子裁成独立图层，返回 (精灵, 原点)。"""
    canvas = copy_cells(img, cells)
    return trimmed(canvas)


# ---------- 项目箱 ----------
CARGO_ROWS = [
    '..##########............',
    '.#bbbbbbbbbb###########.',
    '.#bbbbbbbbbbbbbbbbbbbb#.',
    '.#cccccccccccccccccccc#.',
    '.#cccccccccccccccccccc#.',
    '.#cccccccc..#..ccccccc#.',
    '.#cccccccc#.#.#ccccccc#.',
    '.#cccccccc..#..ccccccc#.',
    '.#cccccccccccccccccccc#.',
    '.#cccccccccccccccccccc#.',
    '.#dddddddddddddddddddd#.',
    '..####################..',
]
CARGO_COLORS = {
    '#': OUTLINE,
    'b': (150, 186, 232, 255),
    'c': (243, 233, 210, 255),
    'd': (214, 198, 170, 255),
}


def cargo():
    img = blank(len(CARGO_ROWS[0]), len(CARGO_ROWS))
    for y, row in enumerate(CARGO_ROWS):
        for x, ch in enumerate(row):
            if ch in CARGO_COLORS:
                img.put(x, y, CARGO_COLORS[ch])
    return img


# ---------- 变换 ----------
def rotate_ccw(img):
    """逆时针转 90°：(x, y) → (y, 宽-1-x)。"""
    out = blank(img.height, img.width)
    for y in range(img.height):
        for x in range(img.width):
            c = img.get(x, y)
            if c[3]:
                out.put(y, img.width - 1 - x, c)
    return out


def rotate_180(img):
    out = blank(img.width, img.height)
    for y in range(img.height):
        for x in range(img.width):
            c = img.get(x, y)
            if c[3]:
                out.put(img.width - 1 - x, img.height - 1 - y, c)
    return out


def rotate_cw(img):
    return rotate_180(rotate_ccw(img))


CARGO_FLAT_ROWS = [
    '..######################..',
    '.#bbbbbbbbbbbbbbbbbbbbbb#.',
    '.#cccccccccccccccccccccc#.',
    '.#dddddddddddddddddddddd#.',
    '..######################..',
]


def cargo_flat():
    img = blank(len(CARGO_FLAT_ROWS[0]), len(CARGO_FLAT_ROWS))
    for y, row in enumerate(CARGO_FLAT_ROWS):
        for x, ch in enumerate(row):
            if ch in CARGO_COLORS:
                img.put(x, y, CARGO_COLORS[ch])
    return img


def hold(bare, type_img, left, right, box=(31, 46), lift=1):
    """抱着项目箱：去掉手的坐姿 + 箱子 + 托在箱子下沿的两只手。"""
    body = without_hands(bare, (left, right))
    paste(body, cargo(), *box)
    for cells in (left, right):
        for x, y in cells:
            c = type_img.get(x, y)
            if c[3]:
                body.put(x, y - lift, c)
    return body


def paste(dst, src, x, y, skip=None):
    for sy in range(src.height):
        for sx in range(src.width):
            c = src.get(sx, sy)
            if not c[3] or (skip and skip(sx, sy, c)):
                continue
            dx, dy = x + sx, y + sy
            if 0 <= dx < dst.width and 0 <= dy < dst.height:
                dst.put(dx, dy, c)
