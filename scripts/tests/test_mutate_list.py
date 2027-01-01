"""scripts/mutate-list.py, run on throwaway repositories with the real slot scripts and a stand-in cargo."""
import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

SCRIPTS = Path(__file__).resolve().parents[1]
# The stand-in cargo's "tests" read rule.txt: each word missing from it is a red test. It also writes down who
# held the cargo slots, and what `git status` said in the checkout the list was started from.
CARGO = """#!/bin/bash
for owner in "$YOKE_CARGO_SLOT_DIR"/*/owner; do head -1 "$owner"; done | paste -sd ' ' - >> "$SEEN/owners"
git -C "$CALLER" status --porcelain >> "$SEEN/status"
cat "$CALLER/src/rule.txt" >> "$SEEN/callers-rule"
pwd >> "$SEEN/folders"
echo "$CARGO_BUILD_JOBS $CARGO_TARGET_DIR" >> "$SEEN/settings"
if grep -q broken ../src/rule.txt; then echo "error: could not compile"; exit 101; fi
if grep -q forever ../src/rule.txt; then sleep 60; fi
if grep -q abort ../src/rule.txt; then
  echo "thread 'rules::dies' (12) panicked at src/a.rs:3:1:"
  echo "process didn't exit successfully (signal: 6, SIGABRT: process abort signal)"; exit 101
fi
status=0
for word in $WORDS; do
  if ! grep -q "$word" ../src/rule.txt; then
    printf -- "---- rules::keeps_%s stdout ----\\nthread 'rules::keeps_%s' panicked at src/a.rs:9:5:\\n" "$word" "$word"; status=101
  fi
done
exit $status
"""


