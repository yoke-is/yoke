#!/usr/bin/env python3
r"""Keep a shared Rust build folder under a size limit by removing the object files no build needs.

scripts/cargo-slot.sh runs `cargo-prune.py CARGO BUILD_ARGS...` after a build, while it still holds
its slot. Cargo never deletes old output, and with many checkouts sharing one folder that output is
nearly all of it.

  scripts/cargo-prune.py --dry-run [CARGO [BUILD_ARGS...]]

prints each file a pass would remove now, then how much that is, and changes nothing. It takes no
slot or lock, so a build that is running can change the answer.

To clear a folder by hand, look first and then run a pass, in src-tauri/ with the CARGO_TARGET_DIR
the builds use:

  YOKE_CARGO_MAX_GIB=1 python3 ../scripts/cargo-prune.py --dry-run
  YOKE_CARGO_WARM_DIR="" YOKE_CARGO_MAX_GIB=1 YOKE_CARGO_PRUNE_EVERY=0 \
    YOKE_CARGO_PRUNE_WAIT_EVERY=0 YOKE_CARGO_MIN_FREE_GIB=0 ../scripts/cargo-slot.sh check -h

`check -h` builds nothing, and cargo-slot.sh takes the slots the builds use. Without these settings
a pass can end without a word: the folder is under its limit, or another build tried a little while
ago. The last one is for a nearly full disk, where cargo-slot.sh otherwise refuses to start. Run it
again for as long as it says it stopped when its time was up.

It removes, under <build folder>/debug/build/<package>/<hash>/out for the workspace's own packages,
the object files (*.rcgu.o) of builds since replaced. rustc gives every build's objects new names
and leaves the old ones, and checkouts that share a folder also share a <hash>, so these are most of
the space. Nothing reads them again. It removes them only once the newest build of that output has
finished, since until then the binary before it names them for its debug info, and never from an
output a process has open. Third-party crates are left alone, even one that shares a name with ours.

Nothing else goes, so the folder can stay over its limit. Once every output has been looked at, it
then says so and doesn't try again for an hour, unless it removed some objects and left out others,
in use or of a build that didn't finish. Whole outputs stay because which ones a checkout still uses
can't be read from the disk: macOS moves a file's access time only on its first read after a write,
and a checkout that finds another's output fresh leaves that output naming the other checkout's
sources.

It works only while no build or test run can be using the folder: it takes every cargo slot,
because `cargo test` gives up cargo's own lock while its tests run; it stops if a cargo is running
outside the slots; and it holds cargo's lock, so a cargo that starts meanwhile waits. If it can't
have all that, it leaves the folder alone, and the next build tries again. Only one build in ten
minutes waits for the slots; the others go ahead only if they are free. A pass stops after 20
seconds, so it doesn't hold up the builds behind it or its own build's result, and the next goes on
from the output it stopped at.

Settings:
  YOKE_CARGO_MAX_GIB     the limit for <build folder>/debug (default 60; 0 turns this off)
  YOKE_CARGO_PRUNE_WAIT  seconds to wait for all the other slots, in all (default 60)
  YOKE_CARGO_PRUNE_WAIT_EVERY  seconds before another build waits for them (default 600)
  YOKE_CARGO_PRUNE_SECONDS  the longest a pass may take once it has the slots (default 20)
  YOKE_CARGO_PRUNE_EVERY seconds before a folder is tried again that is over its limit with nothing
                         more to remove (default 3600)
  YOKE_CARGO_PS          `ps -axo pid=,comm=` output to use instead of the real one, for tests
  YOKE_CARGO_LSOF, YOKE_CARGO_LSOF_SECONDS  the lsof to run and how long it may take (default 30, and
                         at most half a pass or 1, whichever is more), for tests
"""

import fcntl
import importlib.util
import json
import math
import os
import re
import shutil
import subprocess
import sys
import time
from contextlib import contextmanager
from itertools import groupby
from operator import itemgetter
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
        finished; None when there are such objects but it isn't known to have. Cargo writes the
        unit's fingerprint (fingerprint/<kind>-<name> and its .json) after a build that succeeded.
        Until then the objects of the binary before it, which that binary names for its debug info,
        all stay. An empty file doesn't count: cargo empties the fingerprint before it compiles
        anything, and never gets to this unit if one it needs fails. Nor do dep-* and output-*:
        cargo writes output-*, the build's messages, after a failed build too. Naming an object sets its ctime, as
        does removing another of its names, so one can look newer than it is and stay a build longer,
        and none can look older."""
        fingerprint = self.path / "fingerprint"
        try:
            began = (fingerprint / "invoked.timestamp").lstat().st_mtime_ns
            with os.scandir(fingerprint) as entries:
                finished = max((e.stat(follow_symlinks=False).st_mtime_ns for e in entries
                                if e.name != "invoked.timestamp" and not e.name.startswith(("dep-", "output-"))
                                and e.is_file(follow_symlinks=False) and e.stat(follow_symlinks=False).st_size), default=0)
        except FileNotFoundError:
            return None if self.objects else []
        replaced = [(name, inode) for name, inode, changed in self.objects if changed < began]
        return None if replaced and finished < began else replaced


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


def outputs(debug, packages):
    """The output folders under our packages' names, each as <package>/<hash>, always in one order."""
    build = debug / "build"
    if build.is_symlink():
        return []
    return sorted(f"{package}/{unit.name}" for package in packages for unit in subfolders(build / package, "[0-9a-f]{16}"))


