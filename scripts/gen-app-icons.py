"""从题标 SVG 生成 Tauri 图标。使用本机 Noto Sans CJK 简体粗体与 Pillow。"""

from pathlib import Path
from xml.etree import ElementTree

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / 'src-tauri' / 'icons'
PNG_SIZES = (32, 64, 128, 256, 512)
ICO_SIZES = (16, 24, 32, 48, 64, 128, 256)


def render_logo():
    svg = ElementTree.parse(ROOT / 'assets-src' / 'logo.svg').getroot()
    side = max(PNG_SIZES) * 4
    scale = side / 512
    shape, glyph = svg
    logo = Image.new('RGBA', (side, side))
    draw = ImageDraw.Draw(logo)
    # SVG 四段对称的三次贝塞尔曲线。超采样后缩小，保留图标边缘的透明度。
    quadrant = []
    for i in range(257):
        t = i / 256
        u = 1 - t
        x = 256 * u**3 + 3 * 480 * u**2 * t + 512 * (3 * u * t**2 + t**3)
        y = 3 * 32 * u * t**2 + 256 * t**3
        quadrant.append((x * scale, y * scale))
    outline = []
    for _ in range(4):
        outline.extend(quadrant)
        quadrant = [(side - y, x) for x, y in quadrant]
    draw.polygon(outline, fill=shape.attrib['fill'])
    font = ImageFont.truetype('NotoSansCJK-Bold.ttc', int(glyph.attrib['font-size']) * 4, index=2)
    left, top, right, bottom = font.getbbox(glyph.text)
    draw.text(((side - right - left) / 2, (side - bottom - top) / 2), glyph.text,
              font=font, fill=glyph.attrib['fill'])
    return logo


def main():
    OUT.mkdir(exist_ok=True, parents=True)
    logo = render_logo()
    for n in PNG_SIZES:
        path = OUT / ('icon.png' if n == 512 else f'{n}x{n}.png')
        logo.resize((n, n), Image.Resampling.LANCZOS).save(path)
        with Image.open(path) as png:
            assert png.size == (n, n) and png.mode == 'RGBA'
            png.verify()
            print(path.name, png.size)
    path = OUT / 'icon.ico'
    sizes = [(n, n) for n in ICO_SIZES]
    logo.save(path, sizes=sizes)
    with Image.open(path) as ico:
        assert ico.ico.sizes() == set(sizes)
        for size in sizes:
            assert ico.ico.getimage(size).size == size
        print(path.name, sizes)


if __name__ == '__main__':
    main()
