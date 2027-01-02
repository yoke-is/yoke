#!/usr/bin/env python3
"""Run a bounded browser check with its own Vite server, then stop only that server."""
from __future__ import annotations

import argparse
import codecs
import contextlib
import os
from pathlib import Path
import re
import shutil
import signal
import socket
import shlex
import subprocess
import sys
import time
import tempfile
import threading


def wait_for(child, timeout):
    """child.wait(timeout), but a TimeoutExpired only counts once the time is really up.

    Python 3.15.0 to 3.15.3 on macOS can raise it just as the child exits, once more than half the
    timeout has passed: they take the time already waited off the deadline (python/cpython#162438)."""
    deadline = time.monotonic() + timeout
    while True:
        try:
            return child.wait(timeout=max(0, deadline - time.monotonic()))
        except subprocess.TimeoutExpired:
            if time.monotonic() >= deadline:
                raise


def stop(child):
    # An unreaped live child pins its PID/group identity. Never find a process by port or name.
    # macOS answers killpg with PermissionError when that child has exited since the poll.
    if child is None or child.poll() is not None:
        return
    try:
        os.killpg(child.pid, signal.SIGTERM)
    except (ProcessLookupError, PermissionError):
        pass
    try:
        wait_for(child, 3)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(child.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            pass
        wait_for(child, 3)


class NotStarted(RuntimeError):
    """Vite never announced its URL, so no check ran against it."""


def wait_ready(child, log, port, timeout):
    deadline = time.monotonic() + timeout
    output, offset = b"", 0
    while time.monotonic() < deadline:
        if child.poll() is not None:
            raise NotStarted("Vite exited before announcing its own listening URL")
        # pread leaves the child's write offset alone. A file cannot fill a pipe buffer,
        # and it keeps readiness tied to this child rather than a preexisting listener.
        chunk = os.pread(log.fileno(), 4096, offset)
        offset += len(chunk)
        output = (output + chunk)[-16384:]
        plain = re.sub(rb"\x1b\[[0-9;]*m", b"", output)
        if re.search(rb"\bLocal:\s+http://127\.0\.0\.1:" + str(port).encode() + rb"(?:/|\s)", plain):
            return
        if not chunk:
            time.sleep(min(0.02, max(0, deadline - time.monotonic())))
    raise NotStarted("Vite did not announce readiness before the startup deadline")


def server_log(log, limit=8192):
    """The end of the dev server's output, for a failed check: a reload Vite sent the page shows there."""
    try:
        size = os.fstat(log.fileno()).st_size
        text = os.pread(log.fileno(), limit, max(0, size - limit)).decode(errors="replace").strip()
    except OSError:
        return
    if text:
        print(f"Dev server output{' (its end)' if size > limit else ''}:\n{text}", file=sys.stderr, flush=True)


# check-ui's exit status for a check that didn't pass while files changed under it (EX_TEMPFAIL: try again).
INVALID = 75


def source_changes(log, repo):
    """The files Vite named when it updated or reloaded pages, or itself, after a source file changed."""
    try:
        text = os.pread(log.fileno(), os.fstat(log.fileno()).st_size, 0).decode(errors="replace")
    except OSError:
        return []
    text = re.sub(r"\x1b\[[0-9;]*m", "", text)
    named = re.findall(r"\[vite\] (?:\(client\) )?(?:"
                       r"(?:page reload|hmr update) (.+?)(?: \(x\d+\))?$"
                       r"|(.+) changed, restarting server"
                       r"|changed tsconfig file detected: (.+) - Clearing cache)", text, re.M)
    return list(dict.fromkeys(file.split("?")[0].removeprefix(f"{repo}/").lstrip("/") for found in named for file in "".join(found).split(", ")))


def judged(result, log, repo):
    """The run's exit status, once it is known whether the page's sources changed under it."""
    changed = source_changes(log, repo)
    if not changed:
        return result
    files = ", ".join(changed[:5]) + (f" and {len(changed) - 5} more" if len(changed) > 5 else "")
    if result == 0:
        print(f"Source files changed while this check ran, and Vite updated its page ({files}). It passed, but not on one "
              "version of the code: run it again before you count on it.", file=sys.stderr, flush=True)
        return 0
    print(f"INVALID RUN: source files changed while this check ran, and Vite updated or reloaded its page ({files}). "
          f"Don't read its result ({result}) as a bug in the app: run it again while nothing edits this checkout, "
          "or from a worktree of its own.", file=sys.stderr, flush=True)
    return INVALID


def chromium_path(repo):
    """The Chromium build the repo's pinned playwright-core launches, or "" when it can't say."""
    probe = "import {chromium} from 'playwright-core'; console.log(chromium.executablePath())"
    try:
        found = subprocess.run(["node", "--input-type=module", "-e", probe], cwd=repo,
                               capture_output=True, text=True, timeout=15)
    except (OSError, subprocess.TimeoutExpired):
        return ""
    return found.stdout.strip() if found.returncode == 0 else ""


def browser_hint(path, env):
    # `npx playwright install` fetches the latest Playwright's browsers, not this pin's.
    if env.get("CHROME") or env.get("CHROME_PATH") or not path or Path(path).exists():
        return None
    return (f"playwright-core's Chromium is not installed ({path}). Headless checks that use it "
            "will fail; install it with: npx playwright-core install chromium")


def follow(log, done, out):
    """Show a check's log file on the terminal as it grows, until `done` is set and it's all shown.

    The check writes to the file itself rather than to a pipe: Node writes to a pipe on macOS
    asynchronously, so a check that logs and then calls process.exit() could lose its last lines."""
    text = codecs.getincrementaldecoder("utf-8")(errors="replace")
    offset = 0
    while True:
        finished = done.is_set()
        try:
            chunk = os.pread(log.fileno(), 65536, offset)
        except (OSError, ValueError):
            # Closed under us after the run's cleanup stopped waiting for this thread.
            return
        offset += len(chunk)
        with contextlib.suppress(OSError, ValueError):
            out.write(text.decode(chunk, final=finished and not chunk))
            out.flush()
        if not chunk:
            if finished:
                return
            time.sleep(0.05)


@contextlib.contextmanager
def slot(label):
    """Hold one of this Mac's heavy-work slots (scripts/slot.sh), waiting for one to come free."""
    command = ["bash", str(Path(__file__).with_name("slot.sh")), "--hold", "--label", label]
    # In a session of its own, so a Ctrl-C doesn't give the slot back before the cleanup is done.
    with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, start_new_session=True) as holder:
        try:
            # It prints "held" once it has a slot or has given up waiting; either way the run goes on.
            holder.stdout.readline()
            # A check that asks slot.sh for a slot itself uses this one, or it would wait for its own.
            os.environ["YOKE_SLOT_HELD"] = str(holder.pid)
            yield
        finally:
            # Gives the slot back, or stops waiting for one. If this process is killed instead, the
            # holder's stdin closes, and it keeps no slot after that.
            holder.terminate()


