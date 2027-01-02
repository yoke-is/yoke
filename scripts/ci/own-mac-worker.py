#!/usr/bin/python3 -I
"""Stands in for the GitHub runner's bin/Runner.Worker on our own CI Mac, which the runner starts once per job.

Each job gets an environment of its own, copied for it and deleted after it, and a sandbox that lets it write nowhere
else but macOS's two shared temporary folders, where what it added is deleted with it: some tools use those whatever TMPDIR says. So a job can leave nothing behind for a later one: not a file, a changed tool or download, a setting, a scheduled
or launched program, or a process. Folders, all beside this file (scripts/ci/own-mac.md sets them up):

  runner/   the runner as unpacked, with its .runner file and without its sign-in      -> job/runner, checkout included
  home/     .cargo, .rustup and node22 as set up by a person; no job writes to them    -> job/home, the job's HOME
  job/      this job's copies. Gone between jobs.

It runs only as ~/own-mac/own-mac-worker.py, because on a Mac someone works on that would delete files of
theirs.

The copies are APFS clones, so they take seconds and no space. A job whose environment can't be made, or that follows one
that couldn't be cleared away, doesn't start: the runner reports it as failed.
"""
import ctypes
import hashlib
import json
import os
import re
import select
import signal
import stat
import subprocess
import sys
import time

ROOT = os.path.dirname(os.path.realpath(__file__))
JOB = os.path.join(ROOT, "job")
MOVED = os.path.join(ROOT, "moved")  # A folder moved out of a shared one, to delete it here.
WORKER = os.path.join(JOB, "runner/bin/Runner.Worker")
HOME = os.path.expanduser("~")
SHARED_TMP = ["/private/tmp", os.path.realpath(os.confstr(65537))]  # 65537: _CS_DARWIN_USER_TEMP_DIR
# macOS lets nothing that launchd started, as it did the runner, list or empty a folder of this name inside a folder of the
# user's temporary one, whoever made it. Its services make them in theirs at any time, and those stay, so no job reaches one.
CLOSED = "TemporaryItems"
BEFORE = os.path.join(ROOT, "shared-before.json")  # What was in them before the job. There until it is cleared away.
# A made-up service name that only this folder's sandbox refuses, which tells its processes from all others.
MARK = "is.yoke.own-mac-job." + hashlib.sha256(ROOT.encode()).hexdigest()[:16]

# Everything is allowed but what follows. `signal` and `mach-priv-task-port` keep a job off the runner itself, which
# holds the sign-in that later jobs come through. `ps` runs as root, which a sandbox refuses, and only reads. The rest
# would have another program, outside the sandbox, act for the job. Without SecurityServer and authd, a use of the
# keychain fails instead of asking on that Mac's screen and waiting for an answer. SecurityServer is
# open to the runner's own worker, because macOS's TLS, which its connection to GitHub uses, fails without it. That stops
# tools from asking by accident, not a job that sets out to: it could put a program of its own in the worker's place. The
# keychains' files, the user's and the Mac's own (which holds its Wi-Fi passwords), stay closed to that too.
SANDBOX = """(version 1)
(allow default)
(deny file-write*)
(allow file-write* (subpath (param "JOB")) (subpath "/dev") (subpath (param "TMP0")) (subpath (param "TMP1")))
(allow process-exec* (literal "/bin/ps") (with no-sandbox))
(deny file-read* (subpath (param "SSH")) (subpath (param "KEYCHAINS")) (subpath "/Library/Keychains") (literal (param "SIGN_IN")) (literal (param "SIGN_IN_KEY")))
(deny signal)
(allow signal (target same-sandbox))
(deny mach-priv-task-port)
(deny lsopen)
(deny appleevent-send)
(deny user-preference-write)
(deny mach-lookup (global-name "com.apple.pasteboard.1") (global-name "com.apple.DiskArbitration.diskarbitrationd"))
(deny mach-lookup (global-name "com.apple.securityd.xpc") (global-name "com.apple.authd"))
(deny mach-lookup (require-all (global-name "com.apple.SecurityServer") (require-not (process-path (param "WORKER")))))
(deny process-exec* (literal "/usr/bin/hdiutil"))
(deny mach-lookup (global-name (param "MARK")))
"""


