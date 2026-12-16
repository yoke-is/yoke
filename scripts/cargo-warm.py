#!/usr/bin/env python3
"""Start a new checkout's Rust build from the third-party crates another checkout compiled.

scripts/cargo-slot.sh runs this around cargo:
  cargo-warm.py fill CARGO    if nothing is compiled here yet, copy in the warm copy; print the
                              build folder when `save` may use it
  cargo-warm.py save FOLDER   afterwards, make the folder's third-party crates the new warm copy,
                              if they include all of the last one's and more

It never stops a build. If something goes wrong it says so, and cargo compiles what it needs.

Why starting from a copy is safe:
- It holds no checkout's own code, so no checkout can run another's. A crate is third-party when
  every source file rustc read for it came from cargo's downloads, or was generated from them. Its
  name doesn't say: this app and one of its dependencies are both called `yoke`.
- It is one checkout's crates, never a mix, and only goes into an empty build folder. rustc
  identifies a crate partly by the paths of its sources, generated ones included. So one crate
  built in two checkouts can differ, and what was built against one copy won't link with the other.
- Files keep their times, so cargo rebuilds whatever depends on a crate compiled since.

Copies share their disk blocks with the originals on APFS. They are kept in YOKE_CARGO_WARM_DIR
(default ~/.cache/yoke/cargo-warm; empty turns this off), in a folder per week and Rust version.
Starting over each week drops the versions nobody uses any more.
"""

import ctypes
import fcntl
import hashlib
import json
import os
import plistlib
import re
import shutil
import subprocess
import sys
import time
from contextlib import contextmanager
from pathlib import Path

CARGO_HOME = os.environ.get("CARGO_HOME") or str(Path.home() / ".cargo")
DOWNLOADS = (f"{CARGO_HOME}/registry/src/", f"{CARGO_HOME}/git/checkouts/")
WARM = os.environ.get("YOKE_CARGO_WARM_DIR", str(Path.home() / ".cache/yoke/cargo-warm"))
# Kept beside a checkout's compiled crates: the warm folder they belong to. Without it, the crates
# may be another Rust version's, or may not have come from one checkout.
MARK = ".cargo-warm"


def say(text):
    print(f"cargo-warm: {text}", file=sys.stderr)


def units(build):
    """What is compiled in a build folder, as (package, hash): one folder each."""
    return {(p.name, u.name) for p in build.glob("*") if p.is_dir() for u in p.iterdir() if u.is_dir()}


def finished(unit):
    # Cargo empties a unit's fingerprint before compiling it and writes it at the end.
    prints = list(unit.glob("fingerprint/*.json"))
    return bool(prints) and all(p.with_suffix("").stat().st_size for p in prints)


def third_party(unit):
    """Whether rustc read only downloaded sources for a unit, or ones generated from them."""
    infos = list(unit.glob("out/*.d"))
    for info in infos:
        # "output: sources", then a "source:" line for each, with spaces escaped. The output is
        # <build>/<package>/<hash>/out/<file>, in the checkout that compiled it.
        lines = os.fsdecode(info.read_bytes()).replace("\\ ", " ").splitlines()
        generated = f"{Path(lines[0].split(': ')[0]).parents[3]}/"
        sources = [line for line in lines if line.endswith(":")]
        if not sources or not all(s.startswith((*DOWNLOADS, generated)) for s in sources):
            return False
    return bool(infos)


def portable(unit):
    """Whether a build script's results hold in any checkout. Cargo corrects the path of the
    script's own output folder where the script printed it, and no other path or file. Nor does it
    correct a crate that was compiled with that path, which a script hands it through rustc-env."""
    own = (unit / "run/root-output").read_bytes()
    # The output is <folder>/debug/build/<package>/<hash>/out.
    folder = os.fsencode(Path(os.fsdecode(own)).parents[4])
    home, downloads = os.fsencode(Path.home()), os.fsencode(CARGO_HOME)

    def names_a_folder(data):
        data = data.replace(downloads, b"")
        return folder in data or home in data

    printed = (unit / "run/stdout").read_bytes()
    if own + b"/.." in printed or names_a_folder(printed.replace(own, b"")):
        return False
    if any(b"rustc-env" in line and own in line for line in printed.splitlines()):
        return False
    return not any(names_a_folder(f.read_bytes()) for f in (unit / "out").rglob("*") if f.is_file())


def reusable(build, among):
    """The units that any checkout could start from."""
    runs = {u for u in among if (build.joinpath(*u) / "run").is_dir()}
    compiled = {u for u in among - runs if any(build.joinpath(*u).glob("out/*.d"))}
    # rustc may have been stopped while writing an unfinished unit's files, so those aren't read, and
    # the unit counts as this checkout's own.
    theirs = {u for u in compiled if finished(build.joinpath(*u)) and third_party(build.joinpath(*u))}
    # A build script's results don't say whose they are, but the script was compiled beside them.
    maybe_ours = {name for name, _ in compiled - theirs}
    runs = {u for u in runs if u[0] not in maybe_ours and finished(build.joinpath(*u)) and portable(build.joinpath(*u))}
    return runs | theirs


