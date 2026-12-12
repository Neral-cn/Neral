"""把规整网格精灵的一块区域打印成字符分类图，方便确定切割位置。

用法: classmap.py <native.png> <x0> <y0> <x1> <y1>
分类: ' ' 透明  # 描边/图标深色  w 近白  s 肤色  h 头发  c 外套  p 裤子  b 蓝  ? 其他
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from png import Image  # noqa: E402


def classify(c):
    r, g, b, a = c
    if a < 128:
        return ' '
    if r + g + b < 135:
        return '#'
    if min(r, g, b) > 225:
        return 'w'
    if b > r + 25 and b > 120:
        return 'b'
    if r > 200 and g > 140 and b > 110 and r - b > 35:
        return 's'
    if r > 185 and g > 170 and b > 150:
        return 'c'
    if 150 <= r + g + b < 290 and b >= r - 5 and abs(r - g) < 30:
        return 'h' if r + g + b >= 180 else 'p'
    return '?'


def main(path, x0, y0, x1, y1):
    img = Image.load(path)
    head = ''.join(str((x // 10) % 10) if x % 10 == 0 else ' ' for x in range(x0, x1))
    head2 = ''.join(str(x % 10) for x in range(x0, x1))
    print('     ' + head)
    print('     ' + head2)
    for y in range(y0, y1):
        print(f'{y:4d} ' + ''.join(classify(img.get(x, y)) for x in range(x0, x1)))


if __name__ == '__main__':
    main(sys.argv[1], *[int(v) for v in sys.argv[2:6]])