def screenshot_retry(repo):
    """NODE_OPTIONS that load dev/webBuild.mjs into the check, which tries a refused screenshot again."""
    module = repo / "dev/webBuild.mjs"
    if not module.is_file():
        return {}
    # As a URL, a path with spaces needs no quoting.
    return {"NODE_OPTIONS": f"{os.environ.get('NODE_OPTIONS', '')} --import={module.resolve().as_uri()}".strip()}


def dependencies_ready(repo):
    """npm writes node_modules/.package-lock.json on every install; a copy emptied through a link has none."""
    modules = repo / "node_modules"
    return (modules / "vite/bin/vite.js").is_file() and (modules / ".package-lock.json").is_file()


def dependencies_fix(repo):
    """What to run. Where checkouts share one node_modules through a link, npm ci through that link
    empties the copy for all of them, so name the script that links it instead. A node_modules
    that is its own folder belongs to this checkout alone, and npm ci is right there."""
    modules = repo / "node_modules"
    if modules.is_dir() and not modules.is_symlink():
        return f"run npm ci in {repo} first."
    for folder in (repo, *repo.parents):
        script = folder / ".build-cache/bin/node-modules"
        if script.is_file():
            return f"run {script} {repo} to link it (not npm ci, which empties a shared copy)."
    if modules.is_symlink():
        return "it links to a copy other checkouts share: link it to a full copy again, not npm ci through the link."
    return f"run npm ci in {repo} first."


def node_too_old(repo):
    """A one-line refusal when the `node` on PATH is older than the major version in .nvmrc, else None.

    Vite fails under an older Node before it serves anything, on both sides of a --base run, which
    would otherwise read as a check that fails on the base too."""
    try:
        wanted = int((repo / ".nvmrc").read_text().strip().lstrip("v").split(".")[0])
    except (OSError, ValueError):
        return None
    try:
        found = subprocess.run(["node", "-v"], capture_output=True, text=True, timeout=15)
        have = found.stdout.strip()
        major = int(have.lstrip("v").split(".")[0])
    except (OSError, subprocess.TimeoutExpired, ValueError):
        return f"check-ui: can't run node -v; this checkout needs Node {wanted} (.nvmrc), e.g. nvm use {wanted}"
    if major < wanted:
        return f"check-ui: node on PATH is {have}, but this checkout needs Node {wanted} (.nvmrc): switch first, e.g. nvm use {wanted}"
    return None


