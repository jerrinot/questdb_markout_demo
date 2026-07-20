"""Build the game's pixel sprites, backdrop, overlays, and tiny WAV effects.

Character source art lives in ``game/art_source`` and is generated with
OpenAI ImageGen. This script deterministically removes excess resolution,
maps it to the game's palette, creates idle frames, and packs every runtime
asset. The environment and prop sprites are drawn directly at pixel scale.
"""

from __future__ import annotations

import json
import math
import struct
import wave
from collections import deque
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter

HERE = Path(__file__).parent
SOURCE = HERE / "art_source"
OUT = HERE / "static" / "assets"
OUT.mkdir(parents=True, exist_ok=True)

P = {
    "ink": "#0d1021", "shadow": "#15162f", "navy": "#1d2447",
    "purple": "#3a2864", "blue": "#24508a", "cyan": "#24d6df",
    "magenta": "#f43f9e", "gold": "#ffd166", "orange": "#ff8c42",
    "red": "#ef476f", "green": "#62e6a7", "white": "#f4f1de",
    "slate": "#8996b8", "brown": "#71413b", "tan": "#d9a066",
    "black": "#080914",
}
RUNTIME_PALETTE = [tuple(bytes.fromhex(v[1:])) for v in P.values()]
CHARACTERS = ["maker", "momentum", "contrarian", "random", "player"]
BOTS = CHARACTERS[:4]
EMOTIONS = ["happy", "sad", "taunt", "worried"]
ANIMATION_SOURCE = SOURCE / "animations"
ANIMATION_BACKGROUNDS = {
    "maker": "green",
    "momentum": "magenta",
    "contrarian": "green",
    "random": "green",
}
# ImageGen keeps each pose coherent but doesn't place every cell on an exact
# sprite-sheet registration. Most frames should be grounded; these two victory
# sequences intentionally leave the floor and need their authored arcade hop.
ANIMATION_OFFSETS = {
    ("maker", "happy"): [(0, 0), (0, -8), (0, -8), (0, 0)],
    ("momentum", "happy"): [(0, 0), (0, -8), (0, 0), (0, 0)],
}


def nearest_palette(r: int, g: int, b: int) -> tuple[int, int, int]:
    return min(RUNTIME_PALETTE, key=lambda c: (r-c[0])**2 + (g-c[1])**2 + (b-c[2])**2)


def palette_reduce(image: Image.Image) -> Image.Image:
    image = image.convert("RGBA")
    mapped = Image.new("RGBA", image.size)
    pixels = image.load()
    mapped.putdata([
        (*nearest_palette(r, g, b), 255) if a >= 72 else (0, 0, 0, 0)
        for y in range(image.height) for x in range(image.width)
        for r, g, b, a in (pixels[x, y],)
    ])
    return mapped


def dominant_bbox(image: Image.Image) -> tuple[int, int, int, int]:
    """Return the largest connected opaque shape, ignoring loose effect pixels."""
    alpha = image.getchannel("A")
    pixels = alpha.load()
    width, height = image.size
    seen = bytearray(width * height)
    largest: tuple[int, tuple[int, int, int, int]] | None = None
    for y in range(height):
        for x in range(width):
            start = y * width + x
            if seen[start] or pixels[x, y] < 72:
                continue
            pending = deque([(x, y)])
            seen[start] = 1
            count = 0
            left = right = x
            top = bottom = y
            while pending:
                px, py = pending.popleft()
                count += 1
                left, right = min(left, px), max(right, px)
                top, bottom = min(top, py), max(bottom, py)
                for nx, ny in ((px - 1, py), (px + 1, py), (px, py - 1), (px, py + 1)):
                    if nx < 0 or nx >= width or ny < 0 or ny >= height:
                        continue
                    index = ny * width + nx
                    if not seen[index] and pixels[nx, ny] >= 72:
                        seen[index] = 1
                        pending.append((nx, ny))
            candidate = (count, (left, top, right + 1, bottom + 1))
            if largest is None or candidate[0] > largest[0]:
                largest = candidate
    if largest is None:
        raise ValueError("animation frame contains no opaque character")
    return largest[1]


def anchor_animation_frame(image: Image.Image, offset: tuple[int, int] = (0, 0)) -> Image.Image:
    """Remove accidental sheet jitter while preserving pose and loose effects."""
    left, _top, right, bottom = dominant_bbox(image)
    dx = round(24 + offset[0] - (left + right) / 2)
    dy = 46 + offset[1] - bottom
    anchored = Image.new("RGBA", image.size)
    anchored.paste(image, (dx, dy), image)
    return anchored


