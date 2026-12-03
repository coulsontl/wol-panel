"""生成 PWA 图标（橙底白色电源开关符号）。"""

import os

from PIL import Image, ImageDraw

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT_DIR = os.path.join(BASE_DIR, "static", "icons")
SUPERSAMPLE = 4


def gradient(size, top, bottom):
    strip = Image.new("RGB", (1, size))
    pixels = strip.load()
    for y in range(size):
        ratio = y / max(1, size - 1)
        pixels[0, y] = tuple(
            int(start + (end - start) * ratio) for start, end in zip(top, bottom)
        )
    return strip.resize((size, size), Image.Resampling.BICUBIC)


def draw_power(draw, canvas, scale=1.0):
    center_x = canvas / 2
    center_y = canvas * 0.55
    radius = canvas * 0.3 * scale
    width = max(1, int(canvas * 0.062 * scale))
    box = [center_x - radius, center_y - radius, center_x + radius, center_y + radius]
    draw.arc(box, start=300, end=240, fill="white", width=width)
    top_y = center_y - radius * 1.18
    draw.line([(center_x, top_y), (center_x, center_y)], fill="white", width=width)
    for line_y in (top_y, center_y):
        draw.ellipse(
            [center_x - width / 2, line_y - width / 2, center_x + width / 2, line_y + width / 2],
            fill="white",
        )


def make_icon(final_size, rounded=True, maskable=False):
    canvas = final_size * SUPERSAMPLE
    image = gradient(canvas, (246, 160, 94), (212, 92, 24)).convert("RGBA")
    draw = ImageDraw.Draw(image)
    draw_power(draw, canvas, scale=0.74 if maskable else 1.0)

    if rounded:
        mask = Image.new("L", (canvas, canvas), 0)
        ImageDraw.Draw(mask).rounded_rectangle(
            [0, 0, canvas - 1, canvas - 1],
            radius=int(canvas * 0.22),
            fill=255,
        )
        image.putalpha(mask)

    return image.resize((final_size, final_size), Image.Resampling.LANCZOS)


def main():
    os.makedirs(OUT_DIR, exist_ok=True)
    outputs = {
        "icon-192.png": make_icon(192, rounded=True),
        "icon-512.png": make_icon(512, rounded=True),
        "icon-maskable-512.png": make_icon(512, rounded=False, maskable=True),
        "apple-touch-icon-180.png": make_icon(180, rounded=False),
        "favicon-64.png": make_icon(64, rounded=True),
    }
    for name, image in outputs.items():
        image.save(os.path.join(OUT_DIR, name), optimize=True)
        print(f"wrote {name}")


if __name__ == "__main__":
    main()
