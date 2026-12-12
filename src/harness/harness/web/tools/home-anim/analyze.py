"""读入参考图，打印尺寸、透明度和主要颜色，帮助确定像素网格与图层边界。"""
import os
import sys
from collections import Counter

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from png import Image  # noqa: E402


def main(ref_dir):
    for name in sorted(os.listdir(ref_dir)):
        if not name.lower().endswith('.png'):
            continue
        img = Image.load(os.path.join(ref_dir, name))
        colors = Counter()
        alpha = Counter()
        for i in range(0, len(img.buf), 4):
            a = img.buf[i + 3]
            alpha[a // 32 * 32] += 1
            if a > 200:
                colors[(img.buf[i], img.buf[i + 1], img.buf[i + 2])] += 1
        print(f'== {name}: {img.width}x{img.height}')
        print('   alpha buckets:', sorted(alpha.items()))
        print('   bounds:', img.bounds(200))
        print('   top colors:', [(c, n) for c, n in colors.most_common(14)])


if __name__ == '__main__':
    main(sys.argv[1])
