import importlib.util
import contextlib
import io
import os
from pathlib import Path
import shutil
import socket
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("ui_check", Path(__file__).resolve().parents[1] / "check-ui.py")
ui = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ui)


class CheckUiTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.repo = Path(self.tmp.name)
        self.server_script = self.repo / "server.py"
        # HTTPServer looks up the bound host's name, which took 35 s on GitHub's macOS runner
        # and outlasted every startup deadline here; the stand-in serves without one.
        self.server_script.write_text('''import http.server, os, socketserver, sys
from pathlib import Path
port = int(sys.argv[1])
class Server(http.server.HTTPServer):
    def server_bind(self):
        socketserver.TCPServer.server_bind(self)
        self.server_name, self.server_port = self.server_address[:2]
server = Server(("127.0.0.1", port), http.server.SimpleHTTPRequestHandler)
Path("server.pid").write_text(str(os.getpid()))
print(f"Local: http://127.0.0.1:{port}/", flush=True)
server.serve_forever()
''')
        self.command = lambda port: [sys.executable, "-u", str(self.server_script), str(port)]
        self.port = self.free_port()
        # Slots of its own: waiting for one of the Mac's while this test run holds another could deadlock.
        slots = patch.dict(os.environ, {"YOKE_SLOT_DIR": str(self.repo / "slots"), "YOKE_SLOTS": "1", "YOKE_SLOT_RETRY": "1"})
        slots.start()
        self.addCleanup(slots.stop)
        os.environ.pop("YOKE_SLOT_HELD", None)
        for name in subprocess.check_output(["git", "rev-parse", "--local-env-vars"], text=True).split():
            os.environ.pop(name, None)

    @staticmethod
    def free_port():
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            return probe.getsockname()[1]

    def tearDown(self):
        # A failed assertion or a mutation must not leave the stand-in servers alive.
        for name in ("server.pid", "checker.pid"):
            receipt = self.repo / name
            if not receipt.exists():
                continue
            pid = int(receipt.read_text())
            try:
                found, _status = os.waitpid(pid, os.WNOHANG)
            except ChildProcessError:
                continue
            if found == 0:
                try:
                    os.killpg(pid, signal.SIGTERM)
                except ProcessLookupError:
                    pass
                os.waitpid(pid, 0)
        self.tmp.cleanup()

    def run_check(self, code, **options):
        return ui.check(self.repo, [sys.executable, "-c", code], port=self.port,
                        server_command=self.command, startup_timeout=5, **options)

    def wait_for_receipt(self, child, name):
        deadline = time.monotonic() + 5
        receipt = self.repo / name
        def recorded():
            try:
                return receipt.read_text().strip() == str(child.pid)
            except FileNotFoundError:
                return False
        while not recorded() and child.poll() is None and time.monotonic() < deadline:
            time.sleep(0.01)
        self.assertTrue(recorded(), f"Fixture did not start: {name}")

    def assert_server_gone(self):
        pid = int((self.repo / "server.pid").read_text())
        with self.assertRaises(ProcessLookupError):
            os.kill(pid, 0)
        with socket.socket() as probe:
            self.assertNotEqual(probe.connect_ex(("127.0.0.1", self.port)), 0)

    def test_success_passes_mock_url_and_stops_owned_server(self):
        result = self.run_check('import os, urllib.request; u=os.environ["YOKE_MOCK_URL"]; assert u.endswith("/dev/mock.html"); urllib.request.urlopen(u.replace("/dev/mock.html", "/"), timeout=1).read()')
        self.assertEqual(result, 0)
        self.assert_server_gone()

    def test_missing_vite_names_dependency_install_without_starting_children(self):
        error = io.StringIO()
        with contextlib.redirect_stderr(error), patch.object(ui.subprocess, "Popen") as spawn:
            result = ui.check(self.repo, [sys.executable, "-c", "raise AssertionError('must not run')"])
        self.assertEqual(result, 1)
        self.assertIn("node_modules", error.getvalue())
        self.assertIn("npm ci", error.getvalue())
        spawn.assert_not_called()

    def refusal(self, repo):
        error = io.StringIO()
        with contextlib.redirect_stderr(error), patch.object(ui.subprocess, "Popen") as spawn:
            result = ui.check(repo, [sys.executable, "-c", "raise AssertionError('must not run')"])
        spawn.assert_not_called()
        self.assertEqual(result, 1)
        return error.getvalue()

    def test_an_emptied_copy_with_vite_but_no_install_record_is_refused(self):
        vite = self.repo / "node_modules/vite/bin/vite.js"
        vite.parent.mkdir(parents=True)
        vite.touch()
        self.assertIn("has Vite but no .package-lock.json, the record npm writes by default, so check-ui treats it as incomplete", self.refusal(self.repo))

    def test_names_the_link_script_above_the_checkout_instead_of_npm_ci(self):
        script = self.repo / ".build-cache/bin/node-modules"
        script.parent.mkdir(parents=True)
        script.touch()
        checkout = self.repo / "wt.noindex/some-task"
        checkout.mkdir(parents=True)
        message = self.refusal(checkout)
        self.assertIn(f"run {script} {checkout} to link it", message)
        self.assertNotIn("run npm ci", message)

    def link_script_above(self):
        script = self.repo / ".build-cache/bin/node-modules"
        script.parent.mkdir(parents=True)
        script.touch()
        return script

    def test_a_linked_empty_copy_names_the_link_script(self):
        script = self.link_script_above()
        checkout = self.repo / "wt.noindex/linked"
        checkout.mkdir(parents=True)
        (checkout / "node_modules").symlink_to(self.repo / "emptied", target_is_directory=True)
        (self.repo / "emptied").mkdir()
        message = self.refusal(checkout)
        self.assertIn(f"run {script} {checkout} to link it", message)
        self.assertNotIn("run npm ci", message)

    def test_a_checkout_with_its_own_node_modules_folder_says_npm_ci_even_beside_the_script(self):
        self.link_script_above()
        checkout = self.repo / "wt.noindex/own"
        (checkout / "node_modules").mkdir(parents=True)
        message = self.refusal(checkout)
        self.assertIn(f"run npm ci in {checkout} first.", message)
        self.assertNotIn("node-modules", message.split("so Vite can't start;")[1])

    def test_a_linked_empty_copy_without_the_script_never_says_npm_ci(self):
        shared = self.repo / "shared"
        shared.mkdir()
        checkout = self.repo / "checkout"
        checkout.mkdir()
        (checkout / "node_modules").symlink_to(shared)
        message = self.refusal(checkout)
        self.assertIn("links to a copy other checkouts share", message)
        self.assertNotIn("run npm ci", message)

    def test_a_checker_that_exits_as_it_is_stopped_still_gets_the_server_stopped(self):
        # macOS refuses killpg with PermissionError for a child that has exited but hasn't been reaped.
        spawn, killpg = subprocess.Popen, os.killpg
        for refused in (signal.SIGTERM, signal.SIGKILL):
            checkers = []
            def started(*args, **kwargs):
                child = spawn(*args, **kwargs)
                if "-c" in child.args:
                    checkers.append(child.pid)
                return child
            def refuse(pid, sig):
                if pid not in checkers:
                    return killpg(pid, sig)
                if sig == refused:
                    killpg(pid, signal.SIGKILL)
                    raise PermissionError(1, "Operation not permitted")
            with self.subTest(refused.name), patch.object(ui.subprocess, "Popen", side_effect=started), \
                    patch.object(ui.os, "killpg", side_effect=refuse):
                self.assertEqual(self.run_check("import time; time.sleep(60)", timeout=0.2), 124)
            self.assertEqual(len(checkers), 1)
            self.assert_server_gone()
            self.port = self.free_port()

    def test_failed_check_preserves_exit_status_and_stops_owned_server(self):
        self.assertEqual(self.run_check("raise SystemExit(7)"), 7)
        self.assert_server_gone()

    def test_failed_check_shows_the_dev_servers_output(self):
        error = io.StringIO()
        with contextlib.redirect_stderr(error):
            self.assertEqual(self.run_check("raise SystemExit(7)"), 7)
        self.assertIn("Dev server output:", error.getvalue())
        self.assertIn(f"Local: http://127.0.0.1:{self.port}/", error.getvalue())
        error = io.StringIO()
        with contextlib.redirect_stderr(error):
            self.assertEqual(self.run_check("pass"), 0)
        self.assertNotIn("Dev server output", error.getvalue())

    def test_log_dir_keeps_the_checks_whole_output_and_still_shows_it(self):
        logs = self.repo / "logs"
        logs.mkdir()
        out, error = io.StringIO(), io.StringIO()
        code = 'import sys; print("first, on stdout"); print("then on stderr", file=sys.stderr); print("last"); raise SystemExit(7)'
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(error):
            self.assertEqual(self.run_check(code, log_dir=logs, name="after"), 7)
        # In the order the check wrote it, both streams in one file, and shown as it came.
        self.assertEqual((logs / "after.log").read_text(), "first, on stdout\nthen on stderr\nlast\n")
        self.assertIn("Dev mock ready: http://127.0.0.1:", out.getvalue())
        self.assertIn("\nfirst, on stdout\nthen on stderr\nlast\n", out.getvalue())
        # Kept, stderr shows on stdout with the rest, so the two keep their order there too.
        self.assertNotIn("then on stderr", error.getvalue())
        self.assertIn(f"Local: http://127.0.0.1:{self.port}/", (logs / "after-vite.log").read_text())
        self.assertIn(f"Full output of this run: {logs / 'after.log'} (dev server: {logs / 'after-vite.log'})\n", out.getvalue())
        self.assert_server_gone()

    def test_log_dir_keeps_what_a_node_check_wrote_just_before_process_exit(self):
        # Node writes to a pipe on macOS asynchronously, so process.exit() right after a big write
        # can drop its end; written to a file, all of it stays.
        logs = self.repo / "logs"
        logs.mkdir()
        code = 'process.stdout.write("x".repeat(300000) + "end\\n"); process.exit(3)'
        with contextlib.redirect_stdout(io.StringIO()):
            result = ui.check(self.repo, ["node", "-e", code], port=self.port, server_command=self.command,
                              startup_timeout=5, log_dir=logs, name="check")
        self.assertEqual(result, 3)
        self.assertEqual((logs / "check.log").read_text(), "x" * 300000 + "end\n")
        self.assert_server_gone()

    def test_loads_the_screenshot_retry_into_a_node_check_and_keeps_the_callers_node_options(self):
        repo = self.repo / "a checkout"
        (repo / "dev").mkdir(parents=True)
        (repo / "dev/webBuild.mjs").write_text("globalThis.loaded = true;")
        code = "process.exit(globalThis.loaded && process.title === 'mine' ? 0 : 5)"
        with patch.dict(os.environ, {"NODE_OPTIONS": "--title=mine"}):
            self.assertEqual(ui.check(repo, ["node", "-e", code], 10, 5, self.port, self.command), 0)

    # What Vite 6 prints, with NO_COLOR, when a source file changes under an open page.
    RELOADED = "10:22:31 AM [vite] (client) page reload src/main.ts"
    UPDATED = "10:22:32 AM [vite] (client) hmr update /src/styles.css?direct, /src/board.css (x2)"

    def run_while_vite_prints(self, lines, code, **options):
        """run_check() with a server that prints `lines` once the check asks for a page."""
        script = self.server_script.read_text()
        self.server_script.write_text(script.replace("server.serve_forever()", f"server.handle_request(); print({lines!r}, flush=True); server.serve_forever()"))
        error, out = io.StringIO(), io.StringIO()
        ask = 'import os, sys, time, urllib.request\nfor _ in range(2): urllib.request.urlopen(os.environ["YOKE_MOCK_URL"].replace("/dev/mock.html", "/"), timeout=5).read()\n'
        with contextlib.redirect_stderr(error), contextlib.redirect_stdout(out):
            result = self.run_check(ask + code, **options)
        self.server_script.write_text(script)
        self.assert_server_gone()
        return result, error.getvalue()

    def test_a_check_that_fails_or_times_out_while_sources_change_is_an_invalid_run(self):
        for code, options in (("sys.exit(23)", {}), ("time.sleep(30)", {"timeout": 2})):
            with self.subTest(code):
                result, error = self.run_while_vite_prints(f"{self.RELOADED}\n{self.UPDATED}", code, **options)
                self.assertEqual(result, ui.INVALID)
                self.assertRegex(error, r"INVALID RUN: .*\(src/main\.ts, src/styles\.css, src/board\.css\)")
                self.port = self.free_port()

    def test_a_config_file_change_is_an_invalid_run_too(self):
        for line, file in (("vite.config.ts changed, restarting server...", "vite.config.ts"),
                           (f"changed tsconfig file detected: {self.repo}/tsconfig.json - Clearing cache and forcing full-reload to ensure "
                            "TypeScript is compiled with updated config values.", "tsconfig.json")):
            with self.subTest(file):
                result, error = self.run_while_vite_prints(f"10:22:31 AM [vite] {line}", "sys.exit(1)")
                self.assertEqual(result, ui.INVALID)
                self.assertIn(f"({file})", error)
                self.port = self.free_port()

    def test_a_check_that_passes_while_sources_change_still_passes_and_says_so(self):
        # A release capture writes the pictures the app imports as its last step, so it isn't a failure.
        result, error = self.run_while_vite_prints(self.RELOADED, "")
        self.assertEqual(result, 0)
        self.assertIn("run it again", error)
        self.assertIn("src/main.ts", error)
        self.assertNotIn("INVALID", error)

    def test_other_dev_server_output_leaves_a_failure_as_it_was(self):
        for line in ("[vite] new dependencies optimized: marked\n[vite] optimized dependencies changed. reloading",
                     "a page reload src/main.ts is going to ask for it"):
            with self.subTest(line):
                result, error = self.run_while_vite_prints(line, "sys.exit(23)")
                self.assertEqual(result, 23)
                self.assertNotIn("changed while", error)
                self.port = self.free_port()

    def test_checker_signal_exit_uses_shell_convention(self):
        self.assertEqual(self.run_check("import os,signal; os.kill(os.getpid(), signal.SIGTERM)"), 128 + signal.SIGTERM)
        self.assert_server_gone()

    def test_timeout_stops_checker_and_server(self):
        code = 'import os,time; from pathlib import Path; time.sleep(0.35); Path("checker.pid").write_text(str(os.getpid())); time.sleep(30)'
        # Exercise a running checker’s deadline after its scheduler-dependent startup.
        spawn = subprocess.Popen
        def started_checker(*args, **kwargs):
            child = spawn(*args, **kwargs)
            if args[0] == [sys.executable, "-c", code]:
                try:
                    self.wait_for_receipt(child, "checker.pid")
                except BaseException:
                    ui.stop(child)
                    raise
            return child
        with patch.object(ui.subprocess, "Popen", side_effect=started_checker):
            result = self.run_check(code, timeout=0.2)
        self.assertEqual(result, 124)
        self.assert_server_gone()
        with self.assertRaises(ProcessLookupError):
            os.kill(int((self.repo / "checker.pid").read_text()), 0)

    def test_a_timeout_python_reports_before_the_deadline_is_waited_out(self):
        # Python 3.15.0 to 3.15.3 can raise TimeoutExpired as a child exits, once half the limit has passed.
        spawn = subprocess.Popen
        early = []
        def raises_early_once(*args, **kwargs):
            child = spawn(*args, **kwargs)
            wait = child.wait
            def first_early(timeout=None):
                if child not in early:
                    early.append(child)
                    raise subprocess.TimeoutExpired(child.args, timeout)
                return wait(timeout=timeout)
            child.wait = first_early
            return child
        # Both rounds use one port, so their servers have the same arguments and only the child tells them apart.
        for status in (0, 23):
            with self.subTest(status), patch.object(ui.subprocess, "Popen", side_effect=raises_early_once), \
                    patch.object(ui.os, "killpg", wraps=os.killpg) as killed:
                self.assertEqual(self.run_check(f"import sys; sys.exit({status})", timeout=20), status)
                self.assertNotIn(signal.SIGKILL, [call.args[1] for call in killed.call_args_list])
            self.assert_server_gone()
        self.assertEqual(len(early), 4)

    def test_port_collision_never_runs_check_or_kills_preexisting_listener(self):
        with socket.socket() as foreign:
            foreign.bind(("127.0.0.1", self.port))
            foreign.listen()
            result = self.run_check('from pathlib import Path; Path("unexpected-check").touch()')
            self.assertEqual(result, 1)
            self.assertFalse((self.repo / "unexpected-check").exists())
            self.assertGreaterEqual(foreign.fileno(), 0)
            with socket.socket() as probe:
                self.assertEqual(probe.connect_ex(("127.0.0.1", self.port)), 0)

    def test_a_live_child_without_its_own_readiness_line_times_out_and_is_stopped(self):
        self.server_script.write_text('import os,time; from pathlib import Path; time.sleep(0.35); Path("server.pid").write_text(str(os.getpid())); print("starting", flush=True); time.sleep(30)')
        wait_ready = ui.wait_ready
        def after_fixture_started(child, log, port, timeout):
            self.wait_for_receipt(child, "server.pid")
            return wait_ready(child, log, port, timeout)
        with patch.object(ui, "wait_ready", side_effect=after_fixture_started):
            result = ui.check(self.repo, [sys.executable, "-c", 'raise AssertionError("must not run")'],
                              server_command=self.command, port=self.port, startup_timeout=0.2)
        self.assertEqual(result, 1)
        self.assert_server_gone()

    def test_startup_timeout_before_a_receipt_still_reaps_its_owned_child(self):
        self.server_script.write_text('import time; time.sleep(30)')
        with patch.object(ui, "stop", wraps=ui.stop) as stopped:
            result = ui.check(self.repo, [sys.executable, "-c", 'raise AssertionError("must not run")'],
                              server_command=self.command, port=self.port, startup_timeout=0.2)
        self.assertEqual(result, 1)
        self.assertFalse((self.repo / "server.pid").exists())
        child = stopped.call_args_list[-1].args[0]
        self.assertIsNotNone(child)
        try:
            self.assertIsNotNone(child.poll())
            with self.assertRaises(ProcessLookupError):
                os.kill(child.pid, 0)
        finally:
            ui.stop(child)

    def test_chatty_server_does_not_block_after_announcing_readiness(self):
        text = self.server_script.read_text().replace('server.serve_forever()', 'print("x" * 1048576, flush=True)\nserver.serve_forever()')
        self.server_script.write_text(text)
        self.assertEqual(self.run_check('import os,urllib.request; urllib.request.urlopen(os.environ["YOKE_MOCK_URL"].replace("/dev/mock.html","/"),timeout=2).read()'), 0)
        self.assert_server_gone()

    def start_wrapper(self, code, *flags):
        """Run check-ui.py itself, with a `node` that starts the stand-in server in place of Vite."""
        vite = self.repo / "node_modules/vite/bin/vite.js"
        vite.parent.mkdir(parents=True)
        vite.touch()
        (self.repo / "node_modules/.package-lock.json").touch()
        binary = self.repo / "bin"
        binary.mkdir()
        node = binary / "node"
        node.write_text(f"#!/usr/bin/env python3\nimport os,sys\nos.execv(sys.executable, [sys.executable, '-u', {str(self.server_script)!r}, sys.argv[sys.argv.index('--port')+1]])\n")
        node.chmod(0o755)
        # Its own temporary root, so other runs' folders can't hide a leftover.
        (self.repo / "temp").mkdir()
        return subprocess.Popen([sys.executable, "-B", str(Path(ui.__file__)), "--repo", str(self.repo), "--timeout", "5", *flags, "--",
                                 sys.executable, "-c", code],
                                env={**os.environ, "TMPDIR": str(self.repo / "temp"),
                                     "PATH": str(binary) + os.pathsep + os.environ["PATH"]},
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE)

    def test_waits_for_a_heavy_work_slot_holds_it_for_the_run_and_gives_it_back(self):
        hold = ["bash", str(Path(ui.__file__).with_name("slot.sh")), "--hold"]
        with subprocess.Popen(hold, stdin=subprocess.PIPE, stdout=subprocess.PIPE) as other:
            self.assertEqual(other.stdout.readline(), b"held\n")
            # The check itself asks for a slot too, as one that runs `slot.sh -- node ...` does.
            wrapper = self.start_wrapper('import os, subprocess; from pathlib import Path; '
                                         'Path("owner").write_text(Path(os.environ["YOKE_SLOT_DIR"], "0/owner").read_text()); '
                                         'Path("group").write_text(str(os.getpgid(int(os.environ["YOKE_SLOT_HELD"])))); '
                                         f'subprocess.run(["bash", {hold[1]!r}, "--", "touch", "nested"], check=True)')
            try:
                self.assertIn(b"waiting", wrapper.stderr.readline())
                self.assertFalse((self.repo / "server.pid").exists())
                other.stdin.close()
                _out, error = wrapper.communicate(timeout=20)
                self.assertEqual(wrapper.returncode, 0, error)
                self.assertIn(f"check-ui {self.repo.resolve()}", (self.repo / "owner").read_text())
                self.assertTrue((self.repo / "nested").exists())
                # Ctrl-C reaches a terminal's whole process group, and the cleanup it starts needs the slot.
                self.assertNotEqual(int((self.repo / "group").read_text()), os.getpgid(0))
                self.assertEqual(list((self.repo / "slots").iterdir()), [])
                # A passed check's logs go with it, and the output says so.
                self.assertEqual(list((self.repo / "temp").iterdir()), [])
                self.assertIn(b"Removed this run's logs, as the check passed; --log-dir DIR keeps them.\n", _out)
            finally:
                if wrapper.poll() is None:
                    wrapper.kill()
                wrapper.communicate(timeout=3)

    def test_termination_while_waiting_for_a_slot_ends_the_wait(self):
        hold = ["bash", str(Path(ui.__file__).with_name("slot.sh")), "--hold"]
        with subprocess.Popen(hold, stdin=subprocess.PIPE, stdout=subprocess.PIPE) as other:
            self.assertEqual(other.stdout.readline(), b"held\n")
            wrapper = self.start_wrapper("raise AssertionError('must not run')")
            try:
                self.assertIn(b"waiting", wrapper.stderr.readline())
                wrapper.send_signal(signal.SIGTERM)
                wrapper.communicate(timeout=10)
                self.assertEqual(wrapper.returncode, 128 + signal.SIGTERM)
                self.assertEqual(list((self.repo / "temp").iterdir()), [])
            finally:
                if wrapper.poll() is None:
                    wrapper.kill()
                wrapper.communicate(timeout=3)

    def test_termination_of_the_wrapper_stops_its_owned_server(self):
        wrapper = self.start_wrapper('from pathlib import Path; import time; Path("ready").touch(); time.sleep(10)')
        try:
            deadline = time.monotonic() + 5
            while not (self.repo / "ready").exists() and time.monotonic() < deadline:
                time.sleep(0.01)
            self.assertTrue((self.repo / "ready").exists())
            wrapper.send_signal(signal.SIGHUP)
            wrapper.communicate(timeout=3)
            self.assertEqual(wrapper.returncode, 128 + signal.SIGHUP)
            self.assertEqual(list((self.repo / "temp").iterdir()), [])
            with self.assertRaises(ProcessLookupError):
                os.kill(int((self.repo / "server.pid").read_text()), 0)
        finally:
            if wrapper.poll() is None:
                wrapper.kill()
            wrapper.communicate(timeout=3)

    def test_a_failed_check_keeps_its_logs_where_the_output_says(self):
        wrapper = self.start_wrapper('print("what went wrong"); raise SystemExit(7)')
        out, error = wrapper.communicate(timeout=20)
        self.assertEqual(wrapper.returncode, 7, error)
        [logs] = (self.repo / "temp").iterdir()
        self.assertEqual((logs / "check.log").read_text(), "what went wrong\n")
        self.assertIn(f"Full output of this run: {logs / 'check.log'} ", out.decode())
        self.assertNotIn("Removed", out.decode())

    def test_base_keeps_the_logs_when_only_the_base_failed(self):
        self.base_repo()
        for before, kept in ((3, ["after-vite.log", "after.log", "before-vite.log", "before.log"]), (0, [])):
            with self.subTest(before=before):
                shutil.rmtree(self.repo / "node_modules", ignore_errors=True)
                shutil.rmtree(self.repo / "bin", ignore_errors=True)
                shutil.rmtree(self.repo / "temp", ignore_errors=True)
                wrapper = self.start_wrapper(f'import os; raise SystemExit({before} if os.environ["SHOT_TAG"] == "before" else 0)', "--base", "HEAD")
                out, error = wrapper.communicate(timeout=30)
                self.assertEqual(wrapper.returncode, 0, error)
                self.assertEqual(sorted(p.name for p in (self.repo / "temp").glob("check-ui-logs-*/*")), kept, out)

    def test_a_stopped_run_whose_reader_is_gone_still_removes_its_logs(self):
        wrapper = self.start_wrapper('from pathlib import Path; import time; Path("ready").touch(); time.sleep(10)')
        try:
            deadline = time.monotonic() + 5
            while not (self.repo / "ready").exists() and time.monotonic() < deadline:
                time.sleep(0.01)
            self.assertTrue((self.repo / "ready").exists())
            wrapper.stdout.close()
            wrapper.stderr.close()
            wrapper.send_signal(signal.SIGHUP)
            wrapper.wait(timeout=10)
            self.assertEqual(list((self.repo / "temp").iterdir()), [])
        finally:
            if wrapper.poll() is None:
                wrapper.kill()
                wrapper.wait(timeout=3)

    def test_a_run_that_wrote_no_logs_leaves_no_empty_folder(self):
        with patch.object(ui.tempfile, "tempdir", str(self.repo)), patch.object(ui, "node_too_old", return_value=None), \
                patch.object(sys, "argv", ["check-ui.py", "--repo", str(self.repo), "--", "true"]), contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(ui.main(), 1, "no node_modules here")
        self.assertEqual(list(self.repo.glob("check-ui-logs-*")), [])

    def test_second_stop_signal_cannot_interrupt_cleanup_and_nohup_is_preserved(self):
        original = {item: signal.getsignal(item) for item in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP)}
        def interrupted_check(*_args, **_kwargs):
            with self.assertRaises(SystemExit) as caught:
                os.kill(os.getpid(), signal.SIGTERM)
            self.assertEqual(caught.exception.code, 128 + signal.SIGTERM)
            os.kill(os.getpid(), signal.SIGINT)
            os.kill(os.getpid(), signal.SIGHUP)
            return 143
        try:
            signal.signal(signal.SIGHUP, signal.SIG_IGN)
            # The Node this Mac puts first on PATH isn't what this test is about.
            with patch.object(sys, "argv", ["check-ui.py", "--", "true"]), patch.object(ui, "check", side_effect=interrupted_check), \
                    patch.object(ui, "node_too_old", return_value=None), patch.object(ui.tempfile, "tempdir", str(self.repo)):
                self.assertEqual(ui.main(), 143)
            self.assertEqual(signal.getsignal(signal.SIGHUP), signal.SIG_IGN)
        finally:
            for item, handler in original.items():
                signal.signal(item, handler)

    def test_a_missing_pinned_chromium_names_the_matching_install_command(self):
        missing = str(self.repo / "chromium-1228" / "chrome")
        self.assertIn("npx playwright-core install chromium", ui.browser_hint(missing, {}))
        Path(missing).parent.mkdir()
        Path(missing).touch()
        self.assertIsNone(ui.browser_hint(missing, {}))
        # A browser the caller chose, or no playwright-core to ask, is left to the check.
        self.assertIsNone(ui.browser_hint(str(self.repo / "absent"), {"CHROME": "/opt/chrome"}))
        self.assertIsNone(ui.browser_hint(str(self.repo / "absent"), {"CHROME_PATH": "/opt/chrome"}))
        self.assertIsNone(ui.browser_hint("", {}))

    def test_asks_the_repos_playwright_core_for_its_chromium(self):
        repo = Path(ui.__file__).resolve().parent.parent
        if not (repo / "node_modules/playwright-core").exists():
            self.skipTest("needs npm ci")
        path = ui.chromium_path(repo)
        self.assertTrue(Path(path).is_absolute(), path)
        self.assertIn("chromium", path.lower())
        self.assertEqual(ui.chromium_path(self.repo), "")

    def test_base_runs_the_check_again_against_the_refs_files_and_cleans_up(self):
        git = lambda *a: subprocess.run(["git", "-C", str(self.repo), *a], check=True, capture_output=True)
        # Its own temporary root, so other runs' folders can't hide a leftover.
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        hooks = Path(scratch.name) / "hooks"
        hooks.mkdir()
        git("-c", f"core.hooksPath={hooks}", "init", "-q")
        git("config", "--local", "core.hooksPath", str(hooks))
        (self.repo / "page.txt").write_text("old")
        git("add", "server.py", "page.txt")
        git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base")
        (self.repo / "page.txt").write_text("new")
        code = ('import os,urllib.request; from pathlib import Path; tag=os.environ["SHOT_TAG"]; '
                'Path(tag).write_bytes(urllib.request.urlopen(os.environ["YOKE_MOCK_URL"].replace("/dev/mock.html","/page.txt"),timeout=2).read()); '
                'raise SystemExit(3 if tag == "before" else 0)')
        out = io.StringIO()
        with patch.object(ui.tempfile, "tempdir", scratch.name), contextlib.redirect_stdout(out):
            result = ui.compare(self.repo, [sys.executable, "-c", code], "HEAD", port=self.port,
                                server_command=self.command, startup_timeout=5)
        # The after run's status is the result: a before run may fail where the change is missing.
        self.assertEqual(result, 0)
        self.assertIn("Check exited 0 on this checkout and 3 on HEAD\n", out.getvalue())
        self.assertNotIn("skips its asserts", out.getvalue())
        self.assertEqual((self.repo / "after").read_text(), "new")
        self.assertEqual((self.repo / "before").read_text(), "old")
        self.assertEqual(list(Path(scratch.name).glob("check-ui-base-*")), [])
        self.assert_server_gone()

    def test_base_says_when_this_checkout_changes_the_mock_the_before_run_wont_have(self):
        git = lambda *a: subprocess.run(["git", "-C", str(self.repo), *a], check=True, capture_output=True)
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        hooks = Path(scratch.name) / "hooks"
        hooks.mkdir()
        git("-c", f"core.hooksPath={hooks}", "init", "-q")
        git("config", "--local", "core.hooksPath", str(hooks))
        (self.repo / "dev").mkdir()
        (self.repo / "dev/mock.ts").write_text("old")
        (self.repo / "dev/other.check.mjs").write_text("old")
        git("add", "server.py", "dev")
        git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base")
        code = "raise SystemExit(0)"

        def run():
            out = io.StringIO()
            with patch.object(ui.tempfile, "tempdir", scratch.name), contextlib.redirect_stdout(out):
                result = ui.compare(self.repo, [sys.executable, "-c", code], "HEAD", port=self.port,
                                    server_command=self.command, startup_timeout=5)
            self.assertEqual(result, 0)
            return out.getvalue()

        (self.repo / "dev/other.check.mjs").write_text("new")
        self.assertNotIn("before run uses", run(), "a change outside the mock says nothing")
        (self.repo / "dev/mock.ts").write_text("new")
        (self.repo / "dev/mockFlags.ts").write_text("untracked")
        said = run()
        note = ("This checkout's mock differs from HEAD's (dev/mock.ts, dev/mockFlags.ts), and the before run uses "
                "HEAD's: a case that needs this checkout's mock can't go red there. Mutation-check it instead (undo the fix, keep the mock), "
                "and make the check fail when its premise didn't hold.\n")
        self.assertIn(note, said)
        self.assertLess(said.index(note), said.index("Dev mock ready"), "said before either run starts")
        self.assert_server_gone()

    def test_base_keeps_each_sides_output_in_its_own_file(self):
        git = lambda *a: subprocess.run(["git", "-C", str(self.repo), *a], check=True, capture_output=True)
        hooks = self.repo.parent / f"{self.repo.name}-hooks"
        hooks.mkdir()
        self.addCleanup(lambda: hooks.rmdir())
        git("-c", f"core.hooksPath={hooks}", "init", "-q")
        git("config", "--local", "core.hooksPath", str(hooks))
        git("add", "server.py")
        git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base")
        logs = self.repo / "logs"
        logs.mkdir()
        code = 'import os; print("ran as", os.environ["SHOT_TAG"]); raise SystemExit(3 if os.environ["SHOT_TAG"] == "before" else 0)'
        with contextlib.redirect_stdout(io.StringIO()):
            result = ui.compare(self.repo, [sys.executable, "-c", code], "HEAD", port=self.port,
                                server_command=self.command, startup_timeout=5, log_dir=logs)
        self.assertEqual(result, 0)
        self.assertEqual((logs / "after.log").read_text(), "ran as after\n")
        self.assertEqual((logs / "before.log").read_text(), "ran as before\n")
        self.assertEqual(sorted(p.name for p in logs.iterdir()), ["after-vite.log", "after.log", "before-vite.log", "before.log"])
        self.assert_server_gone()

    def test_base_summary_doesnt_pass_off_a_zero_on_the_base_as_a_pass_and_ignores_a_callers_tag(self):
        git = lambda *a: subprocess.run(["git", "-C", str(self.repo), *a], check=True, capture_output=True)
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        hooks = Path(scratch.name) / "hooks"
        hooks.mkdir()
        git("-c", f"core.hooksPath={hooks}", "init", "-q")
        git("config", "--local", "core.hooksPath", str(hooks))
        git("add", "server.py")
        git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base")
        # A check that writes the tag it was given and skips its asserts on the before run.
        code = 'import os; from pathlib import Path; Path(os.environ["SHOT_TAG"]).touch()'
        out, err = io.StringIO(), io.StringIO()
        with patch.dict(os.environ, {"SHOT_TAG": "mine"}), patch.object(ui.tempfile, "tempdir", scratch.name), \
                contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            result = ui.compare(self.repo, [sys.executable, "-c", code], "HEAD", port=self.port,
                                server_command=self.command, startup_timeout=5)
        self.assertEqual(result, 0)
        self.assertEqual(sorted(p.name for p in self.repo.iterdir() if p.name in ("after", "before", "mine")),
                         ["after", "before"], "each run gets its own tag, never the caller's")
        self.assertIn("SHOT_TAG=mine from your shell is ignored: --base names the runs after and before.", err.getvalue())
        self.assertIn("Check exited 0 on this checkout and 0 on HEAD\nA check that skips its asserts when "
                      "SHOT_TAG=before also exits 0 there, so read its before shots rather than that status.\n",
                      out.getvalue())
        self.assert_server_gone()

    def test_an_unknown_base_runs_nothing(self):
        result = ui.compare(self.repo, [sys.executable, "-c", 'from pathlib import Path; Path("ran").touch()'],
                            "no-such-ref", port=self.port, server_command=self.command, startup_timeout=5)
        self.assertEqual(result, 1)
        self.assertFalse((self.repo / "ran").exists())

    def base_repo(self):
        """This folder as a repo whose HEAD has server.py, with hooks of its own so none of the Mac's run."""
        git = lambda *a: subprocess.run(["git", "-C", str(self.repo), *a], check=True, capture_output=True)
        hooks = self.repo.parent / f"{self.repo.name}-hooks"
        hooks.mkdir()
        self.addCleanup(lambda: hooks.rmdir())
        git("-c", f"core.hooksPath={hooks}", "init", "-q")
        git("config", "--local", "core.hooksPath", str(hooks))
        git("add", "server.py")
        git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base")

    def compare_said(self, code="raise SystemExit(1)"):
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            result = ui.compare(self.repo, [sys.executable, "-c", code], "HEAD", port=self.port,
                                server_command=self.command, startup_timeout=5)
        return result, out.getvalue()

    def test_base_says_vite_didnt_start_on_the_base_instead_of_comparing_exit_codes(self):
        # The stand-in starts only where serve.txt is: in this checkout, not in HEAD's exported files.
        source = self.server_script.read_text()
        self.server_script.write_text("import sys\nfrom pathlib import Path\nif not Path('serve.txt').exists(): sys.exit(1)\n" + source)
        self.base_repo()
        (self.repo / "serve.txt").write_text("")
        result, said = self.compare_said("raise SystemExit(0)")
        self.assertEqual(result, 1, "an error, though the check passed on this checkout")
        self.assertIn("Vite didn't start on HEAD, so nothing was compared", said)
        self.assertNotIn("Check exited", said)
        self.assert_server_gone()

    def test_base_says_vite_didnt_start_on_either_side(self):
        self.server_script.write_text("import sys; sys.exit(1)")
        self.base_repo()
        result, said = self.compare_said()
        self.assertEqual(result, 1)
        self.assertIn("Vite didn't start on this checkout or HEAD, so nothing was compared", said)
        self.assertNotIn("Check exited", said)

    def test_base_still_compares_exit_codes_when_vite_started_on_both_sides(self):
        self.base_repo()
        result, said = self.compare_said("raise SystemExit(1)")
        self.assertEqual(result, 1)
        self.assertIn("Check exited 1 on this checkout and 1 on HEAD", said)
        self.assertNotIn("didn't start", said)

    # As Node prints them when a check doesn't catch the error.
    NO_PAGE = ("\npage.waitForSelector: Timeout 30000ms exceeded.\nCall log:\n"
               "\x1b[2m  - waiting for locator('html[data-mock-ready]') to be visible\x1b[22m\n\n"
               "    at /x/a.check.mjs:5:77 {\n  log: [ \"  - waiting for locator('html[data-mock-ready]') to be visible\" ],\n  name: 'TimeoutError'\n}\n")
    NO_ANSWER = "\npage.goto: Timeout 30000ms exceeded.\nCall log:\n  - navigating to \"http://127.0.0.1:1/\", waiting until \"load\"\n"
    # As release-features.mjs throws it again, with the scene's name.
    NO_SCENE = ("\nError: Scene chat-voice: locator.waitFor: Timeout 30000ms exceeded.\nCall log:\n"
                "  - waiting for locator('html[data-mock-ready] :is(.window, main.first-run)') to be visible\n\n"
                "    at captureScene (file:///x/release-features.mjs:258:11) {\n  [cause]: locator.waitFor: Timeout 30000ms exceeded.\n}\n")
    ASSERT = "\nAssertionError [ERR_ASSERTION]: Escape closes the list\n\nfalse !== true\n\n    at move (file:///x/a.check.mjs:240:12)\n"
    NO_BUTTON = "\nlocator.click: Timeout 30000ms exceeded.\nCall log:\n  - waiting for getByRole('button', { name: 'Send' })\n"

    def test_a_page_that_never_loaded_is_told_from_a_failed_assert(self):
        with tempfile.TemporaryDirectory() as logs:
            for said, unready in ((self.NO_PAGE, True), ("TimeoutError: " + self.NO_PAGE.lstrip(), True), (self.NO_ANSWER, True), (self.NO_SCENE, True), (self.NO_SCENE.replace(" :is(.window, main.first-run)", " .reply-list"), False),
                                  (self.NO_PAGE.replace("ready]'", "ready] .window'"), True), (self.NO_PAGE.replace("ready]'", "ready] .reply-list'"), False),
                                  (self.ASSERT, False), (self.NO_BUTTON, False), (self.NO_PAGE + self.ASSERT, False),
                                  (self.ASSERT + self.NO_PAGE, True), ("no error at all\n", False)):
                with self.subTest(said=said):
                    (Path(logs) / "check.log").write_text(said)
                    self.assertEqual(ui.never_ready(logs, "check"), unready)
            self.assertFalse(ui.never_ready(logs, "no-such-run"))
            self.assertFalse(ui.never_ready(None, "check"), "no log kept")
            for status, unready in ((1, True), (0, False)):
                with self.subTest(status=status):
                    out = io.StringIO()
                    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
                        self.assertEqual(self.run_check(f"print({self.NO_PAGE!r}); raise SystemExit({status})", log_dir=logs), status)
                    last = out.getvalue().splitlines()[-1]
                    self.assertEqual(last.startswith("The page never became ready, so the check never reached what it tests. "), unready, last)

    def test_base_says_a_page_that_never_loaded_there_doesnt_show_the_bug(self):
        self.base_repo()
        for before, after, where in ((self.NO_PAGE, None, "HEAD"), (self.ASSERT, None, None), (self.NO_PAGE, self.NO_PAGE, "this checkout or HEAD")):
            with self.subTest(where=where), tempfile.TemporaryDirectory() as logs:
                code = (f"import os, sys\nsaid = {before!r} if os.environ['SHOT_TAG'] == 'before' else {after!r}\n"
                        "print(said or 'fine'); sys.exit(1 if said else 0)")
                out = io.StringIO()
                with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
                    ui.compare(self.repo, [sys.executable, "-c", code], "HEAD", port=self.port,
                               server_command=self.command, startup_timeout=5, log_dir=logs)
                last = out.getvalue().splitlines()[-1]
                if where:
                    self.assertTrue(last.startswith(f"The page never became ready on {where}, so the check never reached what it tests. "), last)
                else:
                    self.assertEqual(last, "Check exited 0 on this checkout and 1 on HEAD")

    def test_base_stops_after_a_run_the_sources_changed_under(self):
        self.base_repo()
        out = io.StringIO()
        with contextlib.redirect_stdout(out), patch.object(ui, "run_check", return_value=(ui.INVALID, True)) as run:
            # Failed, so its logs are kept.
            self.assertEqual(ui.compare_both(self.repo, ["true"], "HEAD"), (ui.INVALID, True))
        self.assertEqual(run.call_count, 1)
        self.assertNotIn("Check exited", out.getvalue())

    def test_base_compares_when_vite_started_but_the_check_command_couldnt(self):
        self.base_repo()
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            result = ui.compare(self.repo, [str(self.repo / "no-such-check")], "HEAD", port=self.port,
                                server_command=self.command, startup_timeout=5)
        self.assertEqual(result, 1)
        self.assertIn("Check exited 1 on this checkout and 1 on HEAD", out.getvalue())
        self.assertNotIn("didn't start", out.getvalue())
        self.assert_server_gone()

    def summary(self, source, *before_node, after=1, before=0, **options):
        """What compare() ends with for a check file holding `source`, given both runs' exit statuses."""
        if not (self.repo / ".git").exists():
            self.base_repo()
        (self.repo / "x.check.mjs").write_text(source)
        out = io.StringIO()
        with contextlib.redirect_stdout(out), patch.object(ui, "run_check", side_effect=[(after, True), (before, True)]):
            self.assertEqual(ui.compare(self.repo, [*before_node, "node", "x.check.mjs", "my shots"], "HEAD", **options), after)
        return out.getvalue().split("Before (HEAD):\n")[1]

    def test_base_names_a_check_that_may_have_skipped_its_asserts_and_how_to_run_them(self):
        for source in ("const tag = process.env.SHOT_TAG ?? 'after';\nif (tag === 'before') process.exit(0);",
                       'if (process.env.SHOT_TAG !== "before") assert.ok(ok);',
                       "const tag = process.env.SHOT_TAG ?? '';\nif (!tag.startsWith('before')) assert.ok(ok);",
                       "const tag = process.env.SHOT_TAG;\nif (tag === 'after') assert.ok(ok);",
                       "const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';\nif (tag === '-before') process.exit(0);"):
            with self.subTest(source):
                said = self.summary(source)
                self.assertTrue(said.startswith("Check exited 1 on this checkout and 0 on HEAD\nThat 0 on HEAD may mean nothing: x.check.mjs "), said)
                self.assertIn("python3 scripts/check-ui.py --base HEAD -- env SHOT_TAG=after node x.check.mjs 'my shots' (", said)

    def test_base_keeps_the_callers_time_limits_in_the_command_it_gives(self):
        said = self.summary("if (process.env.SHOT_TAG === 'before') process.exit(0);", timeout=900.0, startup_timeout=45.0)
        self.assertIn("check-ui.py --timeout 900 --startup-timeout 45 --base HEAD -- env", said)

    def test_base_adds_nothing_when_the_check_skipped_nothing_there(self):
        skips = "if (process.env.SHOT_TAG === 'before') process.exit(0);"
        for name, source, env, before in (
                ("never reads the tag", "assert.ok(ok);", (), 0),
                ("only names its shots by the tag", "const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';", (), 0),
                ("defaults the tag", "const tag = process.env.SHOT_TAG ?? 'after';", (), 0),
                ("ran with the tag set in the command", skips, ("env", "SHOT_TAG=after"), 0),
                ("failed there", skips, (), 1)):
            with self.subTest(name):
                self.assertEqual(self.summary(source, *env, before=before), f"Check exited 1 on this checkout and {before} on HEAD\n")

    def fake_node(self, version):
        bin_dir = self.repo / "fake-bin"
        bin_dir.mkdir(exist_ok=True)
        node = bin_dir / "node"
        node.write_text(f"#!/bin/sh\necho {version}\n")
        node.chmod(0o755)
        return patch.dict(os.environ, {"PATH": f"{bin_dir}{os.pathsep}{os.environ['PATH']}"})

    def test_a_node_older_than_nvmrc_is_refused_in_one_line(self):
        (self.repo / ".nvmrc").write_text("22\n")
        with self.fake_node("v16.15.0"):
            said = ui.node_too_old(self.repo)
        self.assertEqual(said, "check-ui: node on PATH is v16.15.0, but this checkout needs Node 22 (.nvmrc): switch first, e.g. nvm use 22")
        for version in ("v22.24.0", "v25.9.0"):
            with self.fake_node(version):
                self.assertIsNone(ui.node_too_old(self.repo), version)
        (self.repo / ".nvmrc").unlink()
        with self.fake_node("v16.15.0"):
            self.assertIsNone(ui.node_too_old(self.repo), "no .nvmrc, nothing to hold it to")

    def test_main_refuses_an_old_node_before_it_starts_anything(self):
        (self.repo / ".nvmrc").write_text("22\n")
        script = Path(ui.__file__)
        with self.fake_node("v16.15.0"):
            run = subprocess.run([sys.executable, str(script), "--repo", str(self.repo), "--",
                                  sys.executable, "-c", 'from pathlib import Path; Path("ran").touch()'],
                                 capture_output=True, text=True, timeout=30, cwd=self.repo)
        self.assertEqual(run.returncode, 2)
        self.assertEqual(run.stderr.strip().splitlines(), [
            "check-ui: node on PATH is v16.15.0, but this checkout needs Node 22 (.nvmrc): switch first, e.g. nvm use 22"])
        self.assertEqual(run.stdout, "")
        self.assertFalse((self.repo / "ran").exists())
        self.assertFalse((self.repo / "slots").exists(), "no slot taken")

    def test_missing_check_or_nonpositive_deadlines_are_refused(self):
        with self.assertRaises(ValueError):
            ui.check(self.repo, [])
        with self.assertRaises(ValueError):
            self.run_check("pass", timeout=0)
        self.assertFalse((self.repo / "server.pid").exists())


if __name__ == "__main__":
    unittest.main()