def zero_explained(repo, command, base, timeout=120, startup_timeout=30, **_options):
    """Whether the command shows what its exit status 0 on `base` means; says so when it may mean nothing."""
    if "SHOT_TAG=after" in command:
        return True  # Its own tag wins, so nothing was skipped.
    scripts = [arg for arg in command if Path(arg).suffix in (".mjs", ".js", ".cjs", ".ts", ".mts", ".py", ".sh") and (repo / arg).is_file()]
    for script in scripts:
        text = (repo / script).read_text(errors="replace")
        if "SHOT_TAG" in text and re.search(r"""(?:[!=]==?|startsWith\(|includes\()\s*["'`]-?(?:before|after)["'`]""", text):
            limits = "".join(f" {flag} {value:g}" for flag, value, default in (
                ("--timeout", timeout, 120), ("--startup-timeout", startup_timeout, 30)) if value != default)
            print(f"That 0 on {base} may mean nothing: {script} does something else when SHOT_TAG=before, so it may have skipped its asserts there. "
                  f"To run them on {base}: python3 scripts/check-ui.py{limits} --base {base} -- env SHOT_TAG=after {shlex.join(command)} "
                  "(give it another output folder: both sides save under the after names)", flush=True)
            return True
    return bool(scripts)


def never_ready(log_dir, name):
    """Whether the error a failed check ended on was a wait for the page itself, not one of its asserts.

    Playwright's error names the call that gave up (`page.goto: Timeout 30000ms exceeded.`), and a few
    lines on, what it waited for. Node may print more about the same error after that."""
    try:
        said = (Path(log_dir) / f"{name}.log").read_text(errors="replace")
    except (OSError, TypeError):
        return False
    errors = list(re.finditer(r"^\s*(?:\w*Error(?: \[\w+\])?: |(?:\w*Error: )?[\w.]+: Timeout \d+ms exceeded)", said, re.M))
    if not errors:
        return False
    last = said[errors[-1].start():][:600]
    gave_up = re.match(r"\s*(?:\w*Error: )?(?:Scene [\w-]+: )?([\w.]+): Timeout \d+ms exceeded", last)
    return bool(gave_up) and (gave_up[1] in ("page.goto", "page.reload")
                              or bool(re.search(r"""waiting for locator\(['"]html\[data-mock-ready\](?: \.window| :is\(\.window, main\.first-run\))?['"]\)""", last)))


def never_ready_note(where=""):
    return (f"The page never became ready{where}, so the check never reached what it tests. Either the app failed to start "
            f"(open the page and read its console), or this machine is too busy: its load is {os.getloadavg()[0]:.0f} on {os.cpu_count()} cores.")


def check(repo, command, timeout=120, startup_timeout=30, port=None, server_command=None, site=None, env=None,
          log_dir=None, name="check"):
    result = run_check(repo, command, timeout, startup_timeout, port, server_command, site, env, log_dir, name)[0]
    if result not in (0, INVALID) and never_ready(log_dir, name):
        print(never_ready_note(), flush=True)
    return result


