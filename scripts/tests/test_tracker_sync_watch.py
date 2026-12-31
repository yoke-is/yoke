"""Runs scripts/tracker-sync-watch.py against stand-in dolt, bd and gh commands."""
from datetime import datetime, timedelta, timezone
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

SCRIPT = Path(__file__).resolve().parents[1] / "tracker-sync-watch.py"
spec = importlib.util.spec_from_file_location("tracker_sync_watch", SCRIPT)
watch = importlib.util.module_from_spec(spec)
spec.loader.exec_module(watch)
LOCKED = "fetch failed: cannot update manifest: database is read only"
# The script, with its waits between tries cut short.
QUICK = "import runpy, sys, time; wait = time.sleep; time.sleep = lambda s: wait(min(s, 0.05)); del sys.argv[0]; runpy.run_path(sys.argv[0], run_name='__main__')"
SENT_KEEPING_HISTORY = "DOLT_GIT_REMOTE_MAX_HISTORY_COMMITS=2000 DOLT_GIT_REMOTE_RESET_HISTORY_ON_PRUNE=false dolt push origin main"
CONFLICT = "Error: merge origin/main: merge conflicts in issues require operator resolution; merge aborted"

# One program under several names. world.json holds what each answers; calls.log what was asked.
STAND_IN = '''#!%s -IS
import json, os, sys
d = os.environ["WORLD"]
name, args = os.path.basename(sys.argv[0]), sys.argv[1:]
kept = [f"{k}={os.environ[k]} " for k in ("DOLT_GIT_REMOTE_MAX_HISTORY_COMMITS", "DOLT_GIT_REMOTE_RESET_HISTORY_ON_PRUNE") if k in os.environ]
open(d + "/calls.log", "a").write("".join(kept) + name + " " + " ".join(args) + "\\n")
w = json.load(open(d + "/world.json"))
def save(): json.dump(w, open(d + "/world.json", "w"))
def fail(text): sys.stderr.write(text + "\\n"); sys.exit(1)
if name == "scutil": print(w["mac"])
elif name == "dolt" and args[0] == "fetch":
    if w["fetch"]: fail(w["fetch"])
elif name == "dolt" and args[0] == "config": print("git-remote.max-history-commits" if w["new_dolt"] else "user.name")
elif name == "dolt" and args[0] == "push":
    if json.load(open(os.environ["DOLT_ROOT_PATH"] + "/.dolt/config_global.json")) != {"metrics.disabled": "true"}: fail("reports its use")
    if os.path.basename(os.getcwd()) != "list": fail("not in the list's folder")
    if w["push"]: fail(w["push"])
    # As the real one: it sends from a held store, but can't note there what it sent.
    if not w["idle_bd"] and not w["fetch"]: w["unsent"] = [0, None]; save()
elif name == "dolt":
    q = args[-1]
    if "dolt_remotes" in q: rows = [{"url": w["remote"]}]
    elif q.endswith("from dolt_remote_branches where name = 'remotes/origin/main'"): rows = [{"newest": w["newest"]}] if w["newest"] else []
    else:
        n, oldest = w["unsent"] if "origin/main..main" in q else w["unread"]
        rows = [{"n": n, "oldest": oldest} if n else {"n": 0}]
    print(json.dumps({"rows": rows}))
elif name == "bd":
    if w[args[1]]: fail(w[args[1]])
    if not w["idle_bd"]: w["unread" if args[1] == "pull" else "unsent"] = [0, None]; save()
elif w["gh"]: fail(w["gh"])
elif args[:2] == ["issue", "list"]: print(json.dumps(w["issues"] + (w["closed"] if "all" in args else [])))
elif args[:2] == ["repo", "view"]: print("true" if w["private"] else "false")
elif args[:2] == ["issue", "create"]:
    number = 7 + len(w["closed"])
    w["issues"].append({"number": number, "title": args[args.index("--title") + 1], "body": args[args.index("--body") + 1]}); save()
    if w["lost_answer"]: fail("timeout")
    print(f"https://github.com/example/list/issues/{number}")
elif args[:2] == ["issue", "view"]:
    if args[2] in w["unreadable"]: fail("no such issue")
    found = [i for i in w["issues"] if str(i["number"]) == args[2]]
    print(json.dumps({"state": "OPEN" if found else "CLOSED", "comments": [{"body": b} for b in w["comments"]]}))
elif args[:2] == ["issue", "close"]:
    w["issues"] = [i for i in w["issues"] if str(i["number"]) != args[2]]; save()
''' % sys.executable


