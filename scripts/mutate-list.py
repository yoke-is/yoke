#!/usr/bin/env python3
"""Run one test command against each of a list of mutations, one mutation per build, holding one build slot.

usage: scripts/mutate-list.py [--timeout SECONDS] [--cargo] LIST.json -- COMMAND [ARGS...]

LIST.json is a list of {"file": PATH, "old": TEXT, "new": TEXT}, with PATH from the checkout's root.
As for scripts/mutate.py, "old" must occur exactly once in its file, or nothing runs.

Everything happens in a throwaway worktree, so the checkout stays as it is and can be worked in
meanwhile. The worktree starts from HEAD with this checkout's uncommitted and new files copied in as
they are when the run starts, links its node_modules, and has a Rust build folder of its own, removed
with it. The command runs in the folder there that matches the current one, so give it relative paths.

The command first runs with no mutation: a test that is red then says nothing about one. Then each
mutation gets one run, ended after --timeout seconds (default 1200; the wait for the slot doesn't
count). A command that names cargo-slot.sh holds one cargo slot for the whole list, and any other
command one of slot.sh's. Give --cargo for a command that runs cargo-slot.sh without naming it
(time-rust-tests.sh, say): without it each build waits for a cargo slot inside its time limit.

Each run's whole output is kept in a folder printed first. The last lines give a verdict each: CAUGHT
by the tests it turned red, SURVIVED, HUNG, or NOT PROVEN (a build error, say). Exits 0 when every
mutation was caught, 1 when one wasn't, and 2 when it refused to run.
"""
import argparse
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
from pathlib import Path

sys.dont_write_bytecode = True  # importing mutate would leave a cache folder in this checkout
sys.path.insert(0, str(Path(__file__).resolve().parent))
from mutate import CARGO_PANIC, occurrences, red_tests, stop_group  # noqa: E402

SCRIPTS = Path(__file__).resolve().parent
# A test program that dies mid-run (a second panic in a drop) prints which test panicked, but no FAILED line for it.
ABORTED = re.compile(r"process abort signal|SIGABRT")


class Stopped(Exception):
    """A signal asked this script to end."""


def refuse(why):
    print(f"mutate-list: {why}", file=sys.stderr)
    sys.exit(2)


def say(text):
    print(f"mutate-list: {text}", file=sys.stderr, flush=True)


def git(*args, cwd):
    # No hooks: `worktree add` would run this person's post-checkout one.
    return subprocess.run(["git", "-c", "core.hooksPath=/dev/null", *args], cwd=cwd, check=True, stdout=subprocess.PIPE).stdout


def names(root, *args):
    return [os.fsdecode(n) for n in git(*args, "-z", cwd=root).split(b"\0") if n]


def read_list(path):
    try:
        entries = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError) as e:
        refuse(f"cannot read {path}: {e}")
    if not isinstance(entries, list) or not entries:
        refuse(f"{path} must be a list with at least one mutation")
    for i, m in enumerate(entries, 1):
        if not isinstance(m, dict) or set(m) != {"file", "old", "new"} or not all(isinstance(v, str) for v in m.values()):
            refuse(f'mutation {i} must be {{"file": ..., "old": ..., "new": ...}}, all text')
        if not m["old"] or m["old"] == m["new"]:
            refuse(f"mutation {i} changes nothing: old is empty, or the same as new")
    return entries


def copy_checkout(root, tree):
    """Make `tree` a worktree at `root`'s HEAD, with its uncommitted and new files; the links to its node_modules."""
    git("worktree", "add", "--quiet", "--detach", str(tree), "HEAD", cwd=root)
    changed = names(root, "diff", "--name-only", "--no-renames", "HEAD") + names(root, "ls-files", "--others", "--exclude-standard")
    for name in changed:
        ours, theirs = root / name, tree / name
        if ours.is_dir() and not ours.is_symlink():
            continue  # another repository inside this one
        if theirs.is_symlink() or theirs.exists():
            theirs.unlink()
        if ours.is_symlink() or ours.exists():
            theirs.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(ours, theirs, follow_symlinks=False)
    links = []
    for package in names(root, "ls-files", "package.json", "*/package.json"):
        ours, theirs = (root / package).parent / "node_modules", (tree / package).parent / "node_modules"
        if ours.is_dir() and not theirs.exists():
            theirs.symlink_to(ours.resolve())
            links.append(theirs)
    return links


