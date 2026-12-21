#!/usr/bin/env python3
"""Keep a shared Rust build folder under a size limit, removing what no build needs, then what was
used longest ago.

scripts/cargo-slot.sh runs `cargo-prune.py CARGO` after a build, while it still holds its slot.
Cargo never deletes a checkout's old output, and with many checkouts sharing one folder that
output is nearly all of it.

What it may remove, all under <build folder>/debug and in this order:
- The object files (*.rcgu.o) of builds since replaced, in build/<package>/<hash>/out. rustc gives
  every build's objects new names and leaves the old ones, and checkouts that share a folder also
  share a <hash>, so these are most of the space. Nothing reads them again.
- Whole outputs, the longest unused first, which cargo makes again if they are needed:
  build/<package>/<hash> and incremental/<crate>-<hash>. None used in the last ten minutes goes.
Only the workspace's own packages count. Third-party crates stay, even one that shares a name with
ours: they are small, and everything is rebuilt without them. Nothing in an output that a process
has open goes, and no symlink is followed.

It works only while no build or test run can be using the folder: it takes every cargo slot,
because `cargo test` gives up cargo's own lock while its tests run; it stops if a cargo is running
outside the slots; and it holds cargo's lock, so a cargo that starts meanwhile waits. If it can't
have all that, it leaves the folder alone, and the next build tries again.

Settings:
  YOKE_CARGO_MAX_GIB     the limit for <build folder>/debug (default 60; 0 turns this off). Over it,
                         the folder is brought down to four fifths of it, so most builds remove
                         nothing.
  YOKE_CARGO_PRUNE_WAIT  seconds to wait for the other slots (default 60)
  YOKE_CARGO_PS          `ps -axo pid=,comm=` output to use instead of the real one, for tests
"""

import fcntl
import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys
import time
from contextlib import contextmanager
from pathlib import Path

HERE = Path(__file__).resolve().parent
GIB = 1 << 30
SPARE_SECONDS = 600
COMPILERS = {"cargo", "cargo-clippy", "clippy-driver", "rustc", "rustdoc"}


class Skip(Exception):
    """Why the folder is being left alone."""


def say(text):
    print(f"cargo-prune: {text}", file=sys.stderr)


