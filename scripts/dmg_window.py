#!/usr/bin/env python3
"""Give a disk image the window people expect: the app, an arrow and the Applications folder.

Usage: python3 -I scripts/dmg_window.py FILE.dmg

Finder keeps a folder window's size, icon places and picture in the folder's .DS_Store. The usual
way to make one is to have Finder arrange the window while a script watches, which needs a
person's permission and an unlocked screen, so release builds skip it (create-dmg's
--skip-jenkins) and their image opens to a bare list. This writes the file itself: it unpacks
FILE.dmg to a writable copy, adds the picture and the .DS_Store, and packs it again in place.
Run it before the image is signed, since it changes the image. No window opens.
"""
import ctypes
import os
import plistlib
import shutil
import struct
import subprocess
import sys
import tempfile
import time
from pathlib import Path

PICTURE = Path(__file__).resolve().parent / "dmg" / "background.tiff"
# In points, matched by the arrow in dmg/background.svg. The height includes the title bar.
WINDOW = (200, 120, 660, 408)
APP_AT, APPLICATIONS_AT = (180, 190), (480, 190)
ICON_SIZE, TEXT_SIZE = 128, 14
PAGE = 4096


def alias_and_bookmark(path):
    """Both kinds of saved reference to `path`: older Finders read the alias, newer the bookmark."""
    core = ctypes.CDLL("/System/Library/Frameworks/CoreServices.framework/CoreServices")
    for name in ("CFURLCreateFromFileSystemRepresentation", "CFURLCreateBookmarkData", "CFDataGetBytePtr"):
        getattr(core, name).restype = ctypes.c_void_p
    core.CFDataGetLength.restype = core.GetAliasSize.restype = ctypes.c_long
    raw = os.fsencode(path)

    ref = ctypes.create_string_buffer(80)
    handle = ctypes.POINTER(ctypes.c_void_p)()
    if core.FSPathMakeRef(raw, ref, None) or core.FSNewAlias(None, ref, ctypes.byref(handle)) or not handle:
        raise OSError(f"macOS made no alias to {path}")
    alias = ctypes.string_at(handle[0], core.GetAliasSize(handle))

    url = core.CFURLCreateFromFileSystemRepresentation(None, raw, ctypes.c_long(len(raw)), False)
    data = core.CFURLCreateBookmarkData(None, ctypes.c_void_p(url), ctypes.c_ulong(0), None, None, None)
    if not data:
        raise OSError(f"macOS made no bookmark to {path}")
    data = ctypes.c_void_p(data)
    return alias, ctypes.string_at(core.CFDataGetBytePtr(data), core.CFDataGetLength(data))


def record(name, code, kind, value):
    if kind == b"blob":
        value = struct.pack(">I", len(value)) + value
    return struct.pack(">I", len(name)) + name.encode("utf-16-be") + code + kind + value