def pixel_character_image(image: Image.Image, label: str) -> Image.Image:
    image = image.convert("RGBA")
    mask = image.getchannel("A").point(lambda a: 255 if a >= 48 else 0)
    box = mask.getbbox()
    if not box:
        raise ValueError(f"no visible character pixels in {label}")
    image = image.crop(box)
    image.thumbnail((42, 44), Image.Resampling.LANCZOS)
    tiny = Image.new("RGBA", (48, 48))
    tiny.alpha_composite(image, ((48-image.width)//2, 46-image.height))
    return palette_reduce(tiny)


def pixel_character(path: Path) -> Image.Image:
    return pixel_character_image(Image.open(path), str(path))


def remove_imagegen_background(image: Image.Image, kind: str) -> Image.Image:
    """Turn ImageGen's flat chroma key transparent."""
    image = image.convert("RGB")
    width, height = image.size
    pixels = list(
        image.get_flattened_data() if hasattr(image, "get_flattened_data") else image.getdata()
    )

    if kind == "magenta":
        background = [
            min(r, b) > 105 and min(r, b) > g * 1.45 and abs(r - b) < 105
            for r, g, b in pixels
        ]
    elif kind == "green":
        background = [
            g > 100 and g > r * 1.45 and g > b * 1.45
            for r, g, b in pixels
        ]
    else:
        raise ValueError(f"unknown ImageGen background: {kind}")

    # Pull the mask two source pixels under the antialiased edge so keyed color
    # cannot turn into a bright halo after the 48px palette reduction.
    mask = Image.new("L", (width, height))
    mask.putdata([255 if value else 0 for value in background])
    mask = mask.filter(ImageFilter.MaxFilter(5))
    alpha = mask.point(lambda value: 255 - value)
    isolated = image.convert("RGBA")
    isolated.putalpha(alpha)
    return isolated


def reaction_animations(name: str) -> dict[str, list[Image.Image]]:
    path = ANIMATION_SOURCE / f"{name}.png"
    source = remove_imagegen_background(Image.open(path), ANIMATION_BACKGROUNDS[name])
    animations = {}
    for row, emotion in enumerate(EMOTIONS):
        frames = []
        for column in range(4):
            # Resize the full grid cell rather than recropping each pose. That
            # preserves the authored jump height, squash, and shared baseline.
            left = round(column * source.width / 4)
            right = round((column + 1) * source.width / 4)
            top = round(row * source.height / 4)
            bottom = round((row + 1) * source.height / 4)
            cell = source.crop((left, top, right, bottom)).resize(
                (48, 48), Image.Resampling.LANCZOS
            )
            offsets = ANIMATION_OFFSETS.get((name, emotion), [(0, 0)] * 4)
            frames.append(anchor_animation_frame(palette_reduce(cell), offsets[column]))
        animations[emotion] = frames
    return animations


def make_characters() -> None:
    missing = [str(SOURCE / f"{name}.png") for name in CHARACTERS if not (SOURCE / f"{name}.png").exists()]
    missing.extend(
        str(ANIMATION_SOURCE / f"{name}.png")
        for name in BOTS if not (ANIMATION_SOURCE / f"{name}.png").exists()
    )
    if missing:
        raise FileNotFoundError("OpenAI character source art is missing: " + ", ".join(missing))
    sheet = Image.new("RGBA", (48 * 4, 48 * (len(CHARACTERS) + len(BOTS) * len(EMOTIONS))))
    offsets = [(0, 1), (0, 0), (1, 0), (0, 0)]
    for row, name in enumerate(CHARACTERS):
        base = pixel_character(SOURCE / f"{name}.png")
        for frame, (dx, dy) in enumerate(offsets):
            cell = Image.new("RGBA", (48, 48))
            cell.alpha_composite(base, (dx, dy))
            sheet.alpha_composite(cell, (frame * 48, row * 48))
    for bot, name in enumerate(BOTS):
        animations = reaction_animations(name)
        for emotion, frames in animations.items():
            row = len(CHARACTERS) + bot * len(EMOTIONS) + EMOTIONS.index(emotion)
            for frame, cell in enumerate(frames):
                sheet.alpha_composite(cell, (frame * 48, row * 48))
    sheet.save(OUT / "characters.png", optimize=True)


def prop_frame(index: int) -> Image.Image:
    im = Image.new("RGBA", (32, 32))
    d = ImageDraw.Draw(im)
    if index < 4:  # spinning coin
        widths = [14, 8, 4, 8]
        w = widths[index]
        d.ellipse((16-w//2, 7, 16+w//2, 25), fill=P["gold"], outline=P["orange"], width=2)
        if w > 6:
            d.rectangle((15, 11, 17, 20), fill=P["white"])
    elif index == 4:  # rocket
        d.polygon([(7, 24), (20, 7), (26, 5), (24, 12), (11, 27)], fill=P["white"])
        d.polygon([(7, 24), (4, 29), (12, 26)], fill=P["orange"])
        d.rectangle((17, 11, 20, 14), fill=P["cyan"])
    elif index == 5:  # skull
        d.rectangle((8, 8, 24, 21), fill=P["white"])
        d.rectangle((11, 12, 14, 16), fill=P["ink"]); d.rectangle((19, 12, 22, 16), fill=P["ink"])
        d.rectangle((13, 21, 21, 25), fill=P["white"]); d.rectangle((16, 20, 17, 23), fill=P["ink"])
    elif index == 6:  # rising candle fragment
        d.rectangle((14, 5, 16, 28), fill=P["green"]); d.rectangle((9, 10, 21, 23), fill=P["green"])
    elif index == 7:
        d.rectangle((15, 4, 17, 27), fill=P["red"]); d.polygon([(7, 8), (25, 20), (18, 27)], fill=P["red"])
    elif 8 <= index <= 11:  # fish flop
        phase = index - 8
        y = 14 + (phase % 2) * 2
        d.ellipse((6, y-6, 24, y+6), fill=P["cyan"], outline=P["white"])
        d.polygon([(7, y), (1, y-7+phase), (1, y+7-phase)], fill=P["magenta"])
        d.rectangle((20, y-2, 22, y), fill=P["ink"])
    elif index == 12:  # plate, knife and fork
        d.ellipse((5, 14, 27, 26), fill=P["white"], outline=P["slate"], width=2)
        d.rectangle((2, 9, 4, 27), fill=P["slate"]); d.rectangle((28, 9, 30, 27), fill=P["slate"])
        for x in (27, 29, 31): d.rectangle((x, 7, x, 12), fill=P["slate"])
    elif 13 <= index <= 16:  # circling shark
        flip = (index - 13) >= 2
        d.polygon([(4, 17), (12, 10), (25, 13), (29, 18), (22, 21), (10, 21)], fill=P["slate"])
        d.polygon([(15, 11), (18, 4), (21, 13)], fill=P["slate"])
        d.rectangle((22, 14, 23, 15), fill=P["red"])
        if flip: im = im.transpose(Image.Transpose.FLIP_LEFT_RIGHT)
    elif index == 17:  # cracked visor
        d.line([(5, 5), (14, 13), (11, 18), (18, 22), (16, 29)], fill=P["cyan"], width=2)
        d.line([(14, 13), (23, 8)], fill=P["white"], width=2)
    elif index == 18:  # speech-bubble tile
        d.rounded_rectangle((2, 4, 29, 24), 4, fill=P["white"], outline=P["magenta"], width=2)
        d.polygon([(8, 23), (7, 30), (14, 24)], fill=P["white"])
    elif index == 19:  # order projectile
        d.polygon([(3, 13), (22, 13), (22, 8), (30, 16), (22, 24), (22, 19), (3, 19)], fill=P["cyan"])
        d.rectangle((5, 15, 19, 16), fill=P["white"])
    elif index == 20:  # chips
        d.rectangle((7, 19, 25, 24), fill=P["magenta"], outline=P["white"])
        d.rectangle((9, 13, 27, 18), fill=P["gold"], outline=P["orange"])
        d.rectangle((6, 7, 24, 12), fill=P["cyan"], outline=P["white"])
    return im


def make_props() -> None:
    frames = [prop_frame(i) for i in range(21)]
    sheet = Image.new("RGBA", (32 * len(frames), 32))
    for i, frame in enumerate(frames):
        sheet.alpha_composite(frame, (i * 32, 0))
    sheet.save(OUT / "props.png", optimize=True)
    frames[0].resize((64, 64), Image.Resampling.NEAREST).save(OUT / "favicon.png", optimize=True)


def make_background() -> None:
    im = Image.new("RGB", (480, 270), P["ink"])
    d = ImageDraw.Draw(im)
    # Night windows and a deliberately blocky city skyline.
    d.rectangle((0, 16, 479, 132), fill=P["shadow"], outline=P["purple"], width=3)
    for x in range(8, 480, 38):
        h = 35 + ((x * 7) % 55)
        d.rectangle((x, 132-h, x+29, 132), fill=P["navy"])
        for wx in range(x+5, x+27, 8):
            for wy in range(137-h, 126, 11):
                if (wx + wy) % 3: d.rectangle((wx, wy, wx+2, wy+3), fill=P["gold"])
    d.line((0, 132, 479, 132), fill=P["cyan"], width=2)
    # Recessed jumbotron mount and neon conduits.
    d.rectangle((101, 27, 374, 132), fill=P["black"], outline=P["magenta"], width=3)
    d.rectangle((107, 33, 368, 126), fill=P["ink"], outline=P["cyan"], width=2)
    d.line((0, 50, 91, 50, 101, 65), fill=P["purple"], width=3)
    d.line((384, 65, 395, 50, 479, 50), fill=P["purple"], width=3)
    # Trading-floor checkerboard and five chunky desk silhouettes.
    d.rectangle((0, 134, 479, 269), fill=P["shadow"])
    for y in range(134, 270, 16):
        for x in range(0, 480, 24):
            if (x//24 + y//16) % 2: d.rectangle((x, y, x+23, y+15), fill=P["navy"])
    for x, y in ((28, 145), (405, 145), (28, 205), (405, 205), (210, 204)):
        d.polygon([(x, y), (x+48, y), (x+55, y+20), (x-7, y+20)], fill=P["purple"], outline=P["cyan"])
        d.rectangle((x+4, y+20, x+44, y+38), fill=P["black"], outline=P["magenta"])
        d.rectangle((x+13, y+4, x+35, y+13), fill=P["ink"], outline=P["gold"])
    # Side cabinet panels create an arcade-cabinet silhouette at a glance.
    d.rectangle((2, 136, 96, 267), outline=P["magenta"], width=2)
    d.rectangle((383, 136, 477, 267), outline=P["cyan"], width=2)
    im.resize((960, 540), Image.Resampling.NEAREST).save(OUT / "background.png", optimize=True)


def make_scanlines() -> None:
    im = Image.new("RGBA", (4, 4))
    ImageDraw.Draw(im).line((0, 3, 3, 3), fill=(0, 0, 0, 62))
    im.save(OUT / "scanlines.png", optimize=True)


def write_tone(name: str, notes: list[tuple[float, float]], volume: float = .25) -> None:
    rate = 22_050
    frames = bytearray()
    for freq, duration in notes:
        count = int(rate * duration)
        for i in range(count):
            envelope = min(1, i / 80, (count-i) / 180)
            sample = volume * envelope * (1 if math.sin(2 * math.pi * freq * i / rate) >= 0 else -1)
            frames.extend(struct.pack("<h", int(sample * 32767)))
    with wave.open(str(OUT / name), "wb") as wav:
        wav.setparams((1, 2, rate, 0, "NONE", "not compressed"))
        wav.writeframes(frames)


def make_sounds() -> None:
    write_tone("click.wav", [(330, .035), (440, .03)], .16)
    write_tone("trade.wav", [(180, .04), (360, .06), (720, .08)], .20)
    write_tone("win.wav", [(523, .08), (659, .08), (784, .08), (1047, .18)], .22)
    write_tone("spread.wav", [(260, .08), (240, .12)], .16)
    write_tone("rekt.wav", [(220, .08), (165, .10), (110, .22)], .23)


def main() -> None:
    make_characters()
    make_props()
    make_background()
    make_scanlines()
    make_sounds()
    (OUT / "manifest.json").write_text(json.dumps({
        "characters": {name: {"row": row, "frames": 4} for row, name in enumerate(CHARACTERS)},
        "emotions": {
            name: {
                emotion: {
                    "row": len(CHARACTERS) + bot * len(EMOTIONS) + emotion_index,
                    "frames": list(range(
                        (len(CHARACTERS) + bot * len(EMOTIONS) + emotion_index) * 4,
                        (len(CHARACTERS) + bot * len(EMOTIONS) + emotion_index + 1) * 4,
                    )),
                }
                for emotion_index, emotion in enumerate(EMOTIONS)
            }
            for bot, name in enumerate(BOTS)
        },
        "props": {"coin": [0, 1, 2, 3], "rocket": 4, "skull": 5, "candle": [6, 7],
                  "fish": [8, 9, 10, 11], "plate": 12, "shark": [13, 14, 15, 16],
                  "crack": 17, "bubble": 18, "projectile": 19, "chips": 20},
    }, indent=2) + "\n")
    print(f"wrote reproducible runtime assets to {OUT}")


if __name__ == "__main__":
    main()