def run_check(repo, command, timeout=120, startup_timeout=30, port=None, server_command=None, site=None, env=None,
              log_dir=None, name="check"):
    """check(), and whether Vite started: (exit status, started)."""
    if not command or timeout <= 0 or startup_timeout <= 0:
        raise ValueError("a check command and positive timeouts are required")
    if server_command is None and not dependencies_ready(repo):
        modules = repo / "node_modules"
        what = ("has Vite but no .package-lock.json, the record npm writes by default, so check-ui treats it as incomplete"
                if (modules / "vite/bin/vite.js").is_file() else "is missing or empty, so Vite can't start")
        print(f"node_modules in {repo} {what}; {dependencies_fix(repo)}", file=sys.stderr)
        return 1, False
    if port is None:
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            port = probe.getsockname()[1]
    argv = server_command(port) if server_command else [
        "node", str(repo / "node_modules/vite/bin/vite.js"), "--host", "127.0.0.1",
        "--port", str(port), "--strictPort",
    ]
    server = checker = log = kept = shown = None
    started = False
    done = threading.Event()
    try:
        # With log_dir, the run's whole output stays in NAME.log and the server's in NAME-vite.log, so
        # a one-off failure can be read after it scrolled by or was interleaved with another run's.
        log = open(Path(log_dir) / f"{name}-vite.log", "w+b") if log_dir else tempfile.TemporaryFile()
        kept = open(Path(log_dir) / f"{name}.log", "w+b") if log_dir else None
        server = subprocess.Popen(argv, cwd=site or repo, stdin=subprocess.DEVNULL,
                                  stdout=log, stderr=subprocess.STDOUT,
                                  env={**os.environ, "NO_COLOR": "1"}, start_new_session=True)
        wait_ready(server, log, port, startup_timeout)
        started = True
        url = f"http://127.0.0.1:{port}/dev/mock.html"
        print(f"Dev mock ready: {url}", flush=True)
        # Kept, stdout and stderr share one file in the order they were written, shown on stdout.
        # A Python check writing to a file holds its output back unless it's told not to.
        unbuffered = {"PYTHONUNBUFFERED": "1"} if kept else {}
        checker = subprocess.Popen(command, cwd=repo, env={**os.environ, **unbuffered, **screenshot_retry(repo), **(env or {}), "YOKE_MOCK_URL": url},
                                   stdin=subprocess.DEVNULL, stdout=kept, stderr=subprocess.STDOUT if kept else None,
                                   start_new_session=True)
        if kept:
            shown = threading.Thread(target=follow, args=(kept, done, sys.stdout), daemon=True)
            shown.start()
        result = wait_for(checker, timeout)
        if result != 0:
            server_log(log)
        return judged(result if result >= 0 else 128 - result, log, repo), True
    except subprocess.TimeoutExpired:
        print("UI check timed out; stopping its owned children", file=sys.stderr)
        server_log(log)
        return judged(124, log, repo), True
    except NotStarted as error:
        print(str(error), file=sys.stderr)
        server_log(log)
        return 1, False
    except (OSError, RuntimeError, TimeoutError) as error:
        print(str(error), file=sys.stderr)
        return 1, started
    finally:
        stop(checker)
        stop(server)
        done.set()
        if shown:
            shown.join(timeout=3)
        if log:
            log.close()
        if kept:
            kept.close()
            # The reader may be gone, as when a terminal closes; that mustn't make a stopped run a failed one.
            with contextlib.suppress(OSError, ValueError):
                print(f"Full output of this run: {kept.name} (dev server: {log.name})", flush=True)


def compare(repo, command, base, **options):
    return compare_both(repo, command, base, **options)[0]