def in_use(debug, seconds):
    """The paths and the file numbers that running processes have open below a folder."""
    # Every build waits while this runs, so a stalled lsof gives up rather than holding them.
    try:
        lsof = subprocess.run([LSOF, "-n", "-P", "-w", "-F", "pin"], capture_output=True, timeout=seconds)
    except subprocess.TimeoutExpired:
        raise Skip(f"lsof didn't answer in {seconds:g}s") from None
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
    """The process holding a slot, or None. As in slot.sh, one whose owner can't be read is free."""
    try:
        pid = int((slot / "owner").read_text().split("\n")[0])
    except (OSError, ValueError):
        return None
    try:
        os.kill(pid, 0)
        return pid
    except PermissionError:
        return pid
    except OSError:
        return None


def slots_free():
    """Whether no other build has a slot."""
    mine = int(os.environ.get("YOKE_SLOT_HELD") or 0)
    return all(owner(s) in (mine, None) for s in Path(os.environ["YOKE_SLOT_DIR"]).glob("[0-9]*"))


def recent(mark, seconds):
    """Whether a mark was made less than so long ago. One from the future wasn't."""
    try:
        return 0 <= time.time() - mark.lstat().st_mtime < seconds
    except FileNotFoundError:
        return False


@contextmanager
def every_slot(wait):
    """Hold all the cargo slots, the one this build has included."""
    pool, count = Path(os.environ["YOKE_SLOT_DIR"]), int(os.environ["YOKE_SLOTS"])
    # Builds queue for slots too, so this goes ahead of them, or on a busy Mac it would seldom get
    # one. It needs them all, and past the load limit slot.sh gives out only one.
    env = {**os.environ, "YOKE_SLOT_RETRY": "0.1", "YOKE_SLOT_MAX_LOAD": "0", "YOKE_SLOT_FIRST": "1"}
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
                # The wait is for all the slots together, not for each one. With none left it still
                # takes a slot that is free.
                env["YOKE_SLOT_TIMEOUT"] = str(max(0, math.ceil(deadline - time.monotonic())))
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


def remove(debug, packages, limit, held, warm, seconds, start="", dry=False):
    """Removes the replaced objects from the output named `start` on, or names them for a dry run.
    Returns the output it stopped at when its time was up, or None; whether it removed any; whether
    it left any out that it may be able to remove later; and whether the folder is still over its
    limit. `held` is the folder's size, measured before the slots came."""
    deadline = time.monotonic() + seconds
    space = Space(held)
    paths, inodes = in_use(debug, min(LSOF_SECONDS, max(1, seconds / 2)))
    objects = 0
    looked = left_out = False
    stopped = None
    for name in outputs(debug, packages):
        if name < start:
            continue
        # Each pass looks at one output at least, and removes one object there if it can, so that
        # passes always get further.
        if looked and time.monotonic() >= deadline:
            stopped = name
            break
        looked = True
        unit = debug / "build" / name
        try:
            if warm.third_party(unit):
                continue
            output = Output(unit)
        except (OSError, IndexError):
            left_out = True  # What it was built from can't be read, so it isn't known to be ours.
            continue
        replaced = output.superseded()
        if replaced is None or (replaced and busy(output, paths, inodes)):
            left_out = True
            continue
        # Every name of one object goes before the time is looked at: removing one makes the others
        # look new to the next pass (superseded), which would leave them.
        for inode, names in groupby(sorted(replaced, key=itemgetter(1)), key=itemgetter(1)):
            for path, _ in names:
                if dry:
                    print(path)
                else:
                    os.unlink(path)
                space.remove(output, inode)
                objects += 1
            if time.monotonic() >= deadline:
                stopped = name
                break
        if stopped:
            break
    did = "would remove" if dry else "removed"
    if objects or dry:
        freed = f"{(held - space.held) / GIB:.1f} GiB"
        say(f"{did} {objects} object files of replaced builds from {debug}, {freed}: {held / GIB:.1f} GiB, now {space.held / GIB:.1f}")
    if stopped:
        say(f"stopped after {seconds:g}s; a later build carries on")
    elif space.held > limit:
        say(f"{debug} is still over its {limit / GIB:g} GiB limit; whole outputs and incremental/ stay, since a build may still use them, as do objects in use or of a build that didn't finish")
    return stopped, objects > 0, left_out, space.held > limit


