"""Tests for scripts/dmg_window.py. Those that mount a disk image run only on CI's Mac."""
import getpass
import os
import plistlib
import struct
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "dmg_window.py"
sys.path.insert(0, str(SCRIPT.parent))
import dmg_window  # noqa: E402


def read_ds_store(data):
    """{(name, code): value}, found the way Finder does: header, index, tree, page."""
    body = data[4:]
    one, magic, index_at, index_size, again = struct.unpack_from(">I4sIII", data)
    assert (one, magic, again) == (1, b"Bud1", index_at), "not a .DS_Store"
    index = body[index_at:index_at + index_size]
    count = struct.unpack_from(">I", index)[0]
    addresses = struct.unpack_from(f">{count}I", index, 8)
    block = lambda n: body[addresses[n] & ~31:][:1 << (addresses[n] & 31)]
    assert index[8 + 1024:8 + 1024 + 9] == b"\0\0\0\x01\x04DSDB"
    root, _levels, total, _nodes, _page = struct.unpack_from(">5I", block(struct.unpack_from(">I", index, 8 + 1024 + 9)[0]))
    page = block(root)
    child, entries = struct.unpack_from(">II", page)
    assert (child, entries) == (0, total)
    found, at = {}, 8
    for _ in range(entries):
        n = struct.unpack_from(">I", page, at)[0]
        name = page[at + 4:at + 4 + 2 * n].decode("utf-16-be")
        at += 4 + 2 * n
        code, kind = page[at:at + 4].decode(), page[at + 4:at + 8]
        at += 8
        size = 4
        if kind == b"blob":
            size = struct.unpack_from(">I", page, at)[0]
            at += 4
        found[name, code] = page[at:at + size]
        at += size
    return found


def volume_in(folder, *apps):
    volume = Path(folder, "volume")
    volume.mkdir()
    for app in apps:
        (volume / app).mkdir()
    (volume / "Applications").symlink_to("/Applications")
    return volume


@unittest.skipUnless(sys.platform == "darwin", "makes macOS file references")
class Layout(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = tmp.name

    def test_the_window_shows_the_app_beside_applications_over_the_picture(self):
        volume = volume_in(self.tmp, "Yoke.app")
        dmg_window.arrange(volume)
        found = read_ds_store((volume / ".DS_Store").read_bytes())
        self.assertEqual(list(found), [(".", "bwsp"), (".", "icvl"), (".", "icvp"), (".", "pBBk"), (".", "vSrn"),
                                       ("Applications", "Iloc"), ("Yoke.app", "Iloc")])
        self.assertEqual(struct.unpack(">II", found["Yoke.app", "Iloc"][:8]), (180, 190))
        self.assertEqual(struct.unpack(">II", found["Applications", "Iloc"][:8]), (480, 190))
        window = plistlib.loads(found[".", "bwsp"])
        self.assertEqual(window["WindowBounds"], "{{200, 120}, {660, 408}}")
        self.assertFalse(window["ShowSidebar"] or window["ShowToolbar"])
        self.assertEqual(found[".", "icvl"], b"icnv")
        view = plistlib.loads(found[".", "icvp"])
        self.assertEqual((view["backgroundType"], view["iconSize"], view["arrangeBy"]), (2, 128.0, "none"))
        self.assertIn(b"background.tiff", view["backgroundImageAlias"])
        self.assertIn(b"background.tiff", found[".", "pBBk"])
        self.assertEqual((volume / ".background/background.tiff").read_bytes(),
                         (SCRIPT.parent / "dmg/background.tiff").read_bytes())

    def test_refuses_an_image_it_cannot_lay_out(self):
        for apps in ((), ("Yoke.app", "Other.app")):
            with self.subTest(apps=apps), tempfile.TemporaryDirectory() as tmp:
                volume = volume_in(tmp, *apps)
                with self.assertRaisesRegex(ValueError, "expected one app"):
                    dmg_window.arrange(volume)
                self.assertFalse((volume / ".DS_Store").exists())
        volume = volume_in(self.tmp, "Yoke.app")
        (volume / "Applications").unlink()
        with self.assertRaisesRegex(ValueError, "Applications link"):
            dmg_window.arrange(volume)

    def test_wants_one_existing_dmg(self):
        for args in ([], ["missing.dmg"], [str(SCRIPT)]):
            with self.subTest(args=args):
                run = subprocess.run([sys.executable, "-I", str(SCRIPT), *args], capture_output=True, text=True)
                self.assertEqual((run.returncode, run.stderr[:6]), (2, "usage:"))


@unittest.skipUnless(sys.platform == "darwin" and os.environ.get("GITHUB_ACTIONS") == "true",
                     "mounts disk images, so it runs only on CI's Mac")
class RealImage(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)

    def image(self, *apps):
        dmg = self.tmp / "Stand-in.dmg"
        subprocess.run(["hdiutil", "create", "-quiet", "-srcfolder", str(volume_in(self.tmp, *apps)), "-volname", "Stand-in",
                        "-fs", "HFS+", "-format", "UDZO", str(dmg)], check=True)
        return dmg

    def run_script(self, dmg):
        return subprocess.run([sys.executable, "-I", str(SCRIPT), str(dmg)], capture_output=True, text=True)

    def test_a_packed_image_comes_back_with_its_window(self):
        dmg = self.image("Yoke.app")
        run = self.run_script(dmg)
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertEqual(sorted(p.name for p in self.tmp.iterdir()), ["Stand-in.dmg", "volume"])
        info = plistlib.loads(subprocess.run(["hdiutil", "imageinfo", "-plist", str(dmg)], check=True, capture_output=True).stdout)
        self.assertEqual(info["Format"], "UDZO")
        at = self.tmp / "mounted"
        at.mkdir()
        subprocess.run(["hdiutil", "attach", "-quiet", "-readonly", "-nobrowse", "-noautoopen", "-mountpoint", str(at), str(dmg)], check=True)
        try:
            self.assertEqual(sorted(os.listdir(at)), [".DS_Store", ".background", "Applications", "Yoke.app"])
            layout = (at / ".DS_Store").read_bytes()
            found = read_ds_store(layout)
            # Finder looks for the picture on the volume of this name.
            self.assertIn(b"Stand-in", plistlib.loads(found[".", "icvp"])["backgroundImageAlias"])
            self.assertIn(("Yoke.app", "Iloc"), found)
            # Nothing of whoever built it: not their account, nor the folder it was built in.
            for private in (getpass.getuser(), self.tmp.name):
                self.assertNotIn(private.lower().encode(), layout.lower())
        finally:
            dmg_window.detach(at)

    def test_a_refused_image_is_left_as_it_was(self):
        dmg = self.image("Yoke.app", "Other.app")
        before = dmg.read_bytes()
        run = self.run_script(dmg)
        self.assertEqual(run.returncode, 1)
        self.assertIn("expected one app", run.stderr)
        self.assertEqual(dmg.read_bytes(), before)
        self.assertEqual(sorted(p.name for p in self.tmp.iterdir()), ["Stand-in.dmg", "volume"])


if __name__ == "__main__":
    unittest.main()