def hold_slot(cargo, label):
    """A process that holds one slot until its stdin closes, which this script's own end also does."""
    script = "cargo-slot.sh" if cargo else "slot.sh"
    return subprocess.Popen(["bash", str(SCRIPTS / script), "--hold", "--label", label],
                            stdin=subprocess.PIPE, stdout=subprocess.PIPE, start_new_session=True)


def first_line(text):
    line = text.strip().splitlines()[0].strip() if text.strip() else repr(text)
    return line if len(line) <= 60 else line[:57] + "..."


def reds(output):
    """The tests `output` shows red, as mutate.py reads them, and those that were panicking when the program died."""
    red = red_tests(output)
    if ABORTED.search(output):
        for m in CARGO_PANIC.finditer(output):
            if "::" in m.group(1):
                red.setdefault(m.group(1), f"{m.group(1)}  ({m.group(2)})")
    return red


def verdict(status, output, plain_red, timeout):
    if status is None:
        return f"HUNG: ended after {timeout:g} s"
    if status == 0:
        return "SURVIVED"
    red = reds(output)
    if not red:
        return f"NOT PROVEN: the command failed (exit {status}) but named no failing test, as a build error does"
    # A shell check's line can hold what it got, so one that is red either way may read differently in each run.
    if any(name.startswith("FAIL ") and name not in red for name in plain_red):
        return "NOT PROVEN: the shell test fails without the mutation too, so this may be the same check"
    caught = [line for name, line in red.items() if name not in plain_red]
    if not caught:
        return "NOT PROVEN: every test that failed fails without the mutation too"
    return "CAUGHT by " + "; ".join(caught)


