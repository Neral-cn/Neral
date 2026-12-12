"""把精灵的某个区域放大并画上网格与坐标，用来设计像素级的切分。"""
import sys
import os

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from png import Image  # noqa: E402


def main(src, dst, x0, y0, x1, y1, factor=12):
    img = Image.load(src).crop(x0, y0, x1 - x0, y1 - y0)
    big = img.scaled(factor, (108, 112, 118, 255))
    w, h = big.width, big.height
    for i in range(x1 - x0 + 1):
        x = i * factor
        shade = (60, 60, 70, 255) if (x0 + i) % 5 == 0 else (150, 150, 160, 255)
        for y in range(h):
            if (x0 + i) % 5 == 0 or y % factor == 0:
                big.put(min(x, w - 1), y, shade)
    for j in range(y1 - y0 + 1):
        y = j * factor
        if (y0 + j) % 5 == 0:
            for x in range(w):
                if x % factor == 0 or (x0 + x // factor) % 5 == 0:
                    big.put(x, min(y, h - 1), (60, 60, 70, 255))
    big.save(dst)
    print(dst, big.width, big.height, 'x', x0, '..', x1, 'y', y0, '..', y1, 'factor', factor)


if __name__ == '__main__':
    main(sys.argv[1], sys.argv[2], *[int(v) for v in sys.argv[3:7]], *(int(v) for v in sys.argv[7:8]))
