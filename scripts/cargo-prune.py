#!/usr/bin/env python3
"""Keep a shared Rust build folder under a size limit by removing the object files no build needs.

scripts/cargo-slot.sh runs `cargo-prune.py CARGO` after a build, while it still holds its slot.
Cargo never deletes old output, and with many checkouts sharing one folder that output is nearly
all of it.

It removes, under <build folder>/debug/build/<package>/<hash>/out for the workspace's own packages,
the object files (*.rcgu.o) of builds since replaced. rustc gives every build's objects new names
and leaves the old ones, and checkouts that share a folder also share a <hash>, so these are most of
the space. Nothing reads them again. It removes them only once the newest build of that output has
finished, since until then the binary before it names them for its debug info, and never from an
output a process has open. Third-party crates are left alone, even one that shares a name with ours.

Nothing else goes, so the folder can stay over its limit; then it says so, and doesn't try again
for an hour. Whole outputs stay because which ones a checkout still uses can't be read from the
disk: macOS moves a file's access time only on its first read after a write, and a checkout that
finds another's output fresh leaves that output naming the other checkout's sources.

It works only while no build or test run can be using the folder: it takes every cargo slot,
because `cargo test` gives up cargo's own lock while its tests run; it stops if a cargo is running
outside the slots; and it holds cargo's lock, so a cargo that starts meanwhile waits. If it can't
have all that, it leaves the folder alone, and the next build tries again.

Settings:
  YOKE_CARGO_MAX_GIB     the limit for <build folder>/debug (default 60; 0 turns this off)
  YOKE_CARGO_PRUNE_WAIT  seconds to wait for all the other slots, in all (default 60)
  YOKE_CARGO_PRUNE_EVERY seconds before a folder that was left over its limit is tried again
                         (default 3600), so builds don't each wait for the slots in vain
  YOKE_CARGO_PS          `ps -axo pid=,comm=` output to use instead of the real one, for tests
  YOKE_CARGO_LSOF, YOKE_CARGO_LSOF_SECONDS  the lsof to run and how long it may take (default 30),
                         for tests
"""

import fcntl
import importlib.util
import json
import math
import os
import re
import subprocess
import sys
import time
from contextlib import contextmanager
from pathlib import Path

HERE = Path(__file__).resolve().parent
GIB = 1 << 30
LSOF = os.environ.get("YOKE_CARGO_LSOF", "/usr/sbin/lsof")
LSOF_SECONDS = float(os.environ.get("YOKE_CARGO_LSOF_SECONDS", "30"))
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
    """One unit's output folder, build/<package>/<hash>."""

    def __init__(self, path):
        self.path = path
        self.links = {}
        self.objects = []
        for name, s in files(path):
            count, blocks, names = self.links.get(s.st_ino, (0, s.st_blocks * 512, s.st_nlink))
            self.links[s.st_ino] = (count + 1, blocks, names)
            if name.endswith(".rcgu.o"):
                self.objects.append((name, s.st_ino, s.st_ctime_ns))

    def superseded(self):
        """The objects that were there before the latest build of this output began, once that build
        finished. Cargo writes the unit's fingerprint (fingerprint/<kind>-<name> and its .json) after
        a build that succeeded; one that fails or still runs leaves it older than invoked.timestamp
        (a failed one rewrites it just before), and then the objects of the binary before it, which
        that binary names for its debug info, all stay. dep-* and output-* don't count: cargo writes
        output-*, the build's messages, after a failed build too. Naming an object sets its ctime, as
        does removing another of its names, so one can look newer than it is and stay a build longer,
        and none can look older."""
        fingerprint = self.path / "fingerprint"
        try:
            began = (fingerprint / "invoked.timestamp").lstat().st_mtime_ns
            with os.scandir(fingerprint) as entries:
                finished = max((e.stat(follow_symlinks=False).st_mtime_ns for e in entries
                                if e.name != "invoked.timestamp" and not e.name.startswith(("dep-", "output-"))
                                and e.is_file(follow_symlinks=False)), default=0)
        except FileNotFoundError:
            return []
        if finished < began:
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
    """Our packages' outputs."""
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
    return found


def in_use(debug):
    """The paths and the file numbers that running processes have open below a folder."""
    # Every build waits while this runs, so a stalled lsof gives up rather than holding them.
    try:
        lsof = subprocess.run([LSOF, "-n", "-P", "-w", "-F", "pin"], capture_output=True, timeout=LSOF_SECONDS)
    except subprocess.TimeoutExpired:
        raise Skip(f"lsof didn't answer in {LSOF_SECONDS:g}s") from None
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
    env = {**os.environ, "YOKE_SLOT_RETRY": "0.1"}
    deadline = time.monotonic() + wait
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
                # The wait is for all the slots together, not for each one.
                left = deadline - time.monotonic()
                if left <= 0:
                    raise Skip("other builds are running")
                env["YOKE_SLOT_TIMEOUT"] = str(math.ceil(left))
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
    """Removes the replaced objects; says whether the folder is now within its limit."""
    space = Space(size(debug))
    before = space.held
    paths, inodes = in_use(debug)
    objects = 0
    for output in outputs(debug, packages, warm):
        if busy(output, paths, inodes):
            continue
        for name, inode in output.superseded():
            os.unlink(name)
            space.remove(output, inode)
            objects += 1
    if objects:
        say(f"removed {objects} object files of replaced builds from {debug}: {before / GIB:.1f} GiB, now {space.held / GIB:.1f}")
    if space.held > limit:
        say(f"{debug} is still over its {limit / GIB:g} GiB limit; whole outputs and incremental/ stay, since a build may still use them, as do objects in use or of a build that didn't finish")
        return False
    return True


def main(cargo):
    limit = setting("YOKE_CARGO_MAX_GIB", 60) * GIB
    wait = int(setting("YOKE_CARGO_PRUNE_WAIT", 60))
    every = setting("YOKE_CARGO_PRUNE_EVERY", 3600)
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
    tried = debug / ".pruned-over"
    if now <= limit:
        tried.unlink(missing_ok=True)
        return
    try:
        if time.time() - tried.lstat().st_mtime < every:
            return  # Tried not long ago and still over: builds would only wait for the slots again.
    except FileNotFoundError:
        pass
    over = f"{debug} is {now / GIB:.1f} GiB, over its {limit / GIB:g} GiB limit"
    tried.touch()
    say(f"{over}; waiting up to {wait}s for the other build slots, to remove what no build needs")
    warm = cargo_warm()
    try:
        with every_slot(wait):
            no_other_cargo()
            with warm.no_cargo_building(debug):
                under = remove(debug, packages, limit, warm)
    except BlockingIOError:
        raise Skip("a cargo is building in it") from None
    if under:
        tried.unlink(missing_ok=True)


if __name__ == "__main__" and sys.platform == "darwin":
    try:
        main(sys.argv[1])
    except Skip as why:
        say(f"left the build folder as it is: {why}")
    except KeyboardInterrupt:
        say("left the build folder as it is: interrupted")
    except Exception as error:  # The build itself is done, and its result stands.
        say(f"left the build folder as it is: {type(error).__name__}: {error}")
