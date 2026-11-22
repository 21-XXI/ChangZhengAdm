"""从标题图里裁出左上角 logo（红色方块里的头像），做成 256x256 的透明 PNG。

用法：python make-logo.py <标题图> <输出 png>
"""

import sys

from PIL import Image

MAX_SCAN = 2  # 采样步长，够快也够准


def main() -> int:
    if len(sys.argv) < 3:
        print("用法：python make-logo.py <标题图> <输出 png>", file=sys.stderr)
        return 2
    source, target = sys.argv[1], sys.argv[2]
    image = Image.open(source).convert("RGBA")
    width, height = image.size
    pixels = image.load()

    # 标题图左边是"红色方块 + 白发红瞳"的方形头像：找红色占优像素的包围盒
    min_x, min_y, max_x, max_y = width, height, -1, -1
    for y in range(0, height, MAX_SCAN):
        for x in range(0, width // 2, MAX_SCAN):
            r, g, b, a = pixels[x, y]
            if a > 200 and r > 80 and r > g * 1.8 and r > b * 1.8:
                min_x, min_y = min(min_x, x), min(min_y, y)
                max_x, max_y = max(max_x, x), max(max_y, y)
    if max_x < 0:
        print("没在标题图左半边找到红色方块", file=sys.stderr)
        return 1

    pad = 12
    box = (max(0, min_x - pad), max(0, min_y - pad), min(width, max_x + pad), min(height, max_y + pad))
    logo = image.crop(box)
    side = max(logo.size)
    canvas = Image.new("RGBA", (side, side), (0, 0, 0, 0))
    canvas.paste(logo, ((side - logo.size[0]) // 2, (side - logo.size[1]) // 2))
    canvas.resize((256, 256), Image.LANCZOS).save(target)
    print(f"logo -> {target}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