class MutateList(unittest.TestCase):
    def setUp(self):
        self.temp = Path(tempfile.mkdtemp()).resolve()
        self.addCleanup(shutil.rmtree, self.temp, ignore_errors=True)
        self.root, self.seen, self.scratch = (self.temp / n for n in ("checkout", "seen", "tmp"))
        for folder in (self.root / "scripts", self.root / "src", self.root / "app", self.seen, self.scratch):
            folder.mkdir(parents=True)
        for name in ("mutate.py", "mutate-list.py", "cargo-slot.sh", "slot.sh", "cargo-warm.py", "cargo-prune.py"):
            shutil.copy2(SCRIPTS / name, self.root / "scripts" / name)
        (self.root / "app/keep").write_text("")
        (self.root / "src/rule.txt").write_text("alpha beta gamma\n")
        cargo = self.temp / "cargo"
        cargo.write_text(CARGO)
        cargo.chmod(0o755)
        self.git("init", "-q")
        self.commit()
        dropped = ("CI", "YOKE_SLOT_HELD", "YOKE_CARGO_SLOT_HELD", "YOKE_SLOTS", "YOKE_CARGO_SLOTS", "CARGO_BUILD_JOBS")
        self.env = {k: v for k, v in os.environ.items() if k not in dropped}
        self.env.update(
            TMPDIR=str(self.scratch), YOKE_CARGO=str(cargo), YOKE_CARGO_SLOT_DIR=str(self.temp / "cargo-slots"),
            YOKE_SLOT_DIR=str(self.temp / "slots"), YOKE_SLOT_MAX_LOAD="0", YOKE_SLOT_RETRY="1", YOKE_CARGO_WARM_DIR="",
            YOKE_CARGO_MAX_GIB="0", YOKE_CARGO_MIN_FREE_GIB="0", YOKE_BUILD_HOLD="", SEEN=str(self.seen),
            CALLER=str(self.root), WORDS="alpha beta gamma")

    def git(self, *args):
        return subprocess.run(["git", "-c", "core.hooksPath=/dev/null", "-c", "user.name=t", "-c", "user.email=t@example.com",
                               "-c", "commit.gpgsign=false", *args], cwd=self.root, check=True, capture_output=True, text=True).stdout

    def commit(self):
        self.git("add", "-A")
        self.git("commit", "-qm", "x")

    def start(self, mutations, *options, command=("bash", "../scripts/cargo-slot.sh", "test")):
        listed = self.temp / "list.json"
        listed.write_text(json.dumps([{"file": "src/rule.txt", "old": o, "new": n} for o, n in mutations]))
        return subprocess.Popen([sys.executable, "../scripts/mutate-list.py", *options, str(listed), "--", *command],
                                cwd=self.root / "app", env=self.env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)

    def run_list(self, *args, **more):
        p = self.start(*args, **more)
        out, err = p.communicate(timeout=60)
        return p.returncode, out, err

    def read(self, name):
        path = self.seen / name
        return path.read_text().splitlines() if path.exists() else []

    def assert_clean(self):
        self.assertEqual(self.git("worktree", "list", "--porcelain").count("worktree "), 1)
        self.assertEqual([p.name for p in self.scratch.iterdir() if not p.name.startswith("yoke-mutate-logs.")], [])
        for slots in ("cargo-slots", "slots"):
            folder = self.temp / slots
            self.assertEqual([p.name for p in folder.iterdir()] if folder.exists() else [], [])

    def test_three_mutations_share_one_slot_and_leave_the_checkout_alone(self):
        status, out, err = self.run_list([("alpha", "x"), ("beta", "x"), ("gamma", "x")])
        self.assertEqual(status, 0, out + err)
        self.assertEqual(out.splitlines(), [
            "mutate-list: 1 src/rule.txt [alpha]: CAUGHT by rules::keeps_alpha  (src/a.rs:9:5)",
            "mutate-list: 2 src/rule.txt [beta]: CAUGHT by rules::keeps_beta  (src/a.rs:9:5)",
            "mutate-list: 3 src/rule.txt [gamma]: CAUGHT by rules::keeps_gamma  (src/a.rs:9:5)"])
        owners = self.read("owners")
        self.assertEqual(owners, owners[:1] * 4, "one run without a mutation, then three, all under one holder")
        self.assertRegex(owners[0], r"^\d+$", "one slot held, not a second for the build")
        self.assertEqual(self.read("status"), [])
        self.assertEqual(self.read("callers-rule"), ["alpha beta gamma"] * 4)
        self.assertEqual({Path(f).name for f in self.read("folders")}, {"app"})
        self.assertNotIn(str(self.root / "app"), self.read("folders"))
        jobs, target = self.read("settings")[0].split()
        self.assertEqual(jobs, "4")
        self.assertTrue(target.startswith(str(self.scratch)), target)
        self.assert_clean()

    def test_cargo_holds_a_cargo_slot_for_a_command_that_only_leads_to_one(self):
        (self.root / "app/wrapper.sh").write_text('bash "../scripts/cargo""-slot.sh" test\n')
        status, out, err = self.run_list([("alpha", "x")], "--cargo", command=("bash", "wrapper.sh"))
        self.assertEqual(status, 0, out + err)
        owners = self.read("owners")
        self.assertEqual(owners, owners[:1] * 2)
        self.assertRegex(owners[0], r"^\d+$")

    def test_ends_a_run_that_never_does_and_goes_on(self):
        # The limit also covers the runs that do end, so it leaves them room on a busy Mac.
        status, out, _ = self.run_list([("gamma", "forever"), ("alpha", "x")], "--timeout", "10")
        self.assertEqual(status, 1)
        self.assertEqual([line.split("]: ")[1] for line in out.splitlines()],
                         ["HUNG: ended after 10 s", "CAUGHT by rules::keeps_alpha  (src/a.rs:9:5)"])
        self.assert_clean()

    def test_says_which_survived_failed_to_build_or_died(self):
        status, out, _ = self.run_list([("alpha", "alpha "), ("beta", "broken"), ("beta", "abort beta")])
        self.assertEqual(status, 1)
        said = [line.split("]: ")[1] for line in out.splitlines()]
        self.assertEqual(said, [
            "SURVIVED",
            "NOT PROVEN: the command failed (exit 101) but named no failing test, as a build error does",
            "CAUGHT by rules::dies  (src/a.rs:3:1)"])
        self.assert_clean()

    def test_a_test_red_without_a_mutation_proves_nothing(self):
        self.env["WORDS"] = "alpha delta"
        status, out, _ = self.run_list([("alpha", "x"), ("beta", "x")])
        self.assertEqual(status, 1)
        self.assertEqual(out.splitlines(), [
            "mutate-list: red with no mutation, so they say nothing about one: rules::keeps_delta  (src/a.rs:9:5)",
            "mutate-list: 1 src/rule.txt [alpha]: CAUGHT by rules::keeps_alpha  (src/a.rs:9:5)",
            "mutate-list: 2 src/rule.txt [beta]: NOT PROVEN: every test that failed fails without the mutation too"])

    def test_runs_no_mutation_when_the_command_fails_by_itself(self):
        (self.root / "src/rule.txt").write_text("alpha broken\n")
        status, out, _ = self.run_list([("alpha", "x")])
        self.assertEqual(status, 1)
        self.assertIn("with no mutation the command fails (exit 101) and names no test, so no mutation ran:\nerror: could not compile", out)
        self.assertEqual(len(self.read("owners")), 1)
        self.assert_clean()

    def test_carries_uncommitted_new_and_deleted_files_but_no_ignored_ones(self):
        (self.root / "gone.txt").write_text("")
        (self.root / ".gitignore").write_text("secret\nnode_modules\n")
        (self.root / "package.json").write_text("{}")
        self.commit()
        (self.root / "node_modules").mkdir()
        (self.root / "node_modules/kept").write_text("")
        (self.root / "gone.txt").unlink()
        (self.root / "secret").write_text("")
        (self.root / "src/new file.txt").write_text("")
        (self.root / "src/rule.txt").write_text("uncommitted\n")
        before = self.git("status", "--porcelain")
        look = 'cat ../src/rule.txt; ls -A .. ../src ../node_modules; echo "FAIL $(cat ../src/rule.txt)"; ! grep -q x ../src/rule.txt'
        status, out, err = self.run_list([("uncommitted", "x")], command=("bash", "-c", look))
        self.assertEqual((status, out), (0, "mutate-list: 1 src/rule.txt [uncommitted]: CAUGHT by x\n"), err)
        log = next(self.scratch.glob("yoke-mutate-logs.*")) / "0-no-mutation.log"
        listed = log.read_text().splitlines()
        self.assertEqual(listed[0], "uncommitted")
        self.assertIn("new file.txt", listed)
        self.assertIn("kept", listed)
        self.assertNotIn("gone.txt", listed)
        self.assertNotIn("secret", listed)
        self.assertEqual(self.git("status", "--porcelain"), before)
        self.assertTrue((self.root / "node_modules/kept").exists())
        self.assert_clean()

    def test_refuses_before_running_anything(self):
        inside = ("bash", str(self.root / "scripts/cargo-slot.sh"), "test")
        for mutations, more, why in [
            ([("alpha", "x"), ("a", "x")], {}, "mutation 2: old occurs 5 times"),
            ([("delta", "x")], {}, "mutation 1: old occurs 0 times"),
            ([("alpha", "alpha")], {}, "mutation 1 changes nothing"),
            ([], {}, "at least one mutation"),
            ([("alpha", "x")], {"command": inside}, "which is never mutated"),
            ([("alpha", "x")], {"command": ("no-such-command",)}, "cannot run no-such-command: No such file"),
        ]:
            status, out, err = self.run_list(mutations, **more)
            self.assertEqual((status, out), (2, ""), why)
            self.assertIn(why, err)
        self.assertEqual(self.read("owners"), [])
        self.assert_clean()

    def wait_for(self, check):
        end = time.monotonic() + 20
        while not check():
            self.assertLess(time.monotonic(), end, "waited too long")
            time.sleep(0.05)

    def test_stopping_it_mid_run_leaves_nothing_behind(self):
        (self.root / "src/rule.txt").write_text("alpha beta gamma forever\n")
        p = self.start([("alpha", "x")])
        self.wait_for(lambda: self.read("settings"))
        p.send_signal(signal.SIGTERM)
        p.communicate(timeout=20)
        self.assertEqual(p.returncode, 128 + signal.SIGTERM)
        self.assert_clean()

    def test_stopping_it_while_it_waits_for_a_slot_leaves_nothing_behind(self):
        self.env["YOKE_CARGO_SLOTS"] = "1"
        taken = self.temp / "cargo-slots/0"
        taken.mkdir(parents=True)
        (taken / "owner").write_text(f"{os.getpid()}\n\nanother build\n")
        p = self.start([("alpha", "x")])
        self.assertIn("output is kept", p.stderr.readline())
        self.assertIn("slots are busy", p.stderr.readline())
        p.send_signal(signal.SIGTERM)
        p.communicate(timeout=20)
        self.assertEqual((p.returncode, self.read("owners")), (128 + signal.SIGTERM, []))
        shutil.rmtree(taken)
        self.assert_clean()


if __name__ == "__main__":
    unittest.main()
