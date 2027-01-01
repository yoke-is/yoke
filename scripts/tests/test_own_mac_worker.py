"""own-mac-worker.py on a real Mac: what a job can't leave behind. Needs macOS's own sandbox, so it skips elsewhere."""
import importlib.util
import os
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

SCRIPT = os.path.join(os.path.dirname(__file__), "..", "ci", "own-mac-worker.py")


@unittest.skipUnless(sys.platform == "darwin", "macOS only")
class OwnMacWorker(unittest.TestCase):
    def setUp(self):
        self.root = os.path.realpath(tempfile.mkdtemp(prefix="own-mac-worker-test-"))  # The sandbox names real paths.
        self.addCleanup(self.remove)
        shutil.copy(SCRIPT, self.root)
        self.shared = [f"{self.root}/tmp0", f"{self.root}/tmp1"]
        for d in self.shared:
            os.mkdir(d)
        # The real shared folders hold other programs' files on this Mac, so stand-ins are used instead.
        with open(f"{self.root}/run.py", "w") as f:
            f.write(
                "import glob, importlib.util, sys\n"
                f"spec = importlib.util.spec_from_file_location('w', {self.root + '/own-mac-worker.py'!r})\n"
                "w = importlib.util.module_from_spec(spec); spec.loader.exec_module(w)\n"
                f"w.SHARED_TMP = {self.shared!r}\n"
                # Only root can set the flag macOS puts on its services' folders, so one a test may set stands in for it.
                "w.stat.SF_NOUNLINK = w.stat.UF_HIDDEN\n"
                # macOS closes a TemporaryItems folder only to what launchd started, which a test isn't. Here it's put
                # back after each delete instead.
                "real = w.subprocess.run\n"
                "def run(*args, **kw):\n"
                "    closed = glob.glob(w.SHARED_TMP[1] + '/*/TemporaryItems')\n"
                "    try: return real(*args, **kw)\n"
                "    finally: [w.os.makedirs(d, exist_ok=True) for d in closed]\n"
                "w.subprocess.run = run\n"
                "sys.exit(w.main(sys.argv[1:]))\n"
            )
        self.kept = sorted(["home", "own-mac-worker.py", "runner", "run.py", "tmp0", "tmp1"])
        os.makedirs(f"{self.root}/runner/bin")
        os.makedirs(f"{self.root}/home/.cargo/bin")
        with open(f"{self.root}/home/.cargo/bin/tool", "w") as f:
            f.write("as set up")

    def job(self, body, *args):
        """Runs `body` as the job's worker. Returns its exit code and output."""
        worker = f"{self.root}/runner/bin/Runner.Worker"
        with open(worker, "w") as f:
            f.write(f"#!/bin/bash\nROOT={self.root}\n{body}\n")
        os.chmod(worker, 0o755)
        r = subprocess.run(["/usr/bin/python3", "-B", f"{self.root}/run.py", *args], capture_output=True, text=True, timeout=60)
        return r.returncode, r.stdout + r.stderr

    def remove(self):
        """A test that fails can leave files a job locked, which a plain delete can't remove."""
        undo = '/usr/bin/chflags -h 0 "$1"; /bin/chmod -h -N "$1"; /bin/chmod -h u+rwx "$1"'
        subprocess.run(["/usr/bin/find", self.root, "-exec", "/bin/sh", "-c", undo, "sh", "{}", ";"], stderr=subprocess.DEVNULL)
        shutil.rmtree(self.root)

    def left(self):
        return sorted(os.listdir(self.root))

    def test_a_job_gets_copies_of_its_own_and_its_exit_code_is_the_workers(self):
        code, out = self.job('cat "$HOME/.cargo/bin/tool"; echo " $HOME $TMPDIR $OWN_MAC_JOB $*"; exit 102', "spawnclient", "x", "y")
        self.assertEqual((code, out), (102, f"as set up {self.root}/job/home {self.root}/job/tmp/ 1 spawnclient x y\n"))
        self.assertEqual(self.left(), self.kept)

    def test_a_job_cant_write_outside_its_copies(self):
        for path in ("$ROOT/home/.cargo/bin/tool", "$ROOT/own-mac-worker.py", "$ROOT/runner/x", "$ROOT/x", "/private/tmp/own-mac-test-$$", "/Users/Shared/own-mac-test-$$"):
            code, out = self.job(f'if (echo hi >> "{path}") 2>/dev/null; then echo written; else echo refused; fi')
            self.assertEqual((code, out), (0, "refused\n"), path)

    def test_a_hard_link_to_a_file_outside_cant_be_made_to_write_through(self):
        out = self.job('ln "$ROOT/home/.cargo/bin/tool" "$HOME/link" 2>/dev/null || echo refused; echo changed >> "$HOME/link"; touch "$HOME/a"; ln "$HOME/a" "$HOME/b" && echo linked')[1]
        self.assertEqual(out, "refused\nlinked\n")
        with open(f"{self.root}/home/.cargo/bin/tool") as f:
            self.assertEqual(f.read(), "as set up")

    def test_what_a_job_adds_to_the_shared_temporary_folders_goes_and_what_was_there_stays(self):
        with open(f'{self.shared[1]}/was "there"', "w") as f:
            f.write("before")
        self.assertEqual(self.job(f"(echo hi > '{self.shared[1]}/was \"there\"') 2>/dev/null || echo refused")[1], "refused\n")
        code, out = self.job(f'for d in {" ".join(self.shared)}; do mkdir "$d/x"; echo hi > "$d/x/f"; ln -s "$ROOT/home" "$d/link"; chflags uchg "$d/x/f"; cat "$d/x/f"; done')
        self.assertEqual((code, out), (0, "hi\nhi\n"))
        self.assertEqual([os.listdir(d) for d in self.shared], [[], ['was "there"']])
        self.assertTrue(os.path.exists(f"{self.root}/home/.cargo/bin/tool"))

    def test_nothing_stays_in_a_folder_macos_keeps_in_the_shared_ones(self):
        there, new = f"{self.shared[1]}/service", f"{self.shared[1]}/new-service"
        os.mkdir(there)
        subprocess.run(["/usr/bin/chflags", "hidden", there], check=True)
        out = self.job(f'touch {there}/left 2>/dev/null || echo refused; mkdir {new}; chflags hidden {new}; mkdir {new}/d; touch {new}/d/left; chflags uchg {new}/d/left; mkdir -p {new}/e/f; chmod +a "everyone deny delete" {new}/e/f; chmod 000 {new}/e {new}')[1]
        self.assertEqual(out, "refused\n")
        self.assertEqual((os.listdir(there), os.listdir(new)), ([], []))

    def test_a_folder_macos_keeps_closed_doesnt_stop_later_jobs(self):
        service, plain = f"{self.shared[1]}/service", f"{self.shared[1]}/plain"
        for d in (service, plain):
            os.makedirs(f"{d}/TemporaryItems")
            open(f"{d}/left", "w").close()
        open(f"{service}/TemporaryItems/the-services", "w").close()
        subprocess.run(["/usr/bin/chflags", "hidden", service], check=True)
        with open(f"{self.root}/shared-before.json", "w") as f:
            f.write("[]")  # As if both had appeared during the last job.
        for _ in range(2):
            self.assertEqual(self.job("echo ran"), (0, "ran\n"))
        self.assertEqual((os.listdir(self.shared[1]), os.listdir(service)), (["service"], ["TemporaryItems"]))
        self.assertEqual(os.listdir(f"{service}/TemporaryItems"), ["the-services"])

    def test_a_job_cant_use_a_folder_macos_keeps_closed(self):
        tmp = self.shared[1]
        code, out = self.job(
            f"mkdir {tmp}/a; for n in TemporaryItems temporaryitems; do mkdir {tmp}/a/$n 2>/dev/null || echo refused; done\n"
            f'mkdir -p "$HOME/b/TemporaryItems"; echo hi > "$HOME/b/TemporaryItems/f"; cat "$HOME/b/TemporaryItems/f"\n'
            f'mv "$HOME/b" {tmp}/b; cat {tmp}/b/TemporaryItems/f 2>/dev/null || echo refused'
        )
        self.assertEqual((code, out), (0, "refused\nrefused\nhi\nrefused\n"))
        self.assertEqual((os.listdir(tmp), self.left()), ([], self.kept))

    def test_another_users_closed_or_vanished_folder_doesnt_stop_a_job(self):
        spec = importlib.util.spec_from_file_location("own_mac_worker", SCRIPT)
        worker = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(worker)
        folder = f"{self.shared[1]}/theirs"
        os.makedirs(f"{folder}/d")
        os.chflags(folder, stat.UF_HIDDEN)
        with mock.patch.object(worker.subprocess, "run"):  # Another user's folder can't be opened up.
            for mode in (0o444, 0o000):
                os.chmod(folder, mode)
                with self.assertRaises(RuntimeError), mock.patch.object(worker.stat, "SF_NOUNLINK", stat.UF_HIDDEN):
                    worker.delete_new(folder)
                with mock.patch.object(worker.os, "getuid", return_value=os.getuid() + 1):
                    worker.delete_new(folder)
            with mock.patch.object(worker.os, "getuid", return_value=os.getuid() + 1), mock.patch.object(worker.os, "scandir", side_effect=FileNotFoundError):
                worker.delete_new(folder)
        os.chmod(folder, 0o755)
        os.mkdir(f"{folder}/e")
        seen, delete_new = [], worker.delete_new

        def out_of_reach(path):
            seen.append(os.path.basename(path))
            raise PermissionError

        with mock.patch.object(worker, "delete_new", out_of_reach), mock.patch.object(worker.os, "getuid", return_value=os.getuid() + 1):
            delete_new(folder)
        self.assertEqual(sorted(seen), ["d", "e"])  # One out of reach doesn't keep the others.

    def test_the_runner_can_report_a_job_that_doesnt_start(self):
        shutil.rmtree(f"{self.root}/home")
        inbound, outbound = os.pipe(), os.pipe()
        job = subprocess.Popen(
            ["/usr/bin/python3", "-B", f"{self.root}/run.py", "spawnclient", str(inbound[0]), str(outbound[1])],
            pass_fds=(inbound[0], outbound[1]), stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
        )
        os.close(inbound[0])
        os.close(outbound[1])
        with os.fdopen(inbound[1], "wb") as message:  # More than a pipe holds, and the runner keeps its end open.
            message.write(b"job message " * 20_000)
            message.flush()
            out = job.communicate(timeout=30)[0]
        os.close(outbound[0])
        self.assertEqual(job.returncode, 1)
        self.assertNotIn("job message", out)

    def test_a_cancelled_job_ends_and_is_cleared_away(self):
        with open(f"{self.root}/runner/bin/Runner.Worker", "w") as f:
            f.write("#!/bin/bash\ntrap '' TERM INT\necho started\nsleep 60 & wait\n")
        os.chmod(f"{self.root}/runner/bin/Runner.Worker", 0o755)
        for sig in (signal.SIGINT, signal.SIGTERM):
            job = subprocess.Popen(["/usr/bin/python3", "-B", f"{self.root}/run.py"], stdout=subprocess.PIPE, text=True)
            self.assertEqual(job.stdout.readline(), "started\n")
            time.sleep(0.5)
            job.send_signal(sig)
            self.assertEqual(job.wait(timeout=30), 137)
            self.assertEqual(job.stdout.read(), "")  # It ends only once no process of the job holds it.
            job.stdout.close()
            self.assertEqual(self.left(), self.kept)

    def test_the_keychain_is_out_of_reach_and_doesnt_ask(self):
        look = "security find-generic-password -s own-mac-no-such-item 2>&1; true"
        outside = subprocess.run(["/bin/bash", "-c", look], capture_output=True, text=True).stdout
        self.assertNotIn("parameters", outside)
        self.assertIn("parameters passed to a function were not valid", self.job(look)[1])

    def test_the_macs_own_keychains_cant_be_read(self):
        for folder in ("/Library/Keychains", "/System/Volumes/Data/Library/Keychains"):
            keychain = f"{folder}/System.keychain"
            self.assertTrue(os.access(keychain, os.R_OK), keychain)
            self.assertEqual(self.job(f'head -c 4 "{keychain}" >/dev/null 2>&1 && echo read || echo refused')[1], "refused\n", keychain)

    def test_only_the_runners_worker_reaches_what_its_connection_to_github_needs(self):
        connect = f"{self.root}/connect"
        source = os.path.join(os.path.dirname(__file__), "own-mac-connect.c")
        subprocess.run(["/usr/bin/cc", "-o", connect, source, "-framework", "Security"], check=True)
        run = lambda *args: subprocess.run(args, capture_output=True, text=True, timeout=60).stdout
        self.assertEqual(self.job(f"{connect}; cp {connect} \"$HOME/Runner.Worker\"; \"$HOME/Runner.Worker\"")[1], "refused\nrefused\n")
        shutil.copy(connect, f"{self.root}/runner/bin/Runner.Worker")
        worker = ["/usr/bin/python3", "-B", f"{self.root}/run.py"]
        self.assertEqual(run(*worker), "reached\n")
        if run(connect, "github.com") != "connected\n":
            self.skipTest("GitHub can't be reached from here")
        self.assertEqual(run(*worker, "github.com"), "connected\n")

    def test_ps_works_in_a_job(self):
        self.assertIn("launchd", self.job("ps -p 1 -o comm=")[1])

    def test_it_refuses_to_run_from_anywhere_but_its_own_folder(self):
        r = subprocess.run([SCRIPT], capture_output=True, text=True)
        self.assertEqual((r.returncode, "runs only from ~/own-mac" in r.stderr), (1, True))

    def test_a_changed_tool_is_as_set_up_for_the_next_job(self):
        self.job('echo changed > "$HOME/.cargo/bin/tool"; touch "$HOME/.zshenv"')
        self.assertEqual(self.job('cat "$HOME/.cargo/bin/tool"; ls -A "$HOME"')[1], "as set up.cargo\n")

    def test_files_made_hard_to_delete_go_too(self):
        self.job('mkdir "$HOME/d"; touch "$HOME/d/f"; chmod +a "everyone deny delete" "$HOME/d/f"; chflags uchg "$HOME/d/f" "$HOME/d"; chmod 000 "$HOME/.cargo"')
        self.assertNotIn("job", self.left())

    def test_files_locked_inside_locked_folders_go_too(self):
        code, out = self.job('mkdir -p "$HOME/a/b/c"; touch "$HOME/a/b/f"; chflags uchg "$HOME/a/b/f"; chmod +a "everyone deny delete" "$HOME/a/b/c"; chmod 000 "$HOME/a/b" "$HOME/a"')
        self.assertEqual((code, out), (0, ""))
        self.assertEqual(self.left(), self.kept)

    def test_a_process_cut_loose_from_the_job_ends_with_it(self):
        code, out = self.job("perl -MPOSIX -e 'exit if fork; setsid(); exit if fork; $SIG{TERM}=$SIG{HUP}=\"IGNORE\"; open STDOUT, \">/dev/null\"; open STDERR, \">/dev/null\"; open F, \">$ENV{HOME}/pid\"; print F $$; close F; sleep 60'; while ! [ -s \"$HOME/pid\" ]; do sleep 0.1; done; cat \"$HOME/pid\"")
        self.assertEqual(code, 0, out)
        with self.assertRaises(ProcessLookupError):
            os.kill(int(out), 0)

    def test_a_locked_folder_in_the_shared_ones_goes_too(self):
        tmp = self.shared[1]
        self.assertEqual(self.job(f'mkdir -p {tmp}/x/y; chflags uchg {tmp}/x/y; chmod 000 {tmp}/x'), (0, ""))
        self.assertEqual(os.listdir(tmp), [])

    def test_what_a_job_that_was_cut_short_left_is_cleared_before_the_next(self):
        for folder in ("job/home", "moved"):
            os.makedirs(f"{self.root}/{folder}")
            open(f"{self.root}/{folder}/left", "w").close()
        self.assertEqual(self.job('ls -A "$HOME"'), (0, ".cargo\n"))
        self.assertEqual(self.left(), self.kept)

    def test_what_it_left_in_the_shared_folders_is_cleared_too(self):
        with open(f"{self.root}/shared-before.json", "w") as f:
            f.write("[]")
        open(f"{self.shared[0]}/left", "w").close()
        self.job("true")
        self.assertEqual(os.listdir(self.shared[0]), [])

    def test_a_job_cant_signal_a_process_outside_it(self):
        outside = subprocess.Popen(["/bin/sleep", "60"])
        self.addCleanup(outside.wait)
        self.addCleanup(outside.kill)
        self.assertEqual(self.job(f"kill -9 {outside.pid} 2>/dev/null || echo refused")[1], "refused\n")
        self.assertIsNone(outside.poll())

    def test_a_job_cant_have_launchd_run_something_later(self):
        code, out = self.job(f"launchctl submit -l own-mac-test-{os.getpid()} -- /bin/sleep 60 2>/dev/null || echo refused")
        self.assertEqual(out, "refused\n")

    def test_a_job_doesnt_start_when_its_environment_cant_be_made(self):
        shutil.rmtree(f"{self.root}/home")
        code, out = self.job("echo started")
        self.assertNotEqual(code, 0)
        self.assertNotIn("started", out)


if __name__ == "__main__":
    unittest.main()
