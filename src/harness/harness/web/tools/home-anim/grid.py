"""估计参考图的像素网格：统计相邻像素颜色突变之间的游程长度。"""
import os
import sys
from collections import Counter

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from png import Image  # noqa: E402


def runs(img, x0, y0, x1, y1, horizontal=True, tol=14):
    hist = Counter()
    for a in range(y0, y1):
        start = None
        prev = None
        length = 0
        for b in range(x0, x1):
            x, y = (b, a) if horizontal else (a, b)
            i = (y * img.width + x) * 4
            cur = (img.buf[i], img.buf[i + 1], img.buf[i + 2], img.buf[i + 3])
            if prev is not None and all(abs(cur[k] - prev[k]) <= tol for k in range(4)):
                length += 1
            else:
                if length:
                    hist[length] += 1
                length = 1
            prev = cur
        if length:
            hist[length] += 1
    return hist


def main(ref_dir):
    for name in sorted(os.listdir(ref_dir)):
        if not name.lower().endswith('.png'):
            continue
        img = Image.load(os.path.join(ref_dir, name))
        print('==', name)
        for label, box in [('icon', (150, 380, 950, 1120)), ('char', (560, 150, 1100, 760))]:
            for direction in (True, False):
                hist = runs(img, *box, horizontal=direction)
                total = sum(hist.values())
                short = {k: v for k, v in sorted(hist.items()) if k <= 24}
                print(f'   {label} {"h" if direction else "v"}:', ' '.join(f'{k}:{v * 100 // total}%' for k, v in short.items()))


if __name__ == '__main__':
    main(sys.argv[1])
