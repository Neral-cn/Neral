"""把规整网格上的精灵放大预览，并叠加坐标网格（每 10 格一条细线，每 50 格一条粗线）。

用法: view.py <native.png> <scale> <out.png> [x0 y0 x1 y1]
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from png import Image  # noqa: E402


def view(src, scale, out, box=None, bg=(120, 120, 120)):
    img = Image.load(src)
    if box:
        img = img.crop(box[0], box[1], box[2] - box[0], box[3] - box[1])
    big = img.scaled(scale, background=bg + (255,))
    for x in range(img.width + 1):
        if x % 10 == 0:
            color = (220, 40, 40, 255) if x % 50 == 0 else (235, 150, 150, 255)
            px = x * scale
            for y in range(big.height):
                cur = big.get(px, y)
                if cur[3] and cur[:3] != bg:
                    big.put(px, y, tuple((cur[i] + color[i]) // 2 for i in range(3)) + (255,))
    for y in range(img.height + 1):
        if y % 10 == 0:
            color = (40, 80, 220, 255) if y % 50 == 0 else (150, 170, 235, 255)
            py = y * scale
            for x in range(big.width):
                cur = big.get(x, py)
                if cur[3] and cur[:3] != bg:
                    big.put(x, py, tuple((cur[i] + color[i]) // 2 for i in range(3)) + (255,))
    big.save(out)
    print(out, big.width, big.height, f'(box {box}, origin at top-left)')


if __name__ == '__main__':
    a = sys.argv[1:]
    box = tuple(int(v) for v in a[3:7]) if len(a) >= 7 else None
    view(a[0], int(a[1]), a[2], box)