def sandboxed(program):
    listener = os.path.join(HOME, "actions-runner")
    params = {
        "JOB": JOB,
        "WORKER": WORKER,
        "MARK": MARK,
        "TMP0": SHARED_TMP[0],
        "TMP1": SHARED_TMP[1],
        "SSH": os.path.join(HOME, ".ssh"),
        "KEYCHAINS": os.path.join(HOME, "Library/Keychains"),
        "SIGN_IN": os.path.join(listener, ".credentials"),
        "SIGN_IN_KEY": os.path.join(listener, ".credentials_rsaparams"),
    }
    with open(BEFORE) as f:
        rules = "".join(f"(deny file-write* (subpath {json.dumps(path, ensure_ascii=False)}))\n" for path in json.load(f))
    folder = re.sub(r"([^\w/-])", r"\\\1", SHARED_TMP[1])
    name = "".join(f"[{c.upper()}{c.lower()}]" for c in CLOSED)
    rules += f'(deny file-read* file-write* (regex #"^{folder}/[^/]+/{name}(/|$)"))\n'
    return ["/usr/bin/sandbox-exec", "-p", SANDBOX + rules, *(f"-D{k}={v}" for k, v in params.items()), *program]


_check = ctypes.CDLL("/usr/lib/libsandbox.1.dylib").sandbox_check
# It takes more after these, which Apple silicon passes in another way, so the fixed ones have to be named.
_check.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int]
GLOBAL_NAME = 2


def in_job(pid):
    """Whether a process is in the job's sandbox: that one refuses MARK and no other made-up name. Apple's refuse both."""
    return [_check(pid, b"mach-lookup", GLOBAL_NAME, ctypes.c_char_p(n.encode())) for n in (MARK, MARK + ".other")] == [1, 0]


def job_processes():
    """The pids in a job's sandbox, however they were started or cut loose from it."""
    pids = subprocess.run(["/bin/ps", "-U", str(os.getuid()), "-o", "pid="], capture_output=True, text=True, check=True).stdout
    return [pid for pid in map(int, pids.split()) if in_job(pid)]


def end_processes():
    for _ in range(50):
        pids = job_processes()
        if not pids:
            return
        for pid in pids:
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        time.sleep(0.1)
    raise RuntimeError(f"processes of a job won't end: {pids}")


def shared():
    """Everything in the shared temporary folders."""
    return [entry.path for folder in SHARED_TMP for entry in os.scandir(folder)]


def unlock(path):
    """Clears the flags, access lists and modes of a file, or of a folder and all in it. One at a time, so that each folder
    is opened up before find goes into it. The first comes before find, which opens it before it runs anything."""
    undo = ["/bin/sh", "-c", '/usr/bin/chflags -h 0 "$1"; /bin/chmod -h -N "$1"; /bin/chmod -h u+rwx "$1"', "sh"]
    subprocess.run([*undo, path], stderr=subprocess.DEVNULL)
    subprocess.run(["/usr/bin/find", path, "-mindepth", "1", "-exec", *undo, "{}", ";"], stderr=subprocess.DEVNULL)


def delete(path):
    """Deletes a file or folder, whatever flags, modes or access lists a job set on it."""
    subprocess.run(["/bin/rm", "-rf", path], stderr=subprocess.DEVNULL)
    if os.path.lexists(path):  # Only what is locked is left, so unlocking it is quick.
        unlock(path)
        subprocess.run(["/bin/rm", "-rf", path])
    if os.path.lexists(path):
        raise RuntimeError(f"couldn't delete {path}")