def ago(minutes):
    return (datetime.now(timezone.utc) - timedelta(minutes=minutes)).strftime("%Y-%m-%d %H:%M:%S.123")


class TrackerSyncWatch(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        (self.dir / "bin").mkdir()
        (self.dir / ".beads/embeddeddolt/list").mkdir(parents=True)
        (self.dir / ".beads/metadata.json").write_text('{"dolt_database": "list"}')
        for name in ("dolt", "bd", "gh", "scutil"):
            (self.dir / "bin" / name).write_text(STAND_IN)
            (self.dir / "bin" / name).chmod(0o755)
        self.world = {"mac": "Test Mac", "fetch": "", "newest": ago(1), "unsent": [0, None], "unread": [0, None], "pull": "", "push": "", "new_dolt": True,
                      "idle_bd": False, "lost_answer": False, "gh": "", "private": True, "issues": [], "closed": [], "comments": [], "unreadable": [], "remote": "git+https://github.com/example/list.git"}

    def run_watch(self, *args, **changes):
        self.world.update(changes)
        (self.dir / "world.json").write_text(json.dumps(self.world))
        (self.dir / "calls.log").write_text("")
        p = subprocess.run([sys.executable, "-c", QUICK, str(SCRIPT), "--state", str(self.dir / "state.json"), *args], cwd=self.dir,
                           env={**os.environ, "PATH": f"{self.dir}/bin:/usr/bin:/bin", "WORLD": str(self.dir)}, capture_output=True, text=True, timeout=30)
        self.assertEqual(p.stderr, "")
        self.world = json.loads((self.dir / "world.json").read_text())
        self.calls = (self.dir / "calls.log").read_text()
        self.assertIn("dolt fetch origin", self.calls, "the stand-ins ran")
        return p.returncode, p.stdout

    def ask(self, question, **changes):
        self.world.update(changes)
        (self.dir / "world.json").write_text(json.dumps(self.world))
        p = subprocess.run([sys.executable, str(SCRIPT), "--state", str(self.dir / "state.json"), "--ask"], cwd=self.dir, input=question,
                           env={**os.environ, "PATH": f"{self.dir}/bin:/usr/bin:/bin", "WORLD": str(self.dir)}, capture_output=True, text=True, timeout=30)
        self.assertEqual(p.stderr, "")
        self.world = json.loads((self.dir / "world.json").read_text())
        return p.returncode, p.stdout

    def age_state(self, **minutes):
        path = self.dir / "state.json"
        state = json.loads(path.read_text())
        for key, value in minutes.items():
            self.assertTrue(state[key], f"the last run recorded no '{key}' time")
            state[key] -= value * 60
        path.write_text(json.dumps(state))

    def fail_for_half_an_hour(self):
        self.run_watch(fetch="fetch failed: could not resolve host")
        self.age_state(failing=31)

    def failed_runs(self):
        return json.loads((self.dir / "state.json").read_text())["failed_runs"]

    def test_a_timeout_python_reports_before_the_deadline_is_waited_out(self):
        # Python 3.15.0 to 3.15.3 can raise TimeoutExpired as a child exits, once half the limit has passed.
        spawn, early = subprocess.Popen, []
        def raises_early_once(*args, **kwargs):
            child = spawn(*args, **kwargs)
            wait = child.wait
            def first_early(timeout=None):
                if not early:
                    early.append(timeout)
                    raise subprocess.TimeoutExpired(child.args, timeout)
                return wait(timeout)
            child.wait = first_early
            return child
        with patch.object(watch.subprocess, "Popen", side_effect=raises_early_once):
            self.assertEqual(watch.run([sys.executable, "-c", "print('done')"], 20), "done\n")
        self.assertEqual(len(early), 1)

    def test_a_command_past_its_limit_is_stopped_and_reported(self):
        spawn, children, killpg = subprocess.Popen, [], os.killpg
        def started(*args, **kwargs):
            children.append(spawn(*args, **kwargs))
            return children[-1]
        def refused(pid, sig):
            # What macOS answers when the child has exited but hasn't been reaped.
            killpg(pid, sig)
            raise PermissionError(1, "Operation not permitted")
        for kill in (killpg, refused):
            with self.subTest(kill.__name__), patch.object(watch.subprocess, "Popen", side_effect=started), \
                    patch.object(watch.os, "killpg", side_effect=kill) as killed:
                begun = time.monotonic()
                with self.assertRaisesRegex(watch.Failed, "no answer in 0.3 s"):
                    watch.run(["sleep", "20"], 0.3)
                self.assertGreaterEqual(time.monotonic() - begun, 0.3)
                self.assertEqual(killed.call_count, 1)
                self.assertIsNotNone(children[-1].returncode, "the child was reaped")

    def test_a_list_in_sync_or_just_changed_says_nothing_and_leaves_bd_alone(self):
        self.run_watch()  # the first run looks once for a report left open
        for unsent, newest in (([0, None], ago(1)), ([5, ago(10)], ago(1)), ([0, None], ago(600))):
            self.assertEqual(self.run_watch(unsent=unsent, newest=newest)[0], 0)
            self.assertEqual(self.failed_runs(), 0)
            self.assertNotIn("bd ", self.calls)
            self.assertNotIn("gh ", self.calls)

    def test_a_conflict_reaches_both_leads_once_with_the_error_and_clears(self):
        stuck = {"unsent": [242, ago(300)], "unread": [2700, ago(300)], "pull": CONFLICT + "\nhint: check your login\nUsage:\n  bd dolt pull"}
        self.assertEqual(self.run_watch(**stuck)[0], 0, "one failure can be a Mac waking up")
        code, said = self.run_watch()
        self.assertEqual(code, 1)
        for part in ("Test Mac", "242 changes here not sent", "2700 from other Macs", "pull: " + CONFLICT):
            self.assertIn(part, said)
        self.assertNotIn("hint:", said)
        self.assertEqual([i["title"] for i in self.world["issues"]], ["Task list not syncing: Test Mac"])
        self.assertIn(CONFLICT, self.world["issues"][0]["body"])
        self.assertEqual(self.run_watch()[0], 0, "quiet until an hour has passed")
        self.age_state(told=61)
        self.assertEqual(self.run_watch()[0], 1)
        (self.dir / "state.json").unlink()
        self.run_watch()
        self.run_watch()
        self.assertIn("gh issue list", self.calls)
        self.assertEqual(len(self.world["issues"]), 1, "an open report isn't opened again, even with the state lost")
        self.assertEqual(self.run_watch(pull="")[0], 0)
        self.assertEqual(self.world["issues"], [])

    def test_a_question_reaches_the_lead_of_all_macs_and_the_answer_comes_back_once(self):
        # The task list is stuck all the while: that is when a lead most needs an answer.
        stuck = {"unsent": [3, ago(60)], "pull": CONFLICT}
        code, said = self.ask("May I keep vale's `row`?\nIt's $1.", **stuck)
        self.assertEqual((code, said.split(".")[0]), (0, "SENT as issue 7"))
        lead = ["--fleet-lead", "--state", str(self.dir / "lead.json")]
        code, said = self.run_watch(*lead, mac="Lead Mac", unsent=[0, None])
        self.assertEqual(code, 1)
        self.assertIn("The lead on Test Mac (an agent, not a person) asks:\nMay I keep vale's `row`?\nIt's $1.", said)
        self.assertIn("gh issue close 7 -R example/list --comment", said)
        self.assertEqual(self.run_watch(*lead)[0], 0, "quiet until an hour has passed")
        self.assertEqual(self.run_watch(mac="Test Mac", **stuck)[0], 0, "no answer yet")
        self.world["issues"], self.world["comments"] = [], ["Not that way.", "Yes, keep it."]
        code, said = self.run_watch(unsent=[0, None])
        self.assertEqual((code, said.strip()), (1, "The lead of all the Macs answered your question.\n"
                         "You asked: May I keep vale's `row`?\nIt's $1.\nAnswer: Yes, keep it."))
        self.assertEqual(self.run_watch()[0], 0)
        self.assertNotIn("gh ", self.calls, "GitHub is left alone once every question is answered")

    def test_an_answer_that_cant_be_read_yet_comes_later(self):
        self.ask("Which one?")
        self.world["issues"], self.world["comments"] = [], []
        self.assertEqual(self.run_watch(gh="error connecting to github.com")[0], 0)
        self.assertIn("(closed without an answer)", self.run_watch(gh="")[1])

    def test_a_question_whose_first_try_lost_githubs_answer_is_asked_once_and_answered(self):
        code, said = self.ask("Which one?", lost_answer=True)
        self.assertEqual((code, said.startswith("NOT SENT")), (1, True))
        self.assertEqual(self.ask("Which one?\n", lost_answer=False)[0], 0)
        self.assertEqual([i["title"] for i in self.world["issues"]], ["Question from the lead on: Test Mac"])
        self.assertIn("Answer: The first.", self.run_watch(issues=[], comments=["The first."])[1])

    def test_a_question_answered_before_its_second_try_still_brings_its_answer(self):
        self.ask("Which one?", lost_answer=True)
        self.world["closed"], self.world["issues"] = self.world["issues"], []
        code, said = self.ask("Which one?", lost_answer=False, comments=["The first."])
        self.assertEqual((code, said.split(".")[0]), (0, "SENT as issue 7"))
        self.assertEqual(self.world["issues"], [], "it isn't asked again")
        self.assertIn("Answer: The first.", self.run_watch()[1])
        # The same words later are a new question, also when its first try never got through.
        self.assertEqual(self.ask("Which one?", gh="error connecting to github.com")[0], 1)
        self.assertIn("SENT as issue 8", self.ask("Which one?", gh="")[1])
        self.assertEqual(len(self.world["issues"]), 1)

    def test_a_reference_cut_short_while_saved_matches_no_other_question(self):
        self.ask("Which one?", gh="error connecting to github.com")
        next((self.dir / "state.asked").glob("pending-*")).write_text("")
        others = [{"number": 3, "title": "Question from the lead on: Other Mac", "body": "Something else"}]
        self.assertIn("SENT as issue 7", self.ask("Which one?", gh="", issues=others)[1])

    def test_one_question_that_cant_be_read_doesnt_hold_up_the_next(self):
        self.ask("Which one?")
        (self.dir / "state.asked/3").write_text("An older one?")
        self.world["issues"], self.world["comments"] = [], ["The first."]
        said = self.run_watch(unreadable=["3"])[1]
        self.assertIn("You asked: Which one?\nAnswer: The first.", said)
        self.assertNotIn("older", said)
        self.assertIn("An older one?", self.run_watch(unreadable=[])[1])

    def test_a_question_that_cant_be_sent_says_so(self):
        for changes, why in (({"private": False}, "isn't private"), ({"private": True, "gh": "not logged in"}, "not logged in")):
            code, said = self.ask("Which one?", **changes)
            self.assertEqual((code, said.startswith("NOT SENT"), why in said), (1, True, True), said)
        self.assertEqual(self.ask(" \n", gh="")[0], 2)
        self.assertEqual(self.world["issues"], [])

    def test_a_folder_without_a_task_list_is_refused_at_once(self):
        elsewhere = self.dir / "elsewhere"
        elsewhere.mkdir()
        p = subprocess.run([sys.executable, str(SCRIPT), "--state", str(self.dir / "state.json")], cwd=elsewhere,
                           env={**os.environ, "PATH": f"{self.dir}/bin:/usr/bin:/bin", "WORLD": str(self.dir)}, capture_output=True, text=True, timeout=30)
        self.assertEqual(p.returncode, 2)
        self.assertIn("elsewhere has no task list", p.stdout)
        self.assertFalse((self.dir / "calls.log").exists(), "nothing was asked")
        self.assertFalse((self.dir / "state.json").exists())

    def test_a_push_that_fails_and_changes_that_pile_up_are_told(self):
        self.run_watch(unsent=[100, ago(3)], push="Error: push rejected")
        code, said = self.run_watch()
        self.assertEqual(code, 1)
        self.assertIn("push: Error: push rejected", said)

    def test_an_idle_mac_that_only_needed_a_sync_is_synced_quietly(self):
        for _ in range(2):
            self.assertEqual(self.run_watch(unread=[40, ago(90)])[0], 0)
            self.assertIn("bd dolt pull --remote origin", self.calls)
        self.assertEqual(self.world["issues"], [])

    def test_a_shared_list_that_cant_be_reached_is_told_after_half_an_hour(self):
        self.run_watch()
        for _ in range(2):
            self.assertEqual(self.run_watch(fetch="fetch failed: could not resolve host")[0], 0)
        self.age_state(failing=31)
        code, said = self.run_watch(gh="error connecting to github.com")
        self.assertEqual(code, 1)
        self.assertIn("could not resolve host", said)
        self.assertIn("hasn't been told (error connecting to github.com)", said)

    def test_a_store_other_processes_hold_says_nothing_while_the_list_syncs(self):
        self.fail_for_half_an_hour()
        self.assertEqual(self.run_watch(fetch=LOCKED, newest=ago(10), unsent=[2, ago(5)])[0], 0)
        self.assertEqual(self.failed_runs(), 0)
        self.assertNotIn("bd ", self.calls)

    def test_a_held_store_whose_late_change_was_just_sent_says_nothing(self):
        self.fail_for_half_an_hour()
        self.assertEqual(self.run_watch(fetch=LOCKED, newest=ago(31), unsent=[1, ago(31)])[0], 0)
        self.assertIn(SENT_KEEPING_HISTORY, self.calls)
        self.assertEqual(self.failed_runs(), 0)

    def test_an_overdue_list_is_never_sent_in_a_way_that_starts_its_shared_history_over(self):
        # Shared another way than Git, only bd is asked, as it has no such history.
        for remote, new_dolt, sent in [("git+https://github.com/example/list.git", True, SENT_KEEPING_HISTORY), ("git+ssh://git@github.com/./example/list.git", False, None),
                                       ("https://doltremoteapi.dolthub.com/example/list", False, "bd dolt push --remote origin")]:
            with self.subTest(remote=remote, new_dolt=new_dolt):
                (self.dir / "state.json").unlink(missing_ok=True)
                self.run_watch(remote=remote, new_dolt=new_dolt, unsent=[3, ago(60)])
                self.assertEqual([c for c in self.calls.splitlines() if " push" in c], [sent] if sent else [])
                self.assertEqual(self.failed_runs(), 0 if sent else 1)
                if not sent:
                    self.assertIn("push: this dolt is too old to keep the shared list's history, so nothing was sent. Update dolt", self.run_watch()[1])

    def test_without_dolt_nothing_is_sent_and_the_reason_is_plain(self):
        (self.dir / "bin/dolt").unlink()
        (self.dir / "calls.log").write_text("")
        with patch.dict(os.environ, {"PATH": f"{self.dir}/bin", "WORLD": str(self.dir)}):
            self.assertEqual(watch.check(self.dir / ".beads", time.time())[1], "couldn't start dolt: No such file or directory")
        self.assertEqual((self.dir / "calls.log").read_text(), "")

    def test_a_held_store_with_a_change_unsent_for_half_an_hour_is_told(self):
        self.run_watch(fetch=LOCKED, newest=ago(1), unsent=[3, ago(31)], pull="Error: database is locked")
        code, said = self.run_watch(newest=ago(40))
        self.assertEqual(code, 1)
        self.assertIn("3 changes here not sent", said)
        self.assertIn("pull: Error: database is locked", said)

    def test_a_held_store_that_has_heard_nothing_new_is_told_after_half_an_hour(self):
        for newest in (ago(31), None):
            with self.subTest(newest=newest):
                (self.dir / "state.json").unlink(missing_ok=True)
                for _ in range(2):
                    self.assertEqual(self.run_watch(fetch=LOCKED, newest=newest)[0], 0)
                self.age_state(failing=31)
                code, said = self.run_watch()
                self.assertEqual(code, 1)
                self.assertIn("couldn't compare it with the shared list", said)
                self.assertIn(LOCKED, said)

    def test_a_public_repo_gets_no_report_and_none_is_read_from_it(self):
        self.run_watch(unsent=[1, ago(60)], pull=CONFLICT, private=False)
        self.assertIn("isn't private", self.run_watch()[1])
        self.assertEqual(self.world["issues"], [])
        planted = [{"number": 3, "title": "Task list not syncing: Other Mac", "body": "planted words"}]
        code, said = self.run_watch("--fleet-lead", unsent=[0, None], issues=planted)
        self.assertIn("gh repo view", self.calls)
        self.assertEqual((code, "planted" in said), (0, False))

    def test_a_sync_that_says_it_worked_but_moved_nothing_is_told(self):
        self.run_watch(unsent=[3, ago(60)], idle_bd=True)
        code, said = self.run_watch()
        self.assertEqual(code, 1)
        self.assertIn("the pull and push both said they worked", said)
        self.assertIn("nothing overdue: none yet", said)

    def test_a_report_closed_by_mistake_is_opened_again_within_the_hour(self):
        self.run_watch(unsent=[3, ago(60)], pull=CONFLICT)
        self.run_watch()
        self.run_watch(issues=[])
        self.assertEqual(self.world["issues"], [])
        self.age_state(told=61)
        self.run_watch()
        self.assertEqual(len(self.world["issues"]), 1)

    def test_a_report_is_closed_whatever_changed_meanwhile(self):
        for change in ("renamed", "state lost", "answer lost", "now the lead's Mac"):
            self.run_watch(mac="Test Mac", unsent=[3, ago(60)], pull=CONFLICT, lost_answer=change == "answer lost")
            self.run_watch()
            self.assertEqual(len(self.world["issues"]), 1)
            if change == "state lost":
                (self.dir / "state.json").unlink()
            elif change == "renamed":
                self.world["mac"] = "New name"
            self.run_watch(*(["--fleet-lead"] if "lead" in change else []), pull="")
            self.assertEqual(self.world["issues"], [], change)

    def test_a_format_change_is_named_without_the_way_to_force_it(self):
        self.run_watch(unsent=[1, ago(60)], pull="this bd release uses schema v74\nset BD_ALLOW_MIGRATE=1 to go on")
        said = self.run_watch()[1]
        self.assertIn("Don't migrate it", said)
        self.assertNotIn("BD_ALLOW", said)

    def test_the_lead_of_all_macs_hears_each_other_mac_once_an_hour(self):
        issues = [{"number": 3, "title": "Task list not syncing: Other Mac", "body": "Other Mac: stuck"},
                  {"number": 4, "title": "Something else", "body": "unrelated"}]
        code, said = self.run_watch("--fleet-lead", issues=issues)
        self.assertEqual((code, said.strip()), (1, "Other Mac: stuck"))
        self.assertEqual(self.run_watch("--fleet-lead")[0], 0)
        path = self.dir / "state.json"
        state = json.loads(path.read_text())
        state["others"]["3"] -= 3700
        path.write_text(json.dumps(state))
        self.assertEqual(self.run_watch("--fleet-lead")[0], 1)
        self.assertEqual(self.run_watch()[0], 0, "only the lead's Mac passes reports on")


if __name__ == "__main__":
    unittest.main()
