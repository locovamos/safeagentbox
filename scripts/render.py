"""Turns the screens captured by scripts/screenshots.js into pictures.

Usage: python scripts/render.py <folder with screens.json and story-*.json> <output folder>

The frames are what the launcher really wrote to the terminal, escape codes
included. They are drawn the way Windows Terminal shows them by default: the
Cascadia Mono font on the "Campbell" colour scheme, inside a plain window.

  screens.json  single screens      -> <name>.png  (for the README)
  story-*.json  screens in sequence -> <name>.gif  (one whole run, animated)
"""

import glob
import json
import os
import re
import sys

from PIL import Image, ImageChops, ImageDraw, ImageFont

# Windows Terminal's default colour scheme, named "Campbell".
CAMPBELL = [
    "#0C0C0C", "#C50F1F", "#13A10E", "#C19C00", "#0037DA", "#881798", "#3A96DD", "#CCCCCC",
    "#767676", "#E74856", "#16C60C", "#F9F1F5", "#3B78FF", "#B4009E", "#61D6D7", "#F2F2F2",
]
BACKGROUND, BORDER, TITLE = "#0C0C0C", "#3D3D3D", "#A0A0A0"
DOTS = ["#FF5F56", "#FFBD2E", "#27C93F"]

CSI = re.compile(r"\x1b\[([0-9;?]*)([A-Za-z])")  # "ESC [ numbers letter": "m" sets colour and style, the rest moves or clears


def rgb(value):
    return tuple(int(value[i : i + 2], 16) for i in (1, 3, 5))


def color_of(fg, bold, dim):
    """fg: None (the default foreground), 0..15, or "grey" (the fixed grey the UI asks for
    by its 256-colour number); bold also brightens; dim fades into the background."""
    if fg == "grey":
        return rgb("#8A8A8A")
    index = (15 if bold else 7) if fg is None else fg + (8 if bold and fg < 8 else 0)
    color = rgb(CAMPBELL[index])
    if dim:
        background = rgb(BACKGROUND)
        color = tuple(round(b + 0.62 * (c - b)) for b, c in zip(background, color))
    return color


def parse(frame):
    """A frame -> a list of lines, each a list of (character, fg, bold, dim)."""
    lines = []
    for raw in frame.replace("\r", "").split("\n"):
        cells, fg, bold, dim, start = [], None, False, False, 0
        for match in CSI.finditer(raw):
            cells += [(ch, fg, bold, dim) for ch in raw[start : match.start()]]
            start = match.end()
            if match.group(2) != "m":
                continue  # moving or clearing the cursor leaves nothing on screen
            codes = (match.group(1) or "0").split(";")
            at = 0
            while at < len(codes):
                code = int(codes[at] or 0)
                at += 1
                if code == 38 and codes[at : at + 1] == ["5"]:  # a 256-colour foreground: 38;5;N
                    fg, dim = ("grey" if codes[at + 1 : at + 2] == ["245"] else None), False
                    at += 2
                elif code == 0:
                    fg, bold, dim = None, False, False
                elif code == 1:
                    bold = True
                elif code == 2:
                    dim = True
                elif 30 <= code <= 37:
                    fg, dim = code - 30, False
                elif 90 <= code <= 97:
                    fg, dim = code - 30 + 8, False
                elif code == 39:
                    fg = None
        cells += [(ch, fg, bold, dim) for ch in raw[start:]]
        while cells and cells[-1][0] == " ":
            cells.pop()  # trailing spaces are invisible and would only make the picture wider
        lines.append(cells)
    while lines and not lines[-1]:
        lines.pop()
    return lines


def find_font_file():
    windows = os.environ.get("WINDIR") or os.environ.get("SystemRoot") or r"C:\Windows"
    for candidate in (
        os.path.join(windows, "Fonts", "CascadiaMono.ttf"),  # Windows Terminal's default font
        os.path.join(windows, "Fonts", "consola.ttf"),
        "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",
        "/System/Library/Fonts/Menlo.ttc",
    ):
        if os.path.exists(candidate):
            return candidate
    raise SystemExit("No monospace font found for the pictures (looked for Cascadia Mono, Consolas, DejaVu Sans Mono, Menlo).")


