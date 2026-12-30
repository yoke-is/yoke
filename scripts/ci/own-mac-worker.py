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
import signal
import stat
import subprocess
import sys
import time

ROOT = os.path.dirname(os.path.realpath(__file__))
JOB = os.path.join(ROOT, "job")
WORKER = os.path.join(JOB, "runner/bin/Runner.Worker")
HOME = os.path.expanduser("~")
SHARED_TMP = ["/private/tmp", os.path.realpath(os.confstr(65537))]  # 65537: _CS_DARWIN_USER_TEMP_DIR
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


def unlock(find):
    """Clears the flags, access lists and modes of what `find` finds. One at a time, so that each folder is opened up
    before find goes into it."""
    undo = '/usr/bin/chflags -h 0 "$1"; /bin/chmod -h -N "$1"; /bin/chmod -h u+rwx "$1"'
    subprocess.run([*find, "-exec", "/bin/sh", "-c", undo, "sh", "{}", ";"], stderr=subprocess.DEVNULL)


def delete(path):
    """Deletes a file or folder, whatever flags, modes or access lists a job set on it."""
    subprocess.run(["/bin/rm", "-rf", path], stderr=subprocess.DEVNULL)
    if os.path.lexists(path):  # Only what is locked is left, so unlocking it is quick.
        unlock(["/usr/bin/find", path])
        subprocess.run(["/bin/rm", "-rf", path])
    if os.path.lexists(path):
        raise RuntimeError(f"couldn't delete {path}")


def delete_new(path):
    """Deletes what appeared in a shared folder during a job. macOS's services and other users make folders there too,
    which only they can delete: in those, whatever this user has goes."""
    try:
        is_ = os.lstat(path)
    except FileNotFoundError:
        return
    if is_.st_uid == os.getuid() and not is_.st_flags & stat.SF_NOUNLINK:  # Only root can set that flag.
        return delete(path)
    if stat.S_ISDIR(is_.st_mode):
        mine = ["/usr/bin/find", path, "-mindepth", "1", "-user", str(os.getuid())]
        subprocess.run(["/bin/chmod", "u+rwx", path], stderr=subprocess.DEVNULL)
        unlock(mine)
        subprocess.run([*mine, "-delete"], stderr=subprocess.DEVNULL)
        if subprocess.run(mine, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL).stdout:
            raise RuntimeError(f"couldn't empty {path}")


def clear():
    """Ends what is left of a job and deletes its environment, and what it added to the shared temporary folders."""
    end_processes()
    if os.path.lexists(JOB):
        delete(JOB)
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


def main(args):
    # The runner gives up on a cancelled job by signalling this process. The job ends, and is still cleared away.
    def stop(*_):
        for pid in job_processes():
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass

    clear()
    make()
    handles = [int(h) for h in args[1:3] if h.isdigit()]  # The worker's ends of the runner's pipes.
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