def copies(warm):
    """The warm copies in a warm folder, oldest first."""
    return sorted(warm.glob("[0-9]*"))


def clone(source, target):
    """Copy a folder, sharing its disk blocks where the disk can."""
    copyfile_clone, copyfile_recursive = 1 << 24, 1 << 15
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.copyfile(os.fsencode(source), os.fsencode(target), None, copyfile_clone | copyfile_recursive):
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code), str(target))


def make_cache(folder):
    """Create a folder as cargo creates its build folder: marked as a cache, and left out of backups
    and iCloud. Cargo doesn't do that to a folder it finds already there."""
    if folder.is_dir():
        return
    folder.mkdir(parents=True)
    (folder / "CACHEDIR.TAG").write_text("Signature: 8a477f597d28d172789f06886806bc55\n")
    # `tmutil addexclusion` sets the same attribute, but can take 11 seconds.
    no_backup = plistlib.dumps("com.apple.backupd", fmt=plistlib.FMT_BINARY)
    for name, value in (("com.apple.metadata:com_apple_backup_excludeItem", no_backup), ("com.apple.fileprovider.ignore#P", b"1")):
        subprocess.run(["/usr/bin/xattr", "-wx", name, value.hex(), folder], capture_output=True)


@contextmanager
def whole(target):
    """A folder to fill that becomes target once it is complete, and is removed if it never is."""
    partial = target.with_name(f".{target.name}.{os.getpid()}")
    try:
        yield partial
        partial.rename(target)
    finally:
        shutil.rmtree(partial, ignore_errors=True)


@contextmanager
def no_cargo_building(debug):
    """Hold the lock cargo holds while it builds, so nothing is copied half-written. Raises
    BlockingIOError when a cargo has it."""
    with open(debug / ".cargo-build-lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield


def fill(cargo):
    about = subprocess.run([cargo, "metadata", "--format-version=1", "--no-deps", "--offline"], capture_output=True)
    try:
        folder = Path(json.loads(about.stdout)["build_directory"])
    except (ValueError, KeyError):
        return  # Not a project this cargo can build, or an older cargo: it will say so itself.
    version = subprocess.run([cargo, "-vV"], capture_output=True, check=True).stdout
    warm = Path(WARM) / f"{time.strftime('%G-W%V')}-{hashlib.sha256(version).hexdigest()[:12]}"
    debug = folder / "debug"
    make_cache(folder)
    debug.mkdir(exist_ok=True)
    with no_cargo_building(debug):
        if not units(debug / "build"):
            (debug / MARK).write_text(warm.name)
            for newest in copies(warm)[-1:]:
                with whole(debug / "build") as partial:
                    clone(newest, partial)
                say(f"started from {len(units(newest))} compiled pieces of third-party crates, so cargo compiles only the rest")
    if (debug / MARK).exists() and (debug / MARK).read_text() == warm.name:
        print(debug)


def save(debug):
    mark = (debug / MARK).read_text()
    # Copies are written and deleted where it says, and a build could have changed it.
    if not re.fullmatch(r"\d{4}-W\d\d-[0-9a-f]{12}", mark):
        raise ValueError(f"{debug / MARK} says {mark!r}")
    warm, build = Path(WARM) / mark, debug / "build"
    with no_cargo_building(debug):
        newest = copies(warm)[-1:]
        kept = set().union(*map(units, newest))
        have = units(build)
        if have and not any((build.joinpath(*u) / "fingerprint").is_dir() for u in have):
            say(f"cargo lays out {build} in a way this script doesn't know, so every new checkout compiles everything. Update scripts/cargo-warm.py")
        if not reusable(build, have - kept):
            return
        keep = reusable(build, have)
        if not kept <= keep:
            return
        make_cache(Path(WARM))
        with whole(warm / str(time.time_ns())) as partial:
            for package, unit in keep:
                (partial / package).mkdir(parents=True, exist_ok=True)
                clone(build / package / unit, partial / package / unit)
    say(f"kept {len(keep)} compiled pieces of third-party crates for new checkouts to start from")
    # A checkout may still be copying the one before the newest.
    weeks = Path(WARM).glob("[0-9][0-9][0-9][0-9]-W[0-9][0-9]-*")
    for old in copies(warm)[:-2] + [w for w in weeks if w.name[:8] < warm.name[:8]]:
        shutil.rmtree(old, ignore_errors=True)


if __name__ == "__main__" and sys.platform == "darwin" and WARM:
    try:
        if sys.argv[1] == "fill":
            fill(sys.argv[2])
        else:
            save(Path(sys.argv[2]))
    except BlockingIOError:
        pass
    except Exception as error:  # Whatever went wrong here, cargo can still build.
        say(f"not used for this build: {type(error).__name__}: {error}")