def delete_new(path):
    """Deletes what appeared in a shared folder during a job. macOS's services and other users make folders there too,
    which only they can delete: in those, whatever this user has goes, but for a folder macOS keeps closed."""
    try:
        is_ = os.lstat(path)
    except FileNotFoundError:
        return
    mine = is_.st_uid == os.getuid()
    if mine and not is_.st_flags & stat.SF_NOUNLINK:  # Only root can set that flag.
        try:
            return delete(path)
        except RuntimeError:  # A closed folder in it isn't closed anywhere else.
            try:
                os.rename(path, MOVED)
            except OSError as e:
                raise RuntimeError(f"couldn't delete or move {path}") from e
            return delete(MOVED)
    if stat.S_ISDIR(is_.st_mode):
        subprocess.run(["/bin/chmod", "u+rwx", path], stderr=subprocess.DEVNULL)
        closed = CLOSED.lower() if os.path.dirname(path) == SHARED_TMP[1] else None
        try:
            inside = [entry.path for entry in os.scandir(path) if entry.name.lower() != closed]
        except FileNotFoundError:
            return
        except PermissionError as e:  # Another user's can be closed to this one, and so to its jobs.
            if mine:
                raise RuntimeError(f"couldn't empty {path}") from e
            return
        for each in inside:
            try:
                delete_new(each)
            except PermissionError as e:  # From looking at it, in a folder that can be listed and no more.
                if mine:
                    raise RuntimeError(f"couldn't empty {path}") from e


def clear():
    """Ends what is left of a job and deletes its environment, and what it added to the shared temporary folders."""
    end_processes()
    for path in (JOB, MOVED):
        if os.path.lexists(path):
            delete(path)
    if not os.path.exists(BEFORE):
        return
    with open(BEFORE) as f:
        before = set(json.load(f))
    for path in shared():
        if path not in before:
            delete_new(path)
    os.remove(BEFORE)


def make():
    with open(BEFORE + ".new", "w") as f:
        json.dump(shared(), f)
    os.rename(BEFORE + ".new", BEFORE)
    os.mkdir(JOB, 0o700)
    for name in ("runner", "home"):
        subprocess.run(["/bin/cp", "-Rc", os.path.join(ROOT, name), os.path.join(JOB, name)], check=True)
    os.mkdir(os.path.join(JOB, "tmp"))


def environment():
    home = os.path.join(JOB, "home")
    tools = [os.path.join(home, d) for d in (".cargo/bin", "node22/bin")]
    return {
        **os.environ,
        "HOME": home,
        "TMPDIR": os.path.join(JOB, "tmp") + "/",
        "PATH": ":".join([*tools, "/usr/bin", "/bin", "/usr/sbin", "/sbin"]),
        "OWN_MAC_JOB": "1",  # own-mac-job-started.sh refuses a job without it.
    }


def take_message(handle):
    """Reads the job the runner is sending, and drops it. If its worker ends before that, the runner reports nothing, and
    GitHub shows the job as running until its time limit."""
    wait = 30
    while select.select([handle], [], [], wait)[0] and os.read(handle, 65536):
        wait = 1


def main(args):
    # The runner gives up on a cancelled job by signalling this process. The job ends, and is still cleared away.
    def stop(*_):
        for pid in job_processes():
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass

    handles = [int(h) for h in args[1:3] if h.isdigit()]  # The worker's ends of the runner's pipes: in, then out.
    try:
        clear()
        make()
    except BaseException:
        if handles:
            take_message(handles[0])
        raise
    worker = subprocess.Popen(
        sandboxed([WORKER, *args]),
        env=environment(), cwd=os.path.join(JOB, "runner/bin"), pass_fds=handles,
    )
    for s in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        signal.signal(s, stop)
    for handle in handles:
        os.close(handle)
    code = worker.wait()
    clear()
    return code if code >= 0 else 128 - code


if __name__ == "__main__":
    if ROOT != os.path.join(os.path.realpath(HOME), "own-mac"):
        sys.exit("This runs only from ~/own-mac on a Mac set up for CI: it deletes what is new in the shared temporary folders.")
    sys.exit(main(sys.argv[1:]))