def cargo_warm():
    """scripts/cargo-warm.py, which knows cargo's build folder: its name isn't importable."""
    sys.dont_write_bytecode = True
    spec = importlib.util.spec_from_file_location("cargo_warm", HERE / "cargo-warm.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def setting(name, default):
    value = os.environ.get(name) or str(default)
    if not re.fullmatch(r"[0-9]+(\.[0-9]+)?", value):
        raise Skip(f"{name}={value} is not a number")
    return float(value)


def files(folder):
    """Every file below a folder with its lstat, following no symlink."""
    try:
        entries = list(os.scandir(folder))
    except (FileNotFoundError, NotADirectoryError):
        return
    for entry in entries:
        try:
            if entry.is_dir(follow_symlinks=False):
                yield from files(entry.path)
            else:
                yield entry.path, entry.stat(follow_symlinks=False)
        except FileNotFoundError:
            pass  # A build running now removed it.


def size(folder):
    """The disk a folder takes. rustc hard-links its objects between incremental/ and build/, so
    each file counts once however many names it has."""
    return sum({(s.st_dev, s.st_ino): s.st_blocks * 512 for _, s in files(folder)}.values())


def subfolders(folder, name):
    """The real folders in a folder that itself is one, whose names match."""
    if folder.is_symlink() or not folder.is_dir():
        return []
    with os.scandir(folder) as entries:
        return [Path(e.path) for e in entries if e.is_dir(follow_symlinks=False) and re.fullmatch(name, e.name)]


class Output:
    """One folder cargo or rustc would make again."""

    def __init__(self, path):
        self.path = path
        self.links = {}
        self.objects = []
        self.used = path.lstat().st_mtime
        for name, s in files(path):
            count, blocks, names = self.links.get(s.st_ino, (0, s.st_blocks * 512, s.st_nlink))
            self.links[s.st_ino] = (count + 1, blocks, names)
            self.used = max(self.used, s.st_mtime)
            if name.endswith(".rcgu.o"):
                self.objects.append((name, s.st_ino, s.st_ctime_ns))
            # Cargo reads a unit's fingerprint each time it finds the unit fresh. The .d files don't
            # count: cargo-warm.py reads them too.
            if not name.endswith(".d"):
                self.used = max(self.used, s.st_atime)

    def superseded(self):
        """The objects that were there before the latest build of this output began. Naming an object
        sets its ctime, as does removing another of its names, so one can look newer than it is and
        stay a build longer, and none can look older."""
        try:
            began = (self.path / "fingerprint/invoked.timestamp").lstat().st_mtime_ns
        except FileNotFoundError:
            return []
        return [(name, inode) for name, inode, changed in self.objects if changed < began]


class Space:
    """How much the folder holds as files go: a file's blocks come free with its last name."""

    def __init__(self, held):
        self.held = held
        self.gone = {}

    def remove(self, output, inode, names=1):
        _, blocks, links = output.links[inode]
        self.gone[inode] = self.gone.get(inode, 0) + names
        if self.gone[inode] == links:
            self.held -= blocks


def outputs(debug, packages, warm):
    """What may be removed, the longest unused first."""
    found = []
    build = debug / "build"
    if not build.is_symlink():
        for package in packages:
            for unit in subfolders(build / package, "[0-9a-f]{16}"):
                try:
                    if not warm.third_party(unit):
                        found.append(Output(unit))
                except (OSError, IndexError):
                    pass  # What it was built from can't be read, so it isn't known to be ours.
    found += [Output(p) for p in subfolders(debug / "incremental", "[A-Za-z0-9_]+-[0-9a-z]+")]
    return sorted(found, key=lambda o: o.used)


def in_use(debug):
    """The paths and the file numbers that running processes have open below a folder."""
    lsof = subprocess.run(["/usr/sbin/lsof", "-n", "-P", "-w", "-F", "pin"], capture_output=True)
    lines = os.fsdecode(lsof.stdout).splitlines()
    # lsof exits 1 for all sorts of reasons. If it lists this process, it could look.
    if f"p{os.getpid()}" not in lines:
        raise Skip("lsof can't say what is in use")
    paths = {line[1:] for line in lines if line.startswith(f"n{debug}/")}
    # A binary may be running under its other name, <build folder>/debug/<name>.
    inodes = {int(line[1:]) for line in lines if re.fullmatch("i[0-9]+", line)}
    return paths, inodes


def busy(output, paths, inodes):
    folder = str(output.path)
    return not inodes.isdisjoint(output.links) or any(p == folder or p.startswith(f"{folder}/") for p in paths)


def owner(slot):
    """The process holding a slot, or None."""
    try:
        pid = int((slot / "owner").read_text().split("\n")[0])
        os.kill(pid, 0)
        return pid
    except PermissionError:
        return pid
    except (OSError, ValueError):
        return None


@contextmanager
def every_slot(wait):
    """Hold all the cargo slots, the one this build has included."""
    pool, count = Path(os.environ["YOKE_SLOT_DIR"]), int(os.environ["YOKE_SLOTS"])
    # Builds queue for slots too, trying once a second. This tries more often, or on a busy Mac it
    # would seldom get one.
    env = {**os.environ, "YOKE_SLOT_TIMEOUT": str(wait), "YOKE_SLOT_RETRY": "0.1"}
    mine = {int(env.pop("YOKE_SLOT_HELD", None) or 0)}
    holders = []

    def held():
        return [s for s in pool.glob("[0-9]*") if owner(s) in mine]

    with open(pool / ".prune", "a") as lock:
        # Two finished builds waiting for each other's slots would both wait in vain.
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Skip("another build is already waiting to clear it") from None
        try:
            while len(held()) < count:
                holder = subprocess.Popen(
                    ["bash", str(HERE / "slot.sh"), "--hold", "--label", f"clearing old output ({os.getcwd()})"],
                    stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=env,
                )
                holders.append(holder)
                mine.add(holder.pid)
                holder.stdout.readline()
                # It says "held" even when it gave up waiting, so only the slot itself counts.
                if holder.pid not in map(owner, pool.glob("[0-9]*")):
                    raise Skip("other builds are running")
            # Another build may have been given a higher cap.
            if any(owner(s) not in mine | {None} for s in pool.glob("[0-9]*")):
                raise Skip("other builds are running")
            yield
        finally:
            for holder in holders:
                holder.stdin.close()
            for holder in holders:
                holder.wait()


def no_other_cargo():
    listed = os.environ.get("YOKE_CARGO_PS")
    if listed is None:
        listed = subprocess.run(["/bin/ps", "-axo", "pid=,comm="], capture_output=True, text=True, check=True).stdout
    rows = [line.split(None, 1) for line in listed.splitlines()]
    pids = [row[0] for row in rows if len(row) == 2 and os.path.basename(row[1].strip()) in COMPILERS]
    if pids:
        raise Skip(f"a cargo or rustc is running outside the build slots (pid {', '.join(pids)})")


def remove(debug, packages, limit, warm):
    # Output is renamed into here first, so a build never finds half of it. What an interrupted run
    # left here goes now.
    going = debug / ".pruned"
    if going.is_symlink():
        raise Skip(f"{going} is a symlink")
    shutil.rmtree(going, ignore_errors=True)
    space = Space(size(debug))
    before, enough = space.held, limit * 0.8
    paths, inodes = in_use(debug)
    idle = [o for o in outputs(debug, packages, warm) if not busy(o, paths, inodes)]
    objects = removed = 0
    for output in idle:
        for name, inode in output.superseded():
            os.unlink(name)
            space.remove(output, inode)
            objects += 1
    if space.held > enough:
        # Read again without those objects, and count links from there.
        idle = [Output(o.path) for o in idle]
        space = Space(space.held)
    going.mkdir()
    try:
        for output in idle:
            if space.held <= enough:
                break
            if time.time() - output.used < SPARE_SECONDS:
                continue
            leaving = going / f"{removed}-{output.path.name}"
            output.path.rename(leaving)
            shutil.rmtree(leaving)
            removed += 1
            for inode, (names, _, _) in output.links.items():
                space.remove(output, inode, names)
    finally:
        shutil.rmtree(going, ignore_errors=True)
    if objects or removed:
        say(f"removed {objects} object files of replaced builds and {removed} old outputs from {debug}: {before / GIB:.1f} GiB, now {space.held / GIB:.1f}")
    if space.held > limit:
        say(f"{debug} is still over its {limit / GIB:g} GiB limit; the rest is in use, was used in the last ten minutes, or isn't this project's to remove")


def main(cargo):
    limit = setting("YOKE_CARGO_MAX_GIB", 60) * GIB
    wait = int(setting("YOKE_CARGO_PRUNE_WAIT", 60))
    if not limit:
        return
    about = subprocess.run([cargo, "metadata", "--format-version=1", "--no-deps", "--offline"], capture_output=True)
    try:
        project = json.loads(about.stdout)
        debug = Path(project["build_directory"]).resolve() / "debug"
        packages = sorted({p["name"] for p in project["packages"]})
    except (ValueError, KeyError):
        return  # Not a project this cargo can build, or an older cargo.
    if debug.is_symlink() or not (debug / ".cargo-build-lock").is_file():
        return
    now = size(debug)
    if now <= limit:
        return
    over = f"{debug} is {now / GIB:.1f} GiB, over its {limit / GIB:g} GiB limit"
    say(f"{over}; waiting up to {wait}s for the other build slots, to remove its oldest output")
    warm = cargo_warm()
    try:
        with every_slot(wait):
            no_other_cargo()
            with warm.no_cargo_building(debug):
                remove(debug, packages, limit, warm)
    except BlockingIOError:
        raise Skip("a cargo is building in it") from None


if __name__ == "__main__" and sys.platform == "darwin":
    try:
        main(sys.argv[1])
    except Skip as why:
        say(f"left the build folder as it is: {why}")
    except Exception as error:  # The build itself is done, and its result stands.
        say(f"left the build folder as it is: {type(error).__name__}: {error}")
