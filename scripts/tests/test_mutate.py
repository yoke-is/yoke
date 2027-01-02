import os
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "mutate.py"
SOURCE = "fn allowed() -> bool {\n    !stopped()\n}\n"

# What libtest prints for one failing test, as `cargo test -- --quiet` does.
CARGO_RED = """running 2 tests
.F
failures:

---- stop::tests::hold_survives_suspend stdout ----

thread 'stop::tests::hold_survives_suspend' panicked at src/stop.rs:412:9:
assertion failed: held
failures:
    stop::tests::hold_survives_suspend

test result: FAILED. 1 passed; 1 failed
"""

# What Vitest prints for two failing tests in one file: the summary's × lines, then a block for each.
VITEST_RED = """ ❯ src/heldLogic.test.ts (4 tests | 2 failed) 5ms
   × heldSince > says how long ago it was held 3ms
   × heldSince > reads a time ahead as just now 0ms

 FAIL  src/heldLogic.test.ts > heldSince > says how long ago it was held
AssertionError: expected 'kept 12 min ago' to be 'held 12 min ago'
 ❯ src/heldLogic.test.ts:8:64

 FAIL  src/heldLogic.test.ts > heldSince > reads a time ahead as just now
AssertionError: expected 'kept just now' to be 'held just now'
 ❯ src/heldLogic.test.ts:16:63
 Test Files  1 failed (1)
"""

# What Vitest prints when the mutated file no longer parses: the test file fails to load.
VITEST_UNLOADED = """ FAIL  src/heldLogic.test.ts [ src/heldLogic.test.ts ]
Error: Transform failed with 1 error:
 ❯ failureErrorWithLog node_modules/esbuild/lib/main.js:1467:15
 Test Files  1 failed (1)
      Tests  no tests
"""

# What scripts/tests/*.test.sh print: "FAIL <what>", most with what they expected and got.
SHELL_RED = """ok   an empty list is allowed
FAIL a stopped agent is refused: expected [2], got [0]
FAIL the reason is printed
2 failed
"""

# What `claude plugin test` prints, with what the tests logged and an error's own text among it.
PLUGIN_RED = """delivery.test.ts:
(fail) a stand-in's log line
(fail) another, timed [3ms]
(fail) suite > takes a ticket [1202.30ms]
  Error: boom
  (fail) in an error [1.00ms]
(pass) passes [0.23ms]
(fail) waits [5ms] [0.21ms]
"""
PLUGIN_UNLOADED = "broken.test.ts:\n(fail) the file did not load\n  Unexpected end of file (line 1, column 62)\n"

UNITTEST_UNLOADED = "ERROR: test_mutate (unittest.loader._FailedTest)\nImportError: Failed to import test module\n"


class MutateTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        self.file = self.dir / "subject.rs"
        self.file.write_text(SOURCE)
        self.seen = self.dir / "seen.rs"
        self.env = {**os.environ, "TMPDIR": str(self.dir / "scratch")}
        (self.dir / "scratch").mkdir()

    def tearDown(self):
        self.tmp.cleanup()

    def run_helper(self, old, new, shell, unmutated="exit 0"):
        """Run the helper with a command that first copies the file as the test saw it, then runs
        `shell`, or `unmutated` when the file is as it was."""
        command = f'if grep -q "!stopped()" "{self.file}"; then {unmutated}\nfi\ncp "{self.file}" "{self.seen}"; {shell}'
        return subprocess.run([sys.executable, str(SCRIPT), str(self.file), old, new, "--", "sh", "-c", command],
                              capture_output=True, text=True, env=self.env, timeout=30)

    def assert_restored(self):
        self.assertEqual(self.file.read_text(), SOURCE)
        self.assertEqual(os.listdir(self.dir / "scratch"), [])

    def test_caught_names_the_red_test_and_its_line_and_restores(self):
        out = self.run_helper("!stopped()", "true", f"cat <<'X'\n{CARGO_RED}X\nexit 101")
        self.assertEqual(out.returncode, 101)
        self.assertEqual(self.seen.read_text(), "fn allowed() -> bool {\n    true\n}\n")
        self.assertIn("mutate: CAUGHT by:\n  stop::tests::hold_survives_suspend  (src/stop.rs:412:9)\n", out.stdout)
        self.assert_restored()

    def test_a_test_that_fails_without_the_mutation_too_is_not_a_catch(self):
        for report, name in ((CARGO_RED, "stop::tests::hold_survives_suspend  (src/stop.rs:412:9)"),
                             ("FAIL: test_refuses (test_mutate.MutateTest)\n", "test_mutate.MutateTest.test_refuses")):
            red = f"cat <<'X'\n{report}X\nexit 101"
            out = self.run_helper("!stopped()", "true", red, unmutated=red)
            self.assertEqual(out.returncode, 4)
            self.assertEqual(out.stdout.count(report), 1, "only the first run's output is shown")
            self.assertNotIn("CAUGHT", out.stdout)
            self.assertTrue(out.stdout.endswith(
                f"mutate: NOT PROVEN: these fail without the mutation too, so they say nothing about it:\n  {name}\n"), out.stdout)
            self.assert_restored()

    def test_a_catch_is_told_apart_from_a_test_that_was_red_already(self):
        # The one red already fails at another line without the mutation, and is still the same test.
        before = VITEST_RED.split(" FAIL ")[0] + " FAIL " + VITEST_RED.split(" FAIL ")[2].replace(":16:63", ":15:2")
        out = self.run_helper("!stopped()", "true", f"cat <<'X'\n{VITEST_RED}X\nexit 1", unmutated=f"cat <<'X'\n{before}X\nexit 1")
        self.assertEqual(out.returncode, 1)
        self.assertTrue(out.stdout.endswith(
            "mutate: CAUGHT by:\n"
            "  src/heldLogic.test.ts > heldSince > says how long ago it was held  (src/heldLogic.test.ts:8:64)\n"
            "mutate: NOT PROVEN: these fail without the mutation too, so they say nothing about it:\n"
            "  src/heldLogic.test.ts > heldSince > reads a time ahead as just now  (src/heldLogic.test.ts:16:63)\n"), out.stdout)
        self.assert_restored()

    def test_a_command_that_fails_without_the_mutation_and_names_no_test_proves_nothing(self):
        out = self.run_helper("!stopped()", "true", f"cat <<'X'\n{CARGO_RED}X\nexit 101", unmutated="echo 'error: no space left'; exit 101")
        self.assertEqual(out.returncode, 4)
        self.assertNotIn("CAUGHT", out.stdout)
        self.assertIn("mutate: NOT PROVEN: the command fails without the mutation too (exit 101), and names no test:\nerror: no space left\n", out.stdout)
        self.assert_restored()

    def test_the_command_runs_again_only_to_confirm_a_catch(self):
        again = self.dir / "again"
        for shell, runs in (("exit 0", False), ("echo 'error[E0425]'; exit 101", False), (f"cat <<'X'\n{CARGO_RED}X\nexit 101", True)):
            self.run_helper("!stopped()", "true", shell, unmutated=f'touch "{again}"; exit 0')
            self.assertEqual(again.exists(), runs, shell)

    def test_sigterm_while_confirming_ends_it_without_a_verdict(self):
        waits = self.dir / "waits"
        command = f"""if grep -q '!stopped()' "{self.file}"; then touch "{waits}"; sleep 20; fi; cat <<'X'\n{CARGO_RED}X\nexit 101"""
        proc = subprocess.Popen([sys.executable, str(SCRIPT), str(self.file), "!stopped()", "true", "--", "sh", "-c", command],
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=self.env)
        deadline = time.monotonic() + 10
        while not waits.exists() and proc.poll() is None and time.monotonic() < deadline:
            time.sleep(0.05)
        self.assertTrue(waits.exists(), "it never ran again")
        proc.send_signal(signal.SIGTERM)
        out, _ = proc.communicate(timeout=10)
        self.assertEqual(proc.returncode, 143)
        self.assertNotIn("CAUGHT", out)
        self.assertNotIn("NOT PROVEN", out)
        self.assert_restored()

    def test_vitest_failures_are_named_once_each_with_their_own_line(self):
        out = self.run_helper("!stopped()", "true", f"cat <<'X'\n{VITEST_RED}X\nexit 1")
        self.assertEqual(out.returncode, 1)
        self.assertTrue(out.stdout.endswith(
            "mutate: CAUGHT by:\n"
            "  src/heldLogic.test.ts > heldSince > says how long ago it was held  (src/heldLogic.test.ts:8:64)\n"
            "  src/heldLogic.test.ts > heldSince > reads a time ahead as just now  (src/heldLogic.test.ts:16:63)\n"),
            out.stdout)
        self.assert_restored()

    def test_vitest_summary_lines_name_the_tests_when_no_block_follows(self):
        summary = "   × heldSince > says how long ago it was held 3ms\n"
        out = self.run_helper("!stopped()", "true", f"printf '{summary}'; exit 1")
        self.assertIn("mutate: CAUGHT by:\n  heldSince > says how long ago it was held\n", out.stdout)

    def test_a_test_file_that_fails_to_load_is_not_a_caught_mutation(self):
        for output in (VITEST_UNLOADED, UNITTEST_UNLOADED, PLUGIN_UNLOADED):
            out = self.run_helper("!stopped()", "true(", f"cat <<'X'\n{output}X\nexit 1")
            self.assertEqual(out.returncode, 1)
            self.assertNotIn("CAUGHT", out.stdout)
            self.assertIn("named no failing test: a build error is not a caught mutation", out.stdout)
            self.assert_restored()

    def test_it_warns_about_a_roborev_review_before_the_command_runs(self):
        out = subprocess.run([sys.executable, str(SCRIPT), str(self.file), "!stopped()", "true", "--", "echo", "the command ran"],
                             stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, env=self.env, timeout=30).stdout
        warning = "run this before you commit or once that commit's roborev job is done"
        self.assertIn(warning, out)
        self.assertLess(out.index(warning), out.index("the command ran"))

    def test_python_unittest_failures_are_named(self):
        report = "FAIL: test_refuses (test_mutate.MutateTest)\nERROR: test_waits (test_mutate.MutateTest)\n"
        out = self.run_helper("!stopped()", "true", f"printf '{report}'; exit 1")
        self.assertIn("mutate: CAUGHT by:\n  test_mutate.MutateTest.test_refuses\n"
                      "  test_mutate.MutateTest.test_waits\n", out.stdout)
        self.assert_restored()

    def test_plugin_test_failures_are_named_without_their_time(self):
        red = f"cat <<'X'\n{PLUGIN_RED}X\nexit 1"
        out = self.run_helper("!stopped()", "true", red)
        self.assertTrue(out.stdout.endswith("mutate: CAUGHT by:\n  suite > takes a ticket\n  waits [5ms]\n"), out.stdout)
        # Red without the mutation too, in another time.
        out = self.run_helper("!stopped()", "true", red, unmutated="echo '(fail) waits [5ms] [0.34ms]'; exit 1")
        self.assertIn("mutate: CAUGHT by:\n  suite > takes a ticket\nmutate: NOT PROVEN", out.stdout)
        self.assertTrue(out.stdout.endswith("say nothing about it:\n  waits [5ms]\n"), out.stdout)
        self.assert_restored()

    def check(self, body, name="menu"):
        """The command that runs a browser check with this body, in Node itself, so its output is Node's."""
        path = self.dir / "dev" / f"{name}.check.mjs"
        path.parent.mkdir(exist_ok=True)
        path.write_text(f"import assert from 'node:assert/strict';\n{body}\n")
        return f"node '{path}'"

    NAVIGATED = "throw new Error('page.evaluate: Execution context was destroyed');"

    def test_the_assert_that_ended_a_browser_check_is_named_with_its_line(self):
        for body, named in (("assert.equal(1, 2, 'the menu shows');", "the menu shows"),
                            ("async function row() { assert.deepEqual([1], [2], 'one row'); }\nawait row();", "one row"),
                            ("assert(1 > 2);", "The expression evaluated to a falsy value:")):
            out = self.run_helper("!stopped()", "true", self.check(body))
            self.assertEqual(out.returncode, 1)
            self.assertIn(f"mutate: CAUGHT by:\n  {named}  (dev/menu.check.mjs:2)\nmutate: that is one run each way", out.stdout)

    def test_a_browser_check_that_something_else_ended_is_not_a_caught_mutation(self):
        red = self.check("assert.ok(false, 'held');", "red")
        navigated = self.check(self.NAVIGATED, "navigated")
        for shell in (navigated,
                      self.check("const errors = ['x is not defined'];\nassert.deepEqual(errors, []);", "page"),
                      self.check("assert.ok(;", "unloaded"),
                      self.check(f"try {{ assert.ok(false, 'held'); }} catch (e) {{ console.error(e); }}\n{self.NAVIGATED}", "logged"),
                      f"{red}; echo '2:39:34 AM [vite] (client) page reload src/a.ts'; exit 1",
                      f"{navigated}; echo 'Before (origin/main):'; {red}"):
            out = self.run_helper("!stopped()", "true", shell)
            self.assertIn("named no failing test", out.stdout, shell)

    def test_a_build_error_or_a_timeout_that_a_browser_check_collected_is_not_a_caught_mutation(self):
        press = ("plowChatsPress.check.mjs:106:8", "a press was lost")
        for why, at, said in (("1:27:32 AM [vite] Internal server error: Transform failed with 1 error:", *press),
                              ("  'Other chats, answered during the press: locator.waitFor: Timeout 8000ms exceeded.\\n' +", *press),
                              ("1:26:36 AM [vite] (client) Pre-transform error: Transform failed with 1 error:", "chatLongStill.check.mjs:289:12",
                               'the chat was drawn: ["http://127.0.0.1:58425/dev/mock.html?silent&signedin=1&update=none&slowimages=400","complete",0,null]')):
            red = f"{why}\n    ^\n\nAssertionError [ERR_ASSERTION]: {said}\n    at file://{SCRIPT.parents[1]}/dev/{at}\n"
            out = self.run_helper("!stopped()", "true", f"cat <<'X'\n{red}X\nexit 1")
            self.assertIn("named no failing test", out.stdout, why)

    def test_a_browser_check_red_without_the_mutation_proves_nothing_whatever_stopped_it(self):
        red = self.check("assert.ok(false, 'held');")
        for plain in (red, self.check("assert.ok(false, 'an earlier one');", "earlier"), self.check(self.NAVIGATED, "navigated")):
            out = self.run_helper("!stopped()", "true", red, unmutated=f"{plain}; exit 1")
            self.assertEqual(out.returncode, 4, plain)
            self.assertIn("mutate: NOT PROVEN: the c", out.stdout)

    def test_a_run_that_exits_75_proves_nothing_whatever_it_names(self):
        red = self.check("assert.ok(false, 'held');")
        for mutated, plain in ((f"{red}; exit 75", "exit 0"), ("echo 'FAIL: test_a (m.T)'; exit 1", "echo 'FAIL: test_b (m.T)'; exit 75")):
            out = self.run_helper("!stopped()", "true", mutated, unmutated=plain)
            self.assertEqual(out.returncode, 4, mutated)
            self.assertRegex(out.stdout, r"mutate: NOT PROVEN: .*75.* run doesn't count")

    def test_shell_test_failures_are_named(self):
        out = self.run_helper("!stopped()", "true", f"cat <<'X'\n{SHELL_RED}X\nexit 1")
        self.assertEqual(out.returncode, 1)
        self.assertTrue(out.stdout.endswith(
            "mutate: CAUGHT by:\n  a stopped agent is refused: expected [2], got [0]\n  the reason is printed\n"), out.stdout)
        self.assert_restored()

    def test_a_shell_check_red_without_the_mutation_is_no_catch_whatever_it_got(self):
        for line in ("held: expected [2], got [{}]", "want 2, got {}: held", "held is {}, want 2", "unreadable input: exit {}"):
            out = self.run_helper("!stopped()", "true", f"echo 'FAIL {line.format(0)}'; exit 1", unmutated=f"echo 'FAIL {line.format(1)}'; exit 1")
            self.assertEqual(out.returncode, 4, line)
            self.assertNotIn("CAUGHT", out.stdout)
            self.assertIn(f"\n  {line.format(1)}\n", out.stdout)

    def test_a_fail_line_printed_by_a_passing_shell_test_hides_no_catch(self):
        for printed in ("a stand-in, in /tmp/x1", "held"):
            out = self.run_helper("!stopped()", "true", "echo 'FAIL held'; exit 1", unmutated=f"echo 'FAIL {printed}'; exit 0")
            self.assertEqual(out.returncode, 1, printed)
            self.assertIn("mutate: CAUGHT by:\n  held\n", out.stdout)

    def test_a_shell_check_that_only_the_mutation_breaks_is_caught_beside_one_red_already(self):
        out = self.run_helper("!stopped()", "true", "echo 'FAIL old'; echo 'FAIL new: got 1'; exit 1", unmutated="echo 'FAIL old'; exit 1")
        self.assertEqual(out.returncode, 1)
        self.assertTrue(out.stdout.endswith(
            "mutate: CAUGHT by:\n  new: got 1\nmutate: NOT PROVEN: these fail without the mutation too, so they say nothing about it:\n  old\n"), out.stdout)

    def test_a_shell_test_that_cannot_read_its_subject_is_not_a_caught_mutation(self):
        out = self.run_helper("!stopped()", "true", "echo \"FAIL can't read the run block in ci.yml\"; exit 1")
        self.assertNotIn("CAUGHT", out.stdout)
        self.assertIn("named no failing test", out.stdout)

    def test_a_same_length_mutation_of_an_imported_python_module_is_caught(self):
        module = self.dir / "subject.py"
        module.write_text("value = 1\n")
        (self.dir / "test_subject.py").write_text(
            "import unittest\nimport subject\n\n\nclass SubjectTest(unittest.TestCase):\n"
            "    def test_value(self):\n        self.assertEqual(subject.value, 1)\n")
        # Both runs see the same mtime, as they do when they start within one second.
        command = f'cd "{self.dir}" && touch -t 202601010000 subject.py && "{sys.executable}" -m unittest test_subject'
        env = {k: v for k, v in self.env.items() if k not in ("PYTHONDONTWRITEBYTECODE", "PYTHONPYCACHEPREFIX")}
        out = subprocess.run([sys.executable, str(SCRIPT), str(module), "value = 1", "value = 2", "--", "sh", "-c", command],
                             capture_output=True, text=True, env=env, timeout=30)
        self.assertIn("mutate: CAUGHT by:\n  test_subject.SubjectTest", out.stdout)
        self.assertNotIn("NOT PROVEN", out.stdout)
        self.assertEqual(out.returncode, 1)
        self.assertEqual(module.read_text(), "value = 1\n")
        self.assert_restored()

    def test_survived_mutation_exits_zero_and_says_so(self):
        out = self.run_helper("!stopped()", "true", "echo 'test result: ok. 2 passed'")
        self.assertEqual(out.returncode, 0)
        self.assertIn("mutate: SURVIVED: the command passed with the mutation in place\n", out.stdout)
        self.assert_restored()

    def test_build_error_is_not_reported_as_caught(self):
        out = self.run_helper("!stopped()", "true(", "echo 'error[E0425]: cannot find value'; exit 101")
        self.assertEqual(out.returncode, 101)
        self.assertNotIn("CAUGHT", out.stdout)
        self.assertIn("named no failing test: a build error is not a caught mutation", out.stdout)
        self.assert_restored()

    def test_a_rust_panic_that_gives_the_thread_number_still_names_its_line(self):
        report = CARGO_RED.replace("hold_survives_suspend' panicked", "hold_survives_suspend' (47496755) panicked")
        self.assertIn("' (47496755) panicked at src/stop.rs:412:9:", report)
        out = self.run_helper("!stopped()", "true", f"cat <<'X'\n{report}X\nexit 101")
        self.assertIn("mutate: CAUGHT by:\n  stop::tests::hold_survives_suspend  (src/stop.rs:412:9)\n", out.stdout)
        self.assert_restored()

    def test_refuses_when_old_is_missing_or_repeated(self):
        for old, count in (("absent", 0), ("o", 4)):
            out = self.run_helper(old, "x", "true")
            self.assertEqual(out.returncode, 2)
            self.assertIn(f"OLD occurs {count} times", out.stderr)
            self.assertFalse(self.seen.exists(), "the command must not run")
            self.assert_restored()

    def test_refuses_overlapping_matches(self):
        self.file.write_text("aaa\n")
        out = self.run_helper("aa", "b", "true")
        self.assertEqual(out.returncode, 2)
        self.assertIn("OLD occurs 2 times", out.stderr)
        self.assertFalse(self.seen.exists(), "the command must not run")
        self.assertEqual(self.file.read_text(), "aaa\n")

    def test_refuses_a_no_op_or_empty_old(self):
        for old, new, says in (("!stopped()", "!stopped()", "that is no mutation"), ("", "x", "OLD is empty")):
            out = self.run_helper(old, new, "true")
            self.assertEqual(out.returncode, 2)
            self.assertIn(says, out.stderr)
            self.assertFalse(self.seen.exists())
            self.assert_restored()

    def test_restores_when_the_command_cannot_start(self):
        out = subprocess.run([sys.executable, str(SCRIPT), str(self.file), "!stopped()", "true", "--",
                              str(self.dir / "no-such-command")], capture_output=True, text=True, env=self.env)
        self.assertEqual(out.returncode, 2)
        self.assertIn("cannot run", out.stderr)
        self.assert_restored()

    def test_sigterm_mid_run_stops_the_test_group_and_restores(self):
        marker = self.dir / "child-ended"
        grandchild = f"trap 'echo term > \"{marker}\"; exit 0' TERM; echo started; sleep 20 & wait"
        proc = subprocess.Popen([sys.executable, str(SCRIPT), str(self.file), "!stopped()", "true", "--",
                                 "sh", "-c", grandchild], stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                text=True, env=self.env)
        self.assertEqual(proc.stdout.readline(), "started\n")
        self.assertIn("true", self.file.read_text())
        proc.send_signal(signal.SIGTERM)
        out, _ = proc.communicate(timeout=10)
        proc.stderr.close()
        self.assertEqual(proc.returncode, 143)
        self.assertEqual(marker.read_text(), "term\n")
        self.assertNotIn("CAUGHT", out)
        self.assert_restored()

    def test_sigterm_restores_even_when_the_command_ignores_it(self):
        proc = subprocess.Popen([sys.executable, str(SCRIPT), str(self.file), "!stopped()", "true", "--",
                                 "sh", "-c", "trap '' TERM; echo started; sleep 30"],
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=self.env)
        self.assertEqual(proc.stdout.readline(), "started\n")
        self.assertIn("true", self.file.read_text())
        started = time.monotonic()
        proc.send_signal(signal.SIGTERM)
        out, _ = proc.communicate(timeout=15)
        proc.stderr.close()
        self.assertLess(time.monotonic() - started, 10)
        self.assertEqual(proc.returncode, 143)
        self.assertNotIn("CAUGHT", out)
        self.assert_restored()

    def test_a_process_the_command_leaves_behind_does_not_hold_the_file_mutated(self):
        started = time.monotonic()
        out = self.run_helper("!stopped()", "true", "sleep 30 & exit 1")
        self.assertLess(time.monotonic() - started, 10)
        self.assertEqual(out.returncode, 1)
        self.assert_restored()

    def test_restores_over_an_edit_the_command_made_to_the_file(self):
        out = self.run_helper("!stopped()", "true", f'echo junk > "{self.file}"; exit 1')
        self.assertEqual(out.returncode, 1)
        self.assert_restored()


if __name__ == "__main__":
    unittest.main()
