#!/usr/bin/env python3
"""Apply one mutation to a file in place, run one test command, and always put the file back.

usage: scripts/mutate.py FILE OLD NEW -- COMMAND [ARGS...]

OLD must occur exactly once in FILE, overlapping matches counted, or nothing is changed and
nothing runs. The file is restored byte for byte when the command ends, fails, or this helper
is interrupted (a command that ignores the interrupt is killed after INTERRUPT_GRACE), and a
copy of the original is kept in a temp folder until the restore is confirmed, so a
SIGKILL still leaves a way back (the path is printed before the command starts).

The command's output streams through. Afterwards the helper names the tests that went red,
with each one's failing file:line where the output gives it, and says whether the mutation
was caught. Before it says so it runs the command once more on the restored file: a test that is
red there too says nothing about the mutation. It exits with the command's own status, or 2 when
it refused to run, or 3 when the restore could not be confirmed, or 4 when every test that went
red is red without the mutation too, or when a shell test fails without it in a line the mutated
run didn't print, which may be the same check, or when either run exited 75 (RUN_AGAIN).

Unlike scripts/mutation-check.sh, which tests a patch against a fresh checkout of HEAD,
this edits the working tree, so it mutates uncommitted work and reuses the warm build.
One mutation per run: two in one build can hide each other.
"""
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
from urllib.parse import unquote

INTERRUPT_GRACE = 2.0
# A run that doesn't count, whatever it printed: check-ui.py's status when files changed under a failing check.
RUN_AGAIN = 75

# libtest: "test a::b ... FAILED" (verbose) and "---- a::b stdout ----" (each failure's header, quiet or not).
CARGO_FAILED = re.compile(r"^test (\S+) \.\.\. FAILED$|^---- (\S+) stdout ----$", re.M)
# Newer Rust puts the thread's number after its name: "thread 'a::b' (47496755) panicked at src/x.rs:2:15:".
CARGO_PANIC = re.compile(r"^thread '([^']+)'(?: \(\d+\))? panicked at (\S+?):?$", re.M)
# Vitest: each failure's block opens with " FAIL  file > suite > name" and points at its line with
# " ❯ file:line:col"; the run's summary lists the same failures as " × suite > name 3ms". A file
# that fails to load ("FAIL  file [ file ]", a syntax error) names no test, so it isn't matched.
VITEST_FAIL = re.compile(r"^\s*FAIL\s+(\S+ > .*?)\s*$", re.M)
VITEST_CROSS = re.compile(r"^\s*[×✗]\s+(\S.*?)(?:\s+\d+ms)?\s*$", re.M)
VITEST_AT = re.compile(r"^\s*❯\s+(\S+\.(?:[cm]?[jt]sx?):\d+:\d+)", re.M)
# Python unittest: "FAIL: test_name (module.Class)" and "ERROR: ..."; a module that fails to
# import shows as a test of unittest.loader._FailedTest, which is no test of the code.
UNITTEST_FAILED = re.compile(r"^(?:FAIL|ERROR): (\S+) \((\S+)\)$", re.M)
# `claude plugin test`: "(fail) suite > name [1.23ms]", always two decimals, which tells it from a line a test logged.
# A file that fails to load is "(fail) the file did not load", with no time, so it isn't matched.
PLUGIN_FAILED = re.compile(r"^\(fail\) (\S.*) \[\d+\.\d\dms\]$", re.M)

# scripts/tests/*.test.sh: "FAIL <what>", one space, often with what it got somewhere in the line. "FAIL can't read ..."
# is a test that couldn't find what it checks, so it is left out like a build error.
SHELL_FAILED = re.compile(r"^FAIL (?!can't )(\S.*?)\s*$", re.M)

# A browser check (dev/*.check.mjs) names no test. What failed is the node:assert error that ended it, which Node
# prints under a line with "^"; one the check only logged may not be why it failed.
CHECK_FAILED = re.compile(r"\^\n\nAssertionError \[ERR_ASSERTION\]: (.*)$", re.M)
CHECK_AT = re.compile(r"^    at .*?file://(/\S*/(dev/[^/\s]+\.check\.mjs)):(\d+):\d+", re.M)
# Its list of the page's own errors, which a broken page fills as a build error would.
CHECK_PAGE_ERRORS = re.compile(r"\b(?:errors|problems), \[\]")
# The dev server's log, which check-ui.py prints after a failure: a page that reloaded under the check can fail any assert.
CHECK_RELOADED = re.compile(r"\[vite\].*\breload")