def ds_store(app, alias, bookmark):
    """The .DS_Store of a folder that holds `app` and Applications, as bytes."""
    x, y, width, height = WINDOW
    window = {"WindowBounds": f"{{{{{x}, {y}}}, {{{width}, {height}}}}}", "ShowSidebar": False,
              "ContainerShowSidebar": False, "ShowToolbar": False, "ShowStatusBar": False,
              "ShowPathbar": False, "ShowTabView": False, "PreviewPaneVisibility": False}
    view = {"viewOptionsVersion": 1, "backgroundType": 2, "backgroundImageAlias": alias,
            "backgroundColorRed": 1.0, "backgroundColorGreen": 1.0, "backgroundColorBlue": 1.0,
            "iconSize": float(ICON_SIZE), "textSize": float(TEXT_SIZE), "gridSpacing": 100.0,
            "gridOffsetX": 0.0, "gridOffsetY": 0.0, "arrangeBy": "none", "labelOnBottom": True,
            "showIconPreview": True, "showItemInfo": False}
    pack = lambda d: plistlib.dumps(d, fmt=plistlib.FMT_BINARY)
    place = lambda at: struct.pack(">II", *at) + b"\xff" * 6 + b"\0\0"
    # Finder searches the records, so they go in its order: by name, then by code.
    entries = [(".", b"bwsp", b"blob", pack(window)), (".", b"icvl", b"type", b"icnv"),
               (".", b"icvp", b"blob", pack(view)), (".", b"pBBk", b"blob", bookmark),
               (".", b"vSrn", b"long", struct.pack(">I", 1)),
               ("Applications", b"Iloc", b"blob", place(APPLICATIONS_AT)), (app, b"Iloc", b"blob", place(APP_AT))]
    entries.sort(key=lambda e: (e[0].lower(), e[1]))
    leaf = struct.pack(">II", 0, len(entries)) + b"".join(record(*e) for e in entries)
    if len(leaf) > PAGE:
        raise ValueError(f"the window's records take {len(leaf)} bytes, more than one {PAGE}-byte page")

    # The file is a small allocator: blocks sized in powers of two, each at a multiple of its size
    # (offsets count from byte 4). Here block 0 is the index (2 KiB at 2048), block 1 the tree's
    # header (32 bytes at 32) and block 2 the tree's one page (at 4096). An address is the
    # offset with the size's power of two in its low bits.
    blocks = [2048 | 11, 32 | 5, PAGE | 12]
    index = struct.pack(">II", len(blocks), 0) + struct.pack(">256I", *blocks, *[0] * (256 - len(blocks)))
    index += struct.pack(">I", 1) + b"\x04DSDB" + struct.pack(">I", 1)
    # What is free, by power of two: 64 to 1024 between the blocks, and all from 8192 up.
    for power in range(32):
        free = [1 << power] if 6 <= power <= 10 or 13 <= power <= 30 else []
        index += struct.pack(f">I{len(free)}I", len(free), *free)
    tree = struct.pack(">5I", 2, 0, len(entries), 1, PAGE)
    out = bytearray(4 + 2 * PAGE)
    header = struct.pack(">I4sIII", 1, b"Bud1", 2048, 2048, 2048)
    for at, part in ((0, header), (4 + 32, tree), (4 + 2048, index), (4 + PAGE, leaf)):
        out[at:at + len(part)] = part
    return bytes(out)


def arrange(volume):
    """Add the picture and the window's layout to the mounted, writable `volume`."""
    apps = [p.name for p in volume.iterdir() if p.suffix == ".app"]
    if len(apps) != 1 or not (volume / "Applications").is_symlink():
        raise ValueError(f"expected one app and an Applications link in the image, found {sorted(os.listdir(volume))}")
    picture = volume / ".background" / PICTURE.name
    picture.parent.mkdir(exist_ok=True)
    picture.write_bytes(PICTURE.read_bytes())
    (volume / ".DS_Store").write_bytes(ds_store(apps[0], *alias_and_bookmark(picture)))
    # macOS's own log of changes to the volume, which nobody needs a copy of.
    shutil.rmtree(volume / ".fseventsd", ignore_errors=True)


def hdiutil(*args):
    subprocess.run(["hdiutil", *map(str, args)], check=True, stdout=subprocess.DEVNULL)


def detach(volume):
    # Spotlight or a virus scanner can hold a fresh volume for a moment.
    for wait in (1, 2, 4, 8, 0):
        if subprocess.run(["hdiutil", "detach", "-quiet", str(volume)]).returncode == 0:
            return
        time.sleep(wait)
    raise OSError(f"could not detach {volume}")


def main(argv):
    if len(argv) != 1 or not argv[0].endswith(".dmg") or not os.path.isfile(argv[0]):
        print("usage: python3 -I scripts/dmg_window.py FILE.dmg", file=sys.stderr)
        return 2
    dmg = Path(argv[0]).resolve()
    # The references to the picture keep the paths the volume and the unpacked image had when they were
    # made. Everyone who downloads the image could read those, and they have to fit in one page, so
    # both go in /tmp. The packed image is made beside the old one, so replacing it is a rename and
    # a failed run leaves the old one as it was.
    with tempfile.TemporaryDirectory(prefix="dmg.", dir="/tmp") as work, \
            tempfile.TemporaryDirectory(prefix=".dmg-window.", dir=dmg.parent) as beside:
        writable, volume, packed = Path(work, "rw.dmg"), Path(work, "volume"), Path(beside, "out.dmg")
        volume.mkdir()
        hdiutil("convert", dmg, "-format", "UDRW", "-o", writable)
        hdiutil("attach", writable, "-readwrite", "-nobrowse", "-noautoopen", "-noverify", "-mountpoint", volume)
        try:
            arrange(volume)
        finally:
            detach(volume)
        hdiutil("convert", writable, "-format", "UDZO", "-imagekey", "zlib-level=9", "-o", packed)
        os.replace(packed, dmg)
    print(f"dmg-window: {dmg.name} opens to the app beside Applications")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except (OSError, ValueError, subprocess.CalledProcessError) as e:
        sys.exit(f"dmg-window: {e}")
