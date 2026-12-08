"""The pictures in docs/images: every one the docs show exists, none is left unused, the PNG
files carry nothing but pixels, and the wiring diagram agrees with the firmware's pins."""

import re
import struct
from pathlib import Path
from xml.dom import minidom

REPO = Path(__file__).resolve().parents[2]
IMAGES = REPO / "docs" / "images"
PAGES = [REPO / "README.md", *sorted((REPO / "docs").glob("*.md")), IMAGES / "README.md"]
PICTURE = re.compile(r"""(?:\]\(|src=")([^)"\s]+\.(?:png|svg|jpg|jpeg|gif))""")


def shown() -> dict[Path, list[str]]:
    """Every picture a page shows, as the file it points at, with the pages that show it."""
    found: dict[Path, list[str]] = {}
    for page in PAGES:
        for target in PICTURE.findall(page.read_text()):
            if re.match(r"[a-z]+://", target):
                continue
            found.setdefault((page.parent / target).resolve(), []).append(page.name)
    return found


def test_every_picture_the_docs_show_is_there_and_every_picture_is_shown():
    pictures = shown()
    assert pictures, "the docs show no pictures"
    missing = [str(p.relative_to(REPO)) for p in pictures if not p.is_file()]
    assert not missing, f"shown but missing: {missing}"
    here = {p.resolve() for p in IMAGES.iterdir() if p.suffix in {".png", ".svg", ".jpg", ".jpeg", ".gif"}}
    assert here == {p for p in pictures if p.parent == IMAGES.resolve()}, "a picture in docs/images that no page shows, or the reverse"
    # Each has its line in the folder's own page, which says how it was made.
    listed = set(re.findall(r"^\| `([^`]+)` \|", (IMAGES / "README.md").read_text(), re.M))
    assert listed == {p.name for p in here}


def test_every_picture_has_words_for_those_who_cannot_see_it():
    for page in PAGES:
        text = page.read_text()
        for alt, target in re.findall(r"!\[([^\]]*)\]\(([^)\s]+\.(?:png|svg))\)", text):
            assert len(alt) > 20, f"{page.name}: {target} needs a description"
        for tag in re.findall(r"<img\b[^>]*>", text):
            alt = re.search(r'alt="([^"]*)"', tag)
            assert alt and len(alt.group(1)) > 20, f"{page.name}: {tag[:60]} needs a description"


def chunks(png: bytes) -> list[str]:
    assert png[:8] == b"\x89PNG\r\n\x1a\n"
    kinds, i = [], 8
    while i < len(png):
        length, kind = struct.unpack(">I4s", png[i:i + 8])
        kinds.append(kind.decode("latin1"))
        i += 12 + length
    return kinds


def test_the_png_files_carry_nothing_but_pixels():
    """No text, time, location or camera fields: a screenshot's metadata could name the computer that made it."""
    pngs = sorted(IMAGES.glob("*.png"))
    assert pngs
    for path in pngs:
        data = path.read_bytes()
        extra = set(chunks(data)) - {"IHDR", "PLTE", "IDAT", "IEND", "tRNS", "sRGB", "gAMA", "pHYs"}
        assert not extra, f"{path.name} has {sorted(extra)}"
        assert len(data) < 600_000, f"{path.name} is {len(data) // 1024} KB"


def config_pins() -> dict[str, int]:
    text = (REPO / "firmware" / "esp32-kairos" / "config.h").read_text()
    return {name: int(value) for name, value in re.findall(r"^#define (\w+_PIN) (-?\d+)\b", text, re.M)}


def test_the_wiring_diagram_has_the_firmwares_pins():
    pins = config_pins()
    assert set(pins) == {"RING_PIN", "HAND_PIN", "TILT_PIN", "PAN_PIN", "BUTTON_PIN"}
    assert pins["PAN_PIN"] == -1, "the diagram and the guide show the third servo as optional, off by default"
    svg = (IMAGES / "diy-wiring.svg").read_text()
    doc = minidom.parseString(svg)
    words = " ".join(node.firstChild.data for node in doc.getElementsByTagName("text") if node.firstChild)
    said = doc.getElementsByTagName("desc")[0].firstChild.data
    guide = (REPO / "docs" / "diy-body.md").read_text()
    table = guide[guide.index("## Wiring"):guide.index("## Flashing")]

    # The same pins on the board in the picture, in its description and in the guide's table.
    drawn = sorted(int(n) for n in re.findall(r"GPIO (\d+)", words))
    assert drawn == sorted([pins["RING_PIN"], pins["HAND_PIN"], pins["TILT_PIN"], pins["BUTTON_PIN"], 27])
    for part, pin in [("resistor to", pins["RING_PIN"]), ("hand servo's signal goes to", pins["HAND_PIN"]),
                      ("tilt servo's to", pins["TILT_PIN"]), ("button sits between", pins["BUTTON_PIN"])]:
        assert f"{part} GPIO {pin}" in said, part
    for row, pin in [("Ring DIN", pins["RING_PIN"]), ("Hand servo signal", pins["HAND_PIN"]),
                     ("Tilt (nod) servo signal", pins["TILT_PIN"]), ("Button", pins["BUTTON_PIN"])]:
        line = next(line for line in table.splitlines() if line.startswith(f"| {row}"))
        assert f"GPIO {pin}" in line, line
    assert "pan servo's to GPIO 27" in said and "set PAN_PIN 27" in words and "GPIO 27, and set `PAN_PIN 27`" in table
    # The two parts that protect the ring, and where the power comes from.
    assert "330 Ω" in words and "1000 µF" in words and "5 V supply, 2 A" in words
    assert "330 Ω resistor" in table and "1000 µF capacitor" in table
    assert "330 ohm resistor" in said and "1000 microfarad capacitor" in said
    assert "supply's minus is joined to an ESP32 GND pin" in said and "all grounds are joined" in words


def test_the_wiring_diagram_is_a_plain_drawing():
    svg = (IMAGES / "diy-wiring.svg").read_text()
    assert svg.isascii()
    doc = minidom.parseString(svg)
    for tag in ("script", "image", "foreignObject", "metadata", "a", "use", "style"):
        assert not doc.getElementsByTagName(tag), tag
    assert not re.search(r"\bhref\s*=|https?://(?!www\.w3\.org/2000/svg\")", svg)
    assert doc.documentElement.getAttribute("role") == "img" and doc.getElementsByTagName("title")
