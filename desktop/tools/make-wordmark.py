"""从标题图裁出完整字标（去掉透明留白），用于侧栏顶部的品牌位。

用法：python make-wordmark.py <标题图> <输出 png>
"""

import sys

from PIL import Image

TARGET_WIDTH = 1200


def main() -> int:
    if len(sys.argv) < 3:
        print("用法：python make-wordmark.py <标题图> <输出 png>", file=sys.stderr)
        return 2
    source, target = sys.argv[1], sys.argv[2]
    image = Image.open(source).convert("RGBA")
    alpha = image.getchannel("A")
    bbox = alpha.getbbox()
    if bbox is None:
        print("标题图是全透明的，没法裁字标", file=sys.stderr)
        return 1
    wordmark = image.crop(bbox)
    scale = TARGET_WIDTH / wordmark.size[0]
    wordmark = wordmark.resize((TARGET_WIDTH, max(1, round(wordmark.size[1] * scale))), Image.LANCZOS)
    wordmark.save(target)
    print(f"wordmark -> {target} {wordmark.size}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