def compare_both(repo, command, base, **options):
    """compare(), and whether either run failed: (exit status, failed).

    Run the check on this checkout (SHOT_TAG=after), then on `base`'s files (SHOT_TAG=before).

    The check script still runs from this checkout; only the page Vite serves comes from `base`,
    exported to a temporary folder that shares this checkout's node_modules. The after run's
    status is the result: a before run may fail where the change is missing."""
    found = subprocess.run(["git", "-C", str(repo), "rev-parse", "--verify", "--quiet", f"{base}^{{commit}}"],
                           capture_output=True, text=True)
    if found.returncode != 0:
        print(f"--base {base}: not a commit in {repo}", file=sys.stderr)
        return 1, True
    if "SHOT_TAG" in os.environ:
        print(f"SHOT_TAG={os.environ['SHOT_TAG']} from your shell is ignored: --base names the runs after and before.",
              file=sys.stderr, flush=True)
    git = lambda *a: subprocess.run(["git", "-C", str(repo), *a], capture_output=True, text=True).stdout.split()
    mock = sorted(set(git("diff", "--name-only", found.stdout.strip(), "--", "dev/mock*")
                      + git("ls-files", "--others", "--exclude-standard", "--", "dev/mock*")))
    if mock:
        # The before run serves the base's mock, so a case that needs this checkout's mock
        # behaves there as it always did, and can pass on the base without testing anything.
        print(f"This checkout's mock differs from {base}'s ({', '.join(mock)}), and the before run uses {base}'s: "
              "a case that needs this checkout's mock can't go red there. Mutation-check it instead (undo the fix, keep the mock), "
              "and make the check fail when its premise didn't hold.", flush=True)
    after, after_started = run_check(repo, command, env={"SHOT_TAG": "after"}, name="after", **options)
    if after == INVALID:
        print(f"The run on this checkout doesn't count, so {base} wasn't tried", flush=True)
        return after, True
    with tempfile.TemporaryDirectory(prefix="check-ui-base-") as folder:
        archive = subprocess.Popen(["git", "-C", str(repo), "archive", found.stdout.strip()], stdout=subprocess.PIPE)
        untar = subprocess.run(["tar", "-x", "-C", folder], stdin=archive.stdout)
        archive.stdout.close()
        if archive.wait() != 0 or untar.returncode != 0:
            print(f"--base {base}: couldn't export its files", file=sys.stderr)
            return 1, True
        if (repo / "node_modules").exists():
            os.symlink(repo / "node_modules", Path(folder) / "node_modules")
        print(f"Before ({base}):", flush=True)
        before, before_started = run_check(repo, command, site=Path(folder), env={"SHOT_TAG": "before"},
                                           name="before", **options)
    # Two exit codes from runs where Vite never served the page say nothing about the check.
    missing = [side for side, started in (("this checkout", after_started), (base, before_started)) if not started]
    if missing:
        print(f"Vite didn't start on {' or '.join(missing)}, so nothing was compared", flush=True)
        return after or 1, True
    print(f"Check exited {after} on this checkout and {before} on {base}", flush=True)
    log_dir = options.get("log_dir")
    unready = [side for side, result, name in (("this checkout", after, "after"), (base, before, "before"))
               if result != 0 and never_ready(log_dir, name)]
    if unready:
        print(never_ready_note(f" on {' or '.join(unready)}"), flush=True)
    if before == 0 and not zero_explained(repo, command, base, **options):
        # One that skips its asserts under SHOT_TAG=before exits 0 whatever the base does.
        print("A check that skips its asserts when SHOT_TAG=before also exits 0 there, "
              "so read its before shots rather than that status.", flush=True)
    return after, after != 0 or before != 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", type=Path, default=Path(__file__).resolve().parent.parent)
    parser.add_argument("--timeout", type=float, default=120, help="check deadline, in seconds")
    parser.add_argument("--startup-timeout", type=float, default=30)
    parser.add_argument("--base", metavar="REF",
                        help="also run the check against REF's files (e.g. origin/main), for before shots")
    parser.add_argument("--log-dir", type=Path, metavar="DIR",
                        help="keep each run's full output here (default: a new folder under the temp dir, "
                             "removed unless the check fails); "
                             "the check's stdout and stderr go to one file, in order, and show on stdout")
    parser.add_argument("command", nargs=argparse.REMAINDER, help="-- followed by a headless check command")
    args = parser.parse_args()
    command = args.command[1:] if args.command[:1] == ["--"] else args.command
    if not command or args.timeout <= 0 or args.startup_timeout <= 0:
        parser.error("a check command and positive timeouts are required")
    too_old = node_too_old(args.repo.resolve())
    if too_old:
        print(too_old, file=sys.stderr, flush=True)
        return 2
    signals = (signal.SIGINT, signal.SIGTERM, signal.SIGHUP)
    def interrupted(signum, _frame):
        # Later stop signals must not interrupt the owned-child cleanup.
        for item in signals:
            signal.signal(item, signal.SIG_IGN)
        raise SystemExit(128 + signum)
    previous = {item: signal.signal(item, interrupted) for item in signals
                if signal.getsignal(item) != signal.SIG_IGN}
    own_logs = failed = None
    try:
        log_dir = args.log_dir or Path(tempfile.mkdtemp(prefix="check-ui-logs-"))
        own_logs = None if args.log_dir else log_dir
        log_dir.mkdir(parents=True, exist_ok=True)
        hint = browser_hint(chromium_path(args.repo.resolve()), os.environ)
        if hint:
            print(hint, file=sys.stderr, flush=True)
        # Taken before any deadline starts, so waiting for a slot can't time a check out.
        with slot(f"check-ui {args.repo.resolve()}"):
            if args.base:
                result, failed = compare_both(args.repo.resolve(), command, args.base, timeout=args.timeout,
                                              startup_timeout=args.startup_timeout, log_dir=log_dir)
            else:
                result = check(args.repo.resolve(), command, args.timeout, args.startup_timeout, log_dir=log_dir)
                failed = result != 0
        return result
    except Exception:
        failed = True
        raise
    finally:
        # The logs are there to read a failure after it scrolled by, so only a failed run's stay. With
        # --base, one that fails on the base counts too: which assert went red there is the point.
        for signum in previous:
            signal.signal(signum, signal.SIG_IGN)
        wrote = own_logs is not None and own_logs.is_dir() and any(own_logs.iterdir())
        if own_logs and not (failed and wrote):
            shutil.rmtree(own_logs, ignore_errors=True)
            if wrote:
                why = "it was stopped" if failed is None else "the check passed"
                with contextlib.suppress(OSError, ValueError):
                    print(f"Removed this run's logs, as {why}; --log-dir DIR keeps them.", flush=True)
        for signum, handler in previous.items():
            signal.signal(signum, handler)


if __name__ == "__main__":
    raise SystemExit(main())
