"""抠出两个坐姿（敲电脑、白板规划）：角色压在图标上方竖柱和右上斜柱上。"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from png import Image  # noqa: E402
from sprites import blank, dark, find_dot, icon_cells, keep_main_and_nearby, ray_cells, strip_icon, trimmed  # noqa: E402


def extract(path):
    img = Image.load(path)
    dot = find_dot(img)
    cx, cy, x0, y0, x1, y1 = dot
    radius = (x1 - x0 + 1) / 2
    # 短柱尺寸按 SVG 比例推算：圆点半径 14，柱心 33–84，线宽 18；参考图里柱子略粗、略短。
    hw = radius * 0.82
    r_in = radius * (33 / 14)
    r_out = radius * 5.5
    # 参考图里上方竖柱比其他五根长（一直伸到角色脑后），单独按它的外端位置取长度。
    top = min(y for y in range(img.height) for x in range(int(cx - hw), int(cx + hw) + 1) if dark(img.get(x, y)) and y < cy - radius * 3)
    r_out_up = cy - top - hw
    icon = icon_cells((cx, cy), dot, r_in, r_out, hw, (img.width, img.height), grow=2.2)
    icon |= ray_cells((cx, cy), 0, r_in, r_out_up, hw, (img.width, img.height), grow=2.2)
    keep = strip_icon(img, icon)
    keep = keep_main_and_nearby(img, keep)
    all_cells = {(x, y) for y in range(img.height) for x in range(img.width) if img.get(x, y)[3] >= 128}
    out = blank(img, all_cells - keep)
    return out, dot


if __name__ == '__main__':
    native, out_dir = sys.argv[1], sys.argv[2]
    os.makedirs(out_dir, exist_ok=True)
    for name in ('敲电脑.png', '白板规划.png'):
        img, dot = extract(os.path.join(native, name))
        img.save(os.path.join(out_dir, name))
        sprite, origin = trimmed(img)
        print(name, 'dot', dot, 'sprite', sprite.width, sprite.height, 'origin', origin)