def build_folder(cargo, args):
    """The build folder's debug/ and the packages of the project that `cargo ARGS` built, or None."""
    ask, env = [], dict(os.environ)
    own = args[:args.index("--")] if "--" in args else args
    for at, arg in enumerate(own):
        flag, given, value = arg.partition("=")
        if flag not in ("--manifest-path", "--target-dir", "--config"):
            continue
        if {"run", "r"} & set(own[:2]):
            return None  # `cargo run` hands the program whatever follows its name, so this may be the program's.
        if not given:
            value = own[at + 1] if at + 1 < len(own) else ""
        if flag == "--target-dir":
            env["CARGO_TARGET_DIR"] = value  # `cargo metadata` takes no --target-dir.
        else:
            ask += [flag, value]
    if not shutil.which(cargo):
        raise Skip(f"can't find {cargo}; put cargo on PATH (it is usually in ~/.cargo/bin)")
    about = subprocess.run([cargo, "metadata", "--format-version=1", "--no-deps", "--offline", *ask], capture_output=True, env=env)
    try:
        project = json.loads(about.stdout)
        debug = Path(project["build_directory"]).resolve() / "debug"
        packages = sorted({p["name"] for p in project["packages"]})
    except (ValueError, KeyError):
        return None  # Not a project this cargo can build, or an older cargo.
    if debug.is_symlink() or not (debug / ".cargo-build-lock").is_file():
        return None
    return debug, packages


def stopping_place(mark, packages):
    """Where this project's passes so far stopped, and whether they removed any objects and left any
    out. Another project that shares the folder has other outputs, so its place doesn't count."""
    try:
        whose, start, removed, left_out = json.loads(mark.read_text())
        if whose == packages and isinstance(start, str):
            return start, bool(removed), bool(left_out)
    except (OSError, ValueError, TypeError):
        pass
    return "", False, False


def dry_run(args):
    cargo, *args = args or ["cargo"]
    limit = setting("YOKE_CARGO_MAX_GIB", 60) * GIB
    found = build_folder(cargo, args)
    if not found:
        raise Skip("cargo names no build folder here")
    debug, packages = found
    remove(debug, packages, limit, size(debug), cargo_warm(), math.inf, dry=True)
    say("this was a dry run: nothing was changed")


def main(args):
    cargo, *args = args
    limit = setting("YOKE_CARGO_MAX_GIB", 60) * GIB
    wait = int(setting("YOKE_CARGO_PRUNE_WAIT", 60))
    wait_every = setting("YOKE_CARGO_PRUNE_WAIT_EVERY", 600)
    every = setting("YOKE_CARGO_PRUNE_EVERY", 3600)
    seconds = setting("YOKE_CARGO_PRUNE_SECONDS", 20)
    if not limit:
        return
    waited = Path(os.environ["YOKE_SLOT_DIR"]) / ".prune-waited"
    # Asked before the folder is measured, which takes seconds on a big one.
    free = slots_free()
    if not free and recent(waited, wait_every):
        return
    found = build_folder(cargo, args)
    if not found:
        return
    debug, packages = found
    held = size(debug)
    done, place = debug / ".pruned-over", debug / ".prune-next"
    if held <= limit:
        done.unlink(missing_ok=True)
        place.unlink(missing_ok=True)
        return
    if recent(done, every):
        return
    if free:
        wait = 0
    else:
        waited.touch()
        say(f"{debug} is {held / GIB:.1f} GiB, over its {limit / GIB:g} GiB limit; waiting up to {wait}s for the other build slots, to remove what no build needs")
    warm = cargo_warm()
    try:
        with every_slot(wait):
            no_other_cargo()
            with warm.no_cargo_building(debug):
                start, had_removed, had_left_out = stopping_place(place, packages)
                stopped, removed, left_out, over = remove(debug, packages, limit, held, warm, seconds, start)
                removed, left_out = removed or had_removed, left_out or had_left_out
                if over and stopped:
                    place.write_text(json.dumps([packages, stopped, removed, left_out]))
                else:
                    place.unlink(missing_ok=True)
                if over and not stopped and not (removed and left_out):
                    done.touch()
                else:
                    done.unlink(missing_ok=True)
    except BlockingIOError:
        raise Skip("a cargo is building in it") from None


if __name__ == "__main__" and sys.platform == "darwin":
    dry = sys.argv[1:2] == ["--dry-run"]
    try:
        dry_run(sys.argv[2:]) if dry else main(sys.argv[1:])
    except Skip as why:
        say(f"left the build folder as it is: {why}")
    except KeyboardInterrupt:
        say("left the build folder as it is: interrupted")
    except Exception as error:  # The build itself is done, and its result stands.
        say(f"left the build folder as it is: {type(error).__name__}: {error}")