def failed_assert(output):
    """The assert that ended a browser check, as red_tests names a test; none when something else may be why."""
    output = output.split("\nBefore (")[0]  # check-ui.py --base runs the check on the base's files after this
    failed = CHECK_FAILED.search(output)
    at = failed and CHECK_AT.search(output, failed.end())
    if not at or CHECK_RELOADED.search(output):
        return {}
    with open(unquote(at.group(1)), encoding="utf-8") as f:
        line = "".join(f.readlines()[int(at.group(3)) - 1:][:1])  # none when the mutation made this file longer
    if CHECK_PAGE_ERRORS.search(line):
        return {}
    return {f"AssertionError {at.group(0)}": f"{failed.group(1)}  ({at.group(2)}:{at.group(3)})"}


def red_tests(output):
    """The failing tests named in `output`, in order: name -> the name with its first failing location when known."""
    names, where = [], {}
    for m in CARGO_FAILED.finditer(output):
        name = m.group(1) or m.group(2)
        if name not in names:
            names.append(name)
    for m in CARGO_PANIC.finditer(output):
        where.setdefault(m.group(1), m.group(2))
    red = {n: f"{n}  ({where[n]})" if n in where else n for n in names}
    blocks = list(VITEST_FAIL.finditer(output))
    for i, m in enumerate(blocks):
        stop = blocks[i + 1].start() if i + 1 < len(blocks) else len(output)
        at = VITEST_AT.search(output, m.end(), stop)
        red.setdefault(m.group(1), f"{m.group(1)}  ({at.group(1)})" if at else m.group(1))
    if not blocks:
        for m in VITEST_CROSS.finditer(output):
            red.setdefault(m.group(1), m.group(1))
    for m in UNITTEST_FAILED.finditer(output):
        if m.group(2) == "unittest.loader._FailedTest":
            continue
        name = f"{m.group(2)}.{m.group(1)}"
        red.setdefault(name, name)
    for m in PLUGIN_FAILED.finditer(output):
        red.setdefault(m.group(1), m.group(1))
    if not red:
        for m in SHELL_FAILED.finditer(output):
            red.setdefault(m.group(0).rstrip(), m.group(1))
    return red or failed_assert(output)


def occurrences(text, part):
    """How many times `part` starts in `text`, overlaps included ("aa" twice in "aaa")."""
    count, at = 0, text.find(part)
    while at >= 0:
        count += 1
        at = text.find(part, at + 1)
    return count


def stop_group(pid):
    """End whatever the command left running in its process group: TERM, then KILL after a grace period."""
    for sig, grace in ((signal.SIGTERM, 1.0), (signal.SIGKILL, 0)):
        try:
            os.killpg(pid, sig)
        except (ProcessLookupError, PermissionError):
            return
        deadline = time.monotonic() + grace
        while time.monotonic() < deadline:
            try:
                os.killpg(pid, 0)
            except (ProcessLookupError, PermissionError):
                return
            time.sleep(0.05)


