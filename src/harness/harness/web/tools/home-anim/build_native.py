"""把七张参考图整张重采样到规整像素格（1 像素 = 1 像素），输出到 out/native/。

后续的分层、抠图、补帧都在这个规整网格上做。网格参数存到 out/grids.json。
用法: build_native.py <参考图目录> <输出目录>
"""
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from fitall import BOXES  # noqa: E402
from pixelate import cells, downsample, fit_grid  # noqa: E402
from png import Image  # noqa: E402


def main(ref, out):
    os.makedirs(os.path.join(out, 'native'), exist_ok=True)
    grids = {}
    for name, box in BOXES.items():
        img = Image.load(os.path.join(ref, name))
        fx, phx, fy, phy = fit_grid(img, box)
        # 拟合在裁剪框的相对坐标里做，换算成整张图的相位。
        full = (fx, (phx - box[0]) % fx, fy, (phy - box[1]) % fy)
        native = downsample(img, (0, 0, img.width, img.height), *full)
        native.save(os.path.join(out, 'native', name))
        grids[name] = {'pitch': [fx, fy], 'phase': [full[1], full[3]], 'box': list(box), 'size': [native.width, native.height]}
        print(f'{name}: pitch={fx:.2f},{fy:.2f} phase={full[1]:.2f},{full[3]:.2f} -> {native.width}x{native.height}')
    with open(os.path.join(out, 'grids.json'), 'w', encoding='utf-8') as fh:
        json.dump(grids, fh, ensure_ascii=False, indent=1)


if __name__ == '__main__':
    main(sys.argv[1], sys.argv[2])
