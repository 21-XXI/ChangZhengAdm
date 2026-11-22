"""把中文句子排成像素艺术字：12–20px 点阵 → 横向合并成 SVG 矩形。

为什么不用字体文件：像素风需要"硬像素"，而系统字体是矢量的。这里把字渲染成点阵、
二值化，再把每一行的连续像素合并成 <rect>。产物是纯矢量，放大不糊，颜色由 CSS 控制。

当前 UI 里的那两行已经内联在 `src/web/app.js` 的 `HERO_SVG` 里；改文案时：
    python desktop/tools/make-hero.py --line "革命尚未成功" --line "同志仍需努力" --js
把输出的 `const HERO_SVG = ...` 整行替换进去即可。

用法：
    python make-hero.py --line "革命尚未成功" --line "同志仍需努力" [--size 18] [--out hero.svg] [--js]
"""

import argparse
import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

FONT_CANDIDATES = [
    r"C:\Windows\Fonts\simhei.ttf",
    r"C:\Windows\Fonts\msyhbd.ttc",
    r"C:\Windows\Fonts\simsun.ttc",
]
THRESHOLD = 110
GAP = 1
LINE_GAP = 4


def load_font(size: int) -> ImageFont.FreeTypeFont:
    for candidate in FONT_CANDIDATES:
        if Path(candidate).exists():
            return ImageFont.truetype(candidate, size)
    raise SystemExit("找不到可用的中文字体（试过 simhei / msyhbd / simsun）")


def render(lines: list[str], size: int) -> tuple[Image.Image, int]:
    font = load_font(size)
    columns = max(len(line) for line in lines)
    cell = size + GAP
    width = columns * cell + 2
    height = len(lines) * (size + LINE_GAP) + 2
    canvas = Image.new("L", (width, height), 0)
    draw = ImageDraw.Draw(canvas)
    starts = []
    for row, line in enumerate(lines):
        top = 1 + row * (size + LINE_GAP)
        starts.append(top)
        for col, char in enumerate(line):
            draw.text((1 + col * cell, top), char, font=font, fill=255)
    # 二值化：只留硬像素，去掉抗锯齿灰边
    return canvas.point(lambda value: 255 if value >= THRESHOLD else 0), starts[1] if len(starts) > 1 else height


def to_svg(bitmap: Image.Image, second_line_top: int, lines: list[str]) -> str:
    width, height = bitmap.size
    pixels = bitmap.load()
    groups: list[list[tuple[int, int, int]]] = [[] for _ in lines]
    for y in range(height):
        group = 0 if len(groups) == 1 or y < second_line_top else 1
        x = 0
        while x < width:
            if pixels[x, y] == 0:
                x += 1
                continue
            start = x
            while x < width and pixels[x, y] != 0:
                x += 1
            groups[group].append((start, y, x - start))

    def rects(items: list[tuple[int, int, int]]) -> str:
        return "".join(f'<rect x="{x}" y="{y}" width="{w}" height="1"/>' for x, y, w in items)

    body = "".join(
        f'<g class="hero-line hero-line-{index + 1}">{rects(items)}</g>'
        for index, items in enumerate(groups)
    )
    return (
        f'<svg class="hero-svg" viewBox="0 0 {width} {height}" '
        f'shape-rendering="crispEdges" aria-hidden="true">{body}</svg>'
    )


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--line", action="append", required=True, help="一行文字，可重复")
    parser.add_argument("--size", type=int, default=18, help="点阵字号，默认 18")
    parser.add_argument("--out", help="写出 SVG 文件")
    parser.add_argument("--js", action="store_true", help="输出可直接替换的 const HERO_SVG")
    args = parser.parse_args()

    bitmap, second_top = render(args.line, args.size)
    svg = to_svg(bitmap, second_top, args.line)
    output = f"const HERO_SVG = `{svg}`;"
    if args.out:
        Path(args.out).write_text(svg, encoding="utf-8")
        print(f"hero svg -> {args.out} ({len(svg)} bytes)", file=sys.stderr)
    if args.js:
        print(output)
    elif not args.out:
        print(svg)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
