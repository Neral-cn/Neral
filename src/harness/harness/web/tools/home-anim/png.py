"""极简 PNG 读写（8 位、非隔行），只用标准库，供首页动画素材脚本使用。

环境里没有 Pillow / numpy，素材处理全部基于这里的读写函数。
像素缓冲是按行排列的 bytearray：每像素 channels 字节，RGBA 顺序。
"""
import struct
import zlib

_CHANNELS = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}


def read_png(path):
    """返回 (width, height, channels, bytearray)。调色板图会展开成 RGB(A)。"""
    with open(path, 'rb') as fh:
        data = fh.read()
    if data[:8] != b'\x89PNG\r\n\x1a\n':
        raise ValueError(f'{path}: 不是 PNG')
    pos = 8
    idat = []
    palette = None
    trns = None
    width = height = depth = color = 0
    while pos < len(data):
        length, kind = struct.unpack('>I4s', data[pos:pos + 8])
        body = data[pos + 8:pos + 8 + length]
        pos += 12 + length
        if kind == b'IHDR':
            width, height, depth, color, _comp, _filt, interlace = struct.unpack('>IIBBBBB', body)
            if depth != 8 or interlace != 0:
                raise ValueError(f'{path}: 只支持 8 位非隔行 PNG')
        elif kind == b'IDAT':
            idat.append(body)
        elif kind == b'PLTE':
            palette = body
        elif kind == b'tRNS':
            trns = body
        elif kind == b'IEND':
            break
    channels = _CHANNELS[color]
    raw = zlib.decompress(b''.join(idat))
    stride = width * channels
    bpp = channels
    out = bytearray(height * stride)
    prev = bytes(stride)
    pos = 0
    for y in range(height):
        f = raw[pos]
        line = bytearray(raw[pos + 1:pos + 1 + stride])
        pos += 1 + stride
        if f == 1:
            for i in range(bpp, stride):
                line[i] = (line[i] + line[i - bpp]) & 255
        elif f == 2:
            for i in range(stride):
                line[i] = (line[i] + prev[i]) & 255
        elif f == 3:
            for i in range(stride):
                a = line[i - bpp] if i >= bpp else 0
                line[i] = (line[i] + ((a + prev[i]) >> 1)) & 255
        elif f == 4:
            for i in range(stride):
                a = line[i - bpp] if i >= bpp else 0
                b = prev[i]
                c = prev[i - bpp] if i >= bpp else 0
                p = a + b - c
                pa = abs(p - a)
                pb = abs(p - b)
                pc = abs(p - c)
                pr = a if (pa <= pb and pa <= pc) else (b if pb <= pc else c)
                line[i] = (line[i] + pr) & 255
        out[y * stride:(y + 1) * stride] = line
        prev = bytes(line)
    if color == 3:
        out = _expand_palette(out, width, height, palette, trns)
        channels = 4 if trns else 3
    return width, height, channels, out


def _expand_palette(buf, width, height, palette, trns):
    out = bytearray(width * height * (4 if trns else 3))
    step = 4 if trns else 3
    for i in range(width * height):
        idx = buf[i]
        out[i * step:i * step + 3] = palette[idx * 3:idx * 3 + 3]
        if trns:
            out[i * step + 3] = trns[idx] if idx < len(trns) else 255
    return out


def write_png(path, width, height, channels, buf):
    stride = width * channels
    raw = bytearray()
    for y in range(height):
        raw.append(0)
        raw += buf[y * stride:(y + 1) * stride]

    def chunk(kind, body):
        return struct.pack('>I', len(body)) + kind + body + struct.pack('>I', zlib.crc32(kind + body) & 0xffffffff)

    color = {1: 0, 3: 2, 4: 6}[channels]
    ihdr = struct.pack('>IIBBBBB', width, height, 8, color, 0, 0, 0)
    with open(path, 'wb') as fh:
        fh.write(b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', ihdr) + chunk(b'IDAT', zlib.compress(bytes(raw), 6)) + chunk(b'IEND', b''))


class Image:
    """RGBA 画布。像素以 (x, y) 坐标访问，颜色是 (r, g, b, a)。"""

    def __init__(self, width, height, fill=(0, 0, 0, 0)):
        self.width = width
        self.height = height
        self.buf = bytearray(bytes(fill) * (width * height))

    @classmethod
    def load(cls, path):
        width, height, channels, buf = read_png(path)
        if channels == 4:
            return cls.from_rgba(width, height, buf)
        img = cls(width, height)
        for i in range(width * height):
            img.buf[i * 4:i * 4 + 3] = buf[i * 3:i * 3 + 3]
            img.buf[i * 4 + 3] = 255
        return img

    @classmethod
    def from_rgba(cls, width, height, buf):
        img = cls.__new__(cls)
        img.width = width
        img.height = height
        img.buf = bytearray(buf)
        return img

    def save(self, path):
        write_png(path, self.width, self.height, 4, self.buf)

    def get(self, x, y):
        if x < 0 or y < 0 or x >= self.width or y >= self.height:
            return (0, 0, 0, 0)
        i = (y * self.width + x) * 4
        return (self.buf[i], self.buf[i + 1], self.buf[i + 2], self.buf[i + 3])

    def put(self, x, y, color):
        if x < 0 or y < 0 or x >= self.width or y >= self.height:
            return
        i = (y * self.width + x) * 4
        self.buf[i] = color[0]
        self.buf[i + 1] = color[1]
        self.buf[i + 2] = color[2]
        self.buf[i + 3] = color[3] if len(color) > 3 else 255

    def crop(self, x0, y0, width, height):
        out = Image(width, height)
        for y in range(height):
            sy = y0 + y
            if sy < 0 or sy >= self.height:
                continue
            for x in range(width):
                sx = x0 + x
                if sx < 0 or sx >= self.width:
                    continue
                i = (sy * self.width + sx) * 4
                j = (y * width + x) * 4
                out.buf[j:j + 4] = self.buf[i:i + 4]
        return out

    def paste(self, src, x0, y0, flip=False):
        """把 src 的不透明像素贴到 (x0, y0)，透明像素不覆盖。"""
        for y in range(src.height):
            for x in range(src.width):
                color = src.get(src.width - 1 - x if flip else x, y)
                if color[3]:
                    self.put(x0 + x, y0 + y, color)

    def scaled(self, factor, background=None):
        """最近邻整数倍放大；background 给出时先铺底色。"""
        out = Image(self.width * factor, self.height * factor, background or (0, 0, 0, 0))
        for y in range(self.height):
            for x in range(self.width):
                color = self.get(x, y)
                if not color[3]:
                    continue
                for dy in range(factor):
                    base = ((y * factor + dy) * out.width + x * factor) * 4
                    for dx in range(factor):
                        i = base + dx * 4
                        out.buf[i] = color[0]
                        out.buf[i + 1] = color[1]
                        out.buf[i + 2] = color[2]
                        out.buf[i + 3] = color[3]
        return out

    def bounds(self, alpha_threshold=0):
        """不透明像素的包围盒 (x0, y0, x1, y1)，没有像素时返回 None。"""
        x0 = y0 = 10 ** 9
        x1 = y1 = -1
        for y in range(self.height):
            row = y * self.width * 4
            for x in range(self.width):
                if self.buf[row + x * 4 + 3] > alpha_threshold:
                    if x < x0:
                        x0 = x
                    if x > x1:
                        x1 = x
                    if y < y0:
                        y0 = y
                    if y > y1:
                        y1 = y
        return (x0, y0, x1, y1) if x1 >= 0 else None
