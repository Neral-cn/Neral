"""对七张动作参考图分别拟合像素网格，打印间距与相位。"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from pixelate import fit_grid  # noqa: E402
from png import Image  # noqa: E402

BOXES = {
    '敲电脑.png': (540, 150, 1060, 740),
    '白板规划.png': (540, 150, 1060, 740),
    '翻转后失去支撑.png': (630, 200, 1140, 780),
    '空中下坠.png': (690, 510, 1200, 1070),
    '落到对话框.png': (740, 650, 1180, 1215),
    '进入项目被吸入.png': (440, 120, 1160, 800),
    '退出项目后出来.png': (450, 120, 1220, 790),
}

if __name__ == '__main__':
    ref = sys.argv[1]
    for name, box in BOXES.items():
        img = Image.load(os.path.join(ref, name))
        fx, phx, fy, phy = fit_grid(img, box)
        print(f'{name}: pitch x={fx:.2f} phase x={phx:.2f} | pitch y={fy:.2f} phase y={phy:.2f}  -> {box[2] - box[0]}x{box[3] - box[1]} px = {(box[2] - box[0]) / fx:.0f}x{(box[3] - box[1]) / fy:.0f} cells')
