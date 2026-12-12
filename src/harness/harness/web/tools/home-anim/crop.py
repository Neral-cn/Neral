"""裁剪参考图的一块区域，最近邻放大后铺在指定底色上，方便肉眼检查像素。

用法: crop.py <src.png> <x0> <y0> <x1> <y1> <scale> <out.png> [r g b]
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from png import Image  # noqa: E402


def main(argv):
    src, x0, y0, x1, y1, scale, out = argv[:7]
    bg = tuple(int(v) for v in argv[7:10]) if len(argv) >= 10 else (128, 128, 128)
    img = Image.load(src)
    piece = img.crop(int(x0), int(y0), int(x1) - int(x0), int(y1) - int(y0))
    big = piece.scaled(int(scale), background=bg + (255,))
    big.save(out)
    print(out, big.width, big.height)


if __name__ == '__main__':
    main(sys.argv[1:])
