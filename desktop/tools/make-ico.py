"""把 icon_512.png 转成多尺寸 Windows .ico（Pillow 自带 ICO 写出器，不需要额外依赖）。"""

import sys

from PIL import Image


def main() -> int:
    if len(sys.argv) < 3:
        print("用法：python make-ico.py <源 png> <输出 ico>", file=sys.stderr)
        return 2
    source, target = sys.argv[1], sys.argv[2]
    image = Image.open(source).convert("RGBA")
    sizes = [(n, n) for n in (16, 24, 32, 48, 64, 128, 256)]
    image.save(target, format="ICO", sizes=sizes)
    print(f"ico -> {target}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