def main(argv):
    if "--" not in argv:
        refuse("usage: scripts/mutate-list.py [--timeout SECONDS] [--cargo] LIST.json -- COMMAND [ARGS...]")
    at = argv.index("--")
    parser = argparse.ArgumentParser(prog="scripts/mutate-list.py", usage="%(prog)s [--timeout SECONDS] [--cargo] LIST.json -- COMMAND [ARGS...]")
    parser.add_argument("list")
    parser.add_argument("--timeout", type=float, default=1200)
    parser.add_argument("--cargo", action="store_true")
    args, command = parser.parse_args(argv[:at]), argv[at + 1:]
    if not command or args.timeout <= 0:
        refuse("give a command after --, and a --timeout above 0")
    mutations = read_list(args.list)
    root = Path(os.fsdecode(git("rev-parse", "--show-toplevel", cwd=".")).rstrip("\n")).resolve()
    here = Path.cwd().resolve().relative_to(root)
    if any(str(root) in word for word in command):
        refuse(f"the command names {root}, which is never mutated: give paths relative to the current folder")

    def on_signal(signum, _frame):
        for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
            signal.signal(sig, signal.SIG_IGN)  # the clean-up runs once, to its end
        raise Stopped(signum)

    for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        signal.signal(sig, on_signal)

    scratch = Path(tempfile.mkdtemp(prefix="yoke-mutate-list.")).resolve()
    tree, links, holder, child = scratch / "checkout", [], None, None
    logs = Path(tempfile.mkdtemp(prefix="yoke-mutate-logs."))
    say(f"each run's output is kept in {logs}")
    env = {**os.environ, "CARGO_TARGET_DIR": str(scratch / "target"), "CARGO_BUILD_BUILD_DIR": str(scratch / "target")}

    def run(log):
        """The command's status and output; no status when it was still going at the time limit."""
        nonlocal child
        # A .pyc is matched to its source by size and whole-second mtime, so runs that shared a cache could mix code.
        pycache = tempfile.mkdtemp(prefix="pycache.", dir=scratch)
        with open(log, "wb") as out:
            try:
                child = subprocess.Popen(command, cwd=tree / here, env={**env, "PYTHONPYCACHEPREFIX": pycache},
                                         stdin=subprocess.DEVNULL, stdout=out, stderr=subprocess.STDOUT, start_new_session=True)
            except OSError as e:
                refuse(f"cannot run {command[0]}: {e.strerror}")
            try:
                status = child.wait(args.timeout)
            except subprocess.TimeoutExpired:
                status = None
            stop_group(child.pid)
            child.wait()
            child = None
        return status, log.read_text(encoding="utf-8", errors="replace")

    try:
        links = copy_checkout(root, tree)
        for i, m in enumerate(mutations, 1):
            path = (tree / m["file"]).resolve()
            if not path.is_relative_to(tree) or not path.is_file():
                refuse(f"mutation {i}: {m['file']} is no file in this checkout. Nothing ran.")
            count = occurrences(path.read_bytes(), m["old"].encode())
            if count != 1:
                refuse(f"mutation {i}: old occurs {count} times in {m['file']}; it must occur exactly once. Nothing ran.")

        cargo = args.cargo or any("cargo-slot.sh" in word for word in command)
        holder = hold_slot(cargo, f"{len(mutations)} mutations ({root})")
        if holder.stdout.readline() != b"held\n":
            refuse("couldn't ask for a slot. Nothing ran.")
        env["YOKE_SLOT_HELD"] = str(holder.pid)
        if cargo:
            env["YOKE_CARGO_SLOT_HELD"] = str(holder.pid)

        say("running the command with no mutation")
        status, output = run(logs / "0-no-mutation.log")
        plain_red = reds(output) if status else {}  # a passing shell test can print a stand-in's FAIL line
        if status is None or (status and not plain_red):
            why = f"was still going after {args.timeout:g} s" if status is None else f"fails (exit {status}) and names no test"
            print(f"mutate-list: NOT PROVEN: with no mutation the command {why}, so no mutation ran:")
            print("\n".join(output.splitlines()[-20:]))
            return 1

        verdicts = []
        for i, m in enumerate(mutations, 1):
            say(f"mutation {i} of {len(mutations)}: {m['file']}")
            path = tree / m["file"]
            original = path.read_bytes()
            path.write_bytes(original.replace(m["old"].encode(), m["new"].encode(), 1))
            status, output = run(logs / f"{i}.log")
            path.write_bytes(original)
            verdicts.append(verdict(status, output, plain_red, args.timeout))
        if plain_red:
            print("mutate-list: red with no mutation, so they say nothing about one: " + "; ".join(plain_red.values()))
        for i, (m, said) in enumerate(zip(mutations, verdicts), 1):
            print(f"mutate-list: {i} {m['file']} [{first_line(m['old'])}]: {said}")
        return 0 if all(v.startswith("CAUGHT") for v in verdicts) else 1
    except Stopped as e:
        say("stopped")
        return 128 + e.args[0]
    finally:
        for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
            signal.signal(sig, signal.SIG_IGN)
        if child is not None:
            stop_group(child.pid)
            child.wait()
        if holder is not None:
            holder.stdin.close()
            try:
                holder.wait(2)
            except subprocess.TimeoutExpired:
                stop_group(holder.pid)  # it was still waiting for a slot
                holder.wait()
        for link in links:  # so nothing that clears the worktree can reach the real packages
            link.unlink(missing_ok=True)
        subprocess.run(["git", "worktree", "remove", "--force", str(tree)], cwd=root, stderr=subprocess.DEVNULL, check=False)
        shutil.rmtree(scratch, ignore_errors=True)
        if scratch.exists():
            say(f"couldn't remove all of {scratch}")


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
