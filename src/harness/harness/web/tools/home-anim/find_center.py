"""在两张转场参考图里找图标中心：没被角色挡住的短柱各自是一条直线，四五条直线的交点就是圆点。"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from png import Image  # noqa: E402
from sprites import components, dark  # noqa: E402


def main(path):
    img = Image.load(path)
    cells = {(x, y) for y in range(img.height) for x in range(img.width) if dark(img.get(x, y))}
    blocks = components(cells)
    lines = []
    for block in blocks[1:]:
        if len(block) < 60:
            continue
        xs = [p[0] for p in block]
        ys = [p[1] for p in block]
        w, h = max(xs) - min(xs) + 1, max(ys) - min(ys) + 1
        if min(w, h) < 10:
            continue
        n = len(block)
        mx, my = sum(xs) / n, sum(ys) / n
        sxx = sum((x - mx) ** 2 for x in xs) / n
        syy = sum((y - my) ** 2 for y in ys) / n
        sxy = sum((x - mx) * (y - my) for x, y in block) / n
        theta = 0.5 * __import__('math').atan2(2 * sxy, sxx - syy)
        dx, dy = __import__('math').cos(theta), __import__('math').sin(theta)
        lines.append((mx, my, dx, dy, len(block)))
    a = b = c = d = e = f = 0.0
    for mx, my, dx, dy, _ in lines:
        nx, ny = -dy, dx
        a += nx * nx
        b += nx * ny
        c += ny * ny
        d += nx * (nx * mx + ny * my)
        e += ny * (nx * mx + ny * my)
    det = a * c - b * b
    cx, cy = (d * c - e * b) / det, (a * e - b * d) / det
    print(os.path.basename(path), 'center', round(cx, 1), round(cy, 1), 'rays used', len(lines))
    for mx, my, dx, dy, n in lines:
        dist = abs((cx - mx) * (-dy) + (cy - my) * dx)
        print(f'   ray centroid ({mx:.0f},{my:.0f}) dir ({dx:.2f},{dy:.2f}) cells {n} offset from centre {dist:.1f}')


if __name__ == '__main__':
    base = sys.argv[1]
    main(os.path.join(base, '进入项目被吸入.png'))
    main(os.path.join(base, '退出项目后出来.png'))
