"""把若干精灵裁边后并排放大预览。

用法: sheet.py <out.png> <scale> <gap> <sprite.png>...
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from png import Image  # noqa: E402
from sprites import trimmed  # noqa: E402


def main(argv):
    out, scale, gap = argv[0], int(argv[1]), int(argv[2])
    sprites = [trimmed(Image.load(path))[0] for path in argv[3:]]
    width = sum(s.width for s in sprites) * scale + gap * (len(sprites) - 1)
    height = max(s.height for s in sprites) * scale
    sheet = Image(width, height, (120, 120, 120, 255))
    x = 0
    for sprite in sprites:
        big = sprite.scaled(scale)
        sheet.paste(big, x, height - big.height)
        x += big.width + gap
    sheet.save(out)
    print(out, sheet.width, sheet.height)


if __name__ == '__main__':
    main(sys.argv[1:])