def main(argv):
    if len(argv) < 5 or argv[3] != "--":
        print("usage: scripts/mutate.py FILE OLD NEW -- COMMAND [ARGS...]", file=sys.stderr)
        return 2
    path, old, new, command = argv[0], argv[1], argv[2], argv[4:]
    if not old:
        print("OLD is empty: give the exact text to replace", file=sys.stderr)
        return 2
    if old == new:
        print("OLD and NEW are the same: that is no mutation", file=sys.stderr)
        return 2
    try:
        with open(path, "rb") as f:
            original = f.read()
    except OSError as e:
        print(f"Cannot read {path}: {e.strerror}", file=sys.stderr)
        return 2
    old_b, new_b = old.encode(), new.encode()
    count = occurrences(original, old_b)
    if count != 1:
        print(f"OLD occurs {count} times in {path}; it must occur exactly once. Nothing was changed.", file=sys.stderr)
        return 2

    backup_dir = tempfile.mkdtemp(prefix="yoke-mutate.")
    backup = os.path.join(backup_dir, os.path.basename(path))
    shutil.copy2(path, backup)
    print(f"mutate: original of {path} kept at {backup} until it is restored", file=sys.stderr, flush=True)
    # roborev's commit hook starts a review that reads this working tree, not the commit.
    print("mutate: where roborev reviews commits, run this before you commit or once that commit's roborev job "
          "is done: a review under way would read the mutated file as your change", file=sys.stderr, flush=True)

    child = None
    interrupted = None

    def on_signal(signum, _frame):
        nonlocal interrupted
        interrupted = signum
        if child is not None and child.poll() is None:
            try:
                os.killpg(child.pid, signum)
            except ProcessLookupError:
                pass

    for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        signal.signal(sig, on_signal)

    def run(echo):
        """Run the command with a Python bytecode cache of its own: a .pyc is matched to its source by
        size and whole-second mtime, so a shared cache could serve one run the other's code."""
        pycache = tempfile.mkdtemp(prefix="yoke-mutate-pycache.")
        try:
            return run_with({**os.environ, "PYTHONPYCACHEPREFIX": pycache}, echo)
        finally:
            shutil.rmtree(pycache, ignore_errors=True)

    def run_with(env, echo):
        """Run the command to its end, or to an interrupt's: its status and its output."""
        nonlocal child
        status, captured = 1, []
        child = subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                 stderr=subprocess.STDOUT, start_new_session=True, env=env)

        def stream():
            for chunk in iter(child.stdout.readline, b""):
                if echo:
                    sys.stdout.buffer.write(chunk)
                    sys.stdout.buffer.flush()
                captured.append(chunk)

        reader = threading.Thread(target=stream, daemon=True)
        reader.start()
        # After an interrupt the command gets INTERRUPT_GRACE seconds to end on its own; one that
        # ignores the signal is then ended with the rest of its group below, so the restore still runs.
        interrupted_at = None
        while True:
            try:
                status = child.wait(timeout=0.1)
                break
            except subprocess.TimeoutExpired:
                if interrupted is not None:
                    interrupted_at = interrupted_at or time.monotonic()
                    if time.monotonic() - interrupted_at > INTERRUPT_GRACE:
                        break
        # A process the command left behind would hold the output open and keep the file mutated.
        stop_group(child.pid)
        reader.join(5)
        return status, b"".join(captured).decode("utf-8", "replace")

    status, output = 1, ""
    try:
        with open(path, "r+b") as f:
            f.write(original.replace(old_b, new_b, 1))
            f.truncate()
        status, output = run(echo=True)
    except OSError as e:
        print(f"mutate: cannot run {command[0]}: {e.strerror}", file=sys.stderr)
        status = 2
    finally:
        if child is not None:
            stop_group(child.pid)
            child.wait()
        with open(path, "r+b") as f:
            f.write(original)
            f.truncate()
        with open(path, "rb") as f:
            restored = f.read() == original
        if restored:
            shutil.rmtree(backup_dir, ignore_errors=True)
        else:
            print(f"mutate: {path} does not match its original; the original is at {backup}", file=sys.stderr)

    if not restored:
        return 3
    print(f"mutate: {path} restored", file=sys.stderr)
    if interrupted is not None:
        return 128 + interrupted
    if status == 2 and child is None:
        return 2
    if status == 0:
        print("mutate: SURVIVED: the command passed with the mutation in place")
        return 0
    if status == RUN_AGAIN:
        print(f"mutate: NOT PROVEN: the command exited {status}, so this run doesn't count: see why above, then run it again")
        return 4
    red = red_tests(output)
    if not red:
        print(f"mutate: the command failed (exit {status}) but named no failing test: a build error is not a caught mutation")
        return status
    print("mutate: running the command again without the mutation, to see that it passes", file=sys.stderr, flush=True)
    plain_status, plain_output = run(echo=False)
    if interrupted is not None:
        return 128 + interrupted
    plain_red = red_tests(plain_output) if plain_status not in (0, RUN_AGAIN) else {}  # a passing shell test can print a stand-in's FAIL line
    if plain_status != 0 and not plain_red:
        why = "so that run doesn't count: run it again" if plain_status == RUN_AGAIN else "and names no test"
        print(f"mutate: NOT PROVEN: the command fails without the mutation too (exit {plain_status}), {why}:")
        print("\n".join(plain_output.splitlines()[-20:]))
        return 4
    a_check = any(name.startswith("AssertionError ") for name in red)
    if a_check and plain_red:
        print("mutate: NOT PROVEN: the check fails without the mutation too, and it stops at its first failure:")
        for line in plain_red.values():
            print(f"  {line}")
        return 4
    # A shell check's line can hold what it got, so one that is red either way may read differently in each run.
    reworded = [line for name, line in plain_red.items() if name.startswith("FAIL ") and name not in red]
    if reworded:
        print("mutate: NOT PROVEN: the shell test fails without the mutation too, so this may be the same check:")
        for line in reworded:
            print(f"  {line}")
        return 4
    caught = [line for name, line in red.items() if name not in plain_red]
    already = [line for name, line in red.items() if name in plain_red]
    if caught:
        print("mutate: CAUGHT by:")
        for line in caught:
            print(f"  {line}")
    if a_check:
        print("mutate: that is one run each way: if this check fails now and then without the mutation, run it again")
    if already:
        print("mutate: NOT PROVEN: these fail without the mutation too, so they say nothing about it:")
        for line in already:
            print(f"  {line}")
    return status if caught else 4


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