class Style:
    """One text size: large for the still pictures, smaller so the animation stays light.
    `caption` is the window title's size relative to the text."""

    def __init__(self, size, font_file, caption=0.5):
        self.size = size
        self.font = ImageFont.truetype(font_file, size)
        self.small = ImageFont.truetype(font_file, max(11, round(size * caption)))
        self.cell = round(self.font.getlength("M"))  # a monospace font: every character is this wide
        self.line_height = round(size * 1.32)
        self.baseline = round(size * 1.04)

    def window(self, lines, title, columns=None, rows=None):
        """`columns` and `rows` fix the terminal size, so that screens of different lengths
        fit in the same window (the animation); by default the window hugs its content."""
        pad, header = self.cell, round(self.size * 0.92)
        columns = max(len(line) for line in lines) if columns is None else columns
        rows = len(lines) if rows is None else rows
        width, height = pad * 2 + columns * self.cell, header + pad * 2 + rows * self.line_height
        border = max(1, round(self.size / 20))

        picture = Image.new("RGBA", (width + 2 * border, height + 2 * border), (0, 0, 0, 0))
        draw = ImageDraw.Draw(picture)
        draw.rounded_rectangle(
            [0, 0, width + 2 * border - 1, height + 2 * border - 1],
            radius=round(self.size * 0.42),
            fill=BACKGROUND,
            outline=BORDER,
            width=border,
        )
        # The window title, as a terminal shows it.
        radius, gap, x = round(self.size * 0.115), round(self.size * 0.42), round(pad * 0.9)
        for dot in DOTS:
            draw.ellipse([x, header // 2 - radius, x + 2 * radius, header // 2 + radius], fill=dot)
            x += gap
        draw.text((x + round(self.size * 0.3), header // 2), title, font=self.small, fill=TITLE, anchor="lm")

        stroke = round(self.size * 0.034)  # bold text: the font file has no bold variant
        for row, line in enumerate(lines):
            top = header + pad + row * self.line_height
            for column, (ch, fg, bold, dim) in enumerate(line):
                if ch == " ":
                    continue
                color = color_of(fg, bold, dim)
                draw.text(
                    (pad + column * self.cell, top + self.baseline),
                    ch,
                    font=self.font,
                    fill=color,
                    anchor="ls",
                    stroke_width=stroke if bold else 0,
                    stroke_fill=color,
                )
        return picture


def stills(folder, output, font_file):
    """One PNG per screen. Large on purpose, so it stays sharp when the page scales it down."""
    style = Style(40, font_file)
    for shot in json.load(open(os.path.join(folder, "screens.json"), encoding="utf-8")):
        with open(os.path.join(folder, shot["file"]), encoding="utf-8") as handle:
            lines = parse(handle.read())
        target = os.path.join(output, shot["name"] + ".png")
        style.window(lines, shot["title"]).save(target, optimize=True)
        yield f"  {shot['name']}.png  {os.path.getsize(target) // 1024} KB"


def over(picture, background):
    """The picture laid on a solid colour: what a page with that background would show."""
    base = Image.new("RGBA", picture.size, background + (255,))
    return Image.alpha_composite(base, picture.convert("RGBA")).convert("RGB")


def animation(folder, output, font_file, story_file):
    """A story (story-*.json) as one looping GIF: a single terminal window in which the screens
    change, as in a real session. The format has 256 colours and one see-through colour, so the
    text is smaller than in the stills and only the corners outside the window are clear."""
    name = os.path.basename(story_file)[len("story-") : -len(".json")]  # story-demo.json -> demo
    with open(story_file, encoding="utf-8") as handle:
        story = json.load(handle)
    screens = []
    for step in story:
        with open(os.path.join(folder, step["file"]), encoding="utf-8") as handle:
            screens.append((step, parse(handle.read())))
    style = Style(22, font_file, caption=0.7)
    columns = max(len(line) for _, lines in screens for line in lines)
    rows = max(len(lines) for _, lines in screens)
    frames = [style.window(lines, step["title"], columns, rows) for step, lines in screens]

    # One palette for every frame, made of the colours the frames use most.
    sheet = Image.new("RGB", (frames[0].width, frames[0].height * len(frames)))
    for i, frame in enumerate(frames):
        sheet.paste(frame.convert("RGB"), (0, i * frame.height))
    common = [color for _, color in sorted(sheet.getcolors(sheet.width * sheet.height), reverse=True)[:255]]
    clear = (255, 0, 255)  # never drawn, so it can stand for "see-through"
    palette = Image.new("P", (1, 1))
    palette.putpalette([channel for color in common for channel in color] + list(clear) * (256 - len(common)))

    stored = []  # [picture, how long it stays in ms, the frame it must look like]
    for (step, _), frame in zip(screens, frames):
        picture = frame.convert("RGB").quantize(palette=palette, dither=Image.Dither.NONE)
        outside = frame.getchannel("A").point(lambda alpha: 255 if alpha == 0 else 0)
        picture.paste(255, mask=outside)
        picture.info["transparency"] = 255
        if stored and stored[-1][0].tobytes() == picture.tobytes():
            stored[-1][1] += step["ms"]  # a screen that did not change only stays longer
        else:
            stored.append([picture, step["ms"], frame])

    target = os.path.join(output, f"{name}.gif")
    stored[0][0].save(
        target,
        save_all=True,
        append_images=[s[0] for s in stored[1:]],
        duration=[s[1] for s in stored],
        loop=0,
        disposal=1,
    )

    # Read it back: the format's colour limit must not have changed what is shown.
    # Anti-aliased edges may land on a neighbouring shade; whole areas may not.
    with Image.open(target) as gif:
        shown = []
        for i in range(gif.n_frames):
            gif.seek(i)
            shown.append(gif.convert("RGBA"))
    off = 0
    for picture, (_, _, frame) in zip(shown, stored):
        for background in ((255, 255, 255), (13, 17, 23)):  # the light and the dark GitHub theme
            difference = ImageChops.difference(over(picture, background), over(frame, background)).convert("L")
            off += difference.point(lambda value: 255 if value > 32 else 0).histogram()[255]
    pixels = frames[0].width * frames[0].height * len(stored)
    if len(shown) != len(stored) or off > pixels // 1000:
        raise SystemExit(f"{name}.gif does not show what was drawn: {len(shown)} of {len(stored)} frames, {off} of {pixels} pixels off by more than 32/255.")

    seconds = sum(step["ms"] for step in story) / 1000
    yield f"  {name}.gif  {frames[0].width}x{frames[0].height}, {len(story)} screens, {seconds:.0f} s, {os.path.getsize(target) // 1024} KB  ({off} of {pixels} pixels off by more than 32/255)"


def main():
    if len(sys.argv) != 3:
        raise SystemExit(__doc__)
    folder, output = sys.argv[1:]
    font_file = find_font_file()
    os.makedirs(output, exist_ok=True)
    for line in stills(folder, output, font_file):
        print(line)
    for story_file in sorted(glob.glob(os.path.join(folder, "story-*.json"))):
        for line in animation(folder, output, font_file, story_file):
            print(line)


if __name__ == "__main__":
    main()
