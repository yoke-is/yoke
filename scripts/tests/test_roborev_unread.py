"""Tests scripts/roborev-unread.py against made-up commits and a stand-in roborev: no real review is asked for."""
import http.server
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import unittest
import urllib.parse

ROOT = Path(__file__).parents[2]
SCRIPT = ROOT / "scripts/roborev-unread.py"


class Unread(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.repo = self.root / "repo"
        self.repo.mkdir()
        self.jobs, self.sent, self.busy, self.late = {}, [], 0, False
        case = self

        class Roborev(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def answer(self, code, body):
                self.send_response(code)
                self.end_headers()
                self.wfile.write(json.dumps(body).encode())

            def do_GET(self):
                if case.busy:
                    case.busy -= 1
                    return self.answer(503, {})
                query = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
                rows = list(case.jobs.values())
                rows = [j for j in rows if str(j["id"]) in query["id"]] if "id" in query else [j for j in rows if j["git_ref"] in query["git_ref"]]
                self.answer(200, {"jobs": rows or None})

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                case.sent.append(body)
                case.job(900 + len(case.sent), body["git_ref"], "queued", source="review_prompt")
                # Busy, roborev can make the job and still answer too late.
                self.answer(504 if case.late else 201, {"id": 900 + len(case.sent)})

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Roborev)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        runtime = self.root / "data/runtime"
        runtime.mkdir(parents=True)
        (runtime / "daemon.1.json").write_text(json.dumps({"pid": 2 ** 30, "address": "127.0.0.1:1"}))  # one that has stopped
        (runtime / "daemon.2.json").write_text(json.dumps({"pid": os.getpid(), "address": "127.0.0.1:%d" % server.server_port}))
        self.excludes("**/*.md,**/*.markdown")
        self.git("init", "-q", "-b", "main")
        self.commit("start", {"AGENTS.md": "one\ntwo\nthree\n", "docs/a.md": "a\n", "app.ts": "1\n2\n3\n"})

    def excludes(self, patterns, repo=None):
        """roborev 0.79.0 answers with the repo's list when it has one, else the Mac's; --global gives the Mac's, or fails when it has none."""
        program = self.root / "roborev"
        program.write_text(f"""#!/bin/sh
case "$*" in
  *--global*) [ -n '{patterns}' ] || exit 1; echo '{patterns}' ;;
  *) echo '{patterns if repo is None else repo}' ;;
esac
""")
        program.chmod(0o755)

    def git(self, *args, ok=True):
        env = {**os.environ, "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_CONFIG_SYSTEM": "/dev/null", "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@example.com", "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@example.com"}
        got = subprocess.run(["git", *args], cwd=self.repo, env=env, capture_output=True, text=True)
        self.assertTrue(got.returncode == 0 or not ok, got.stderr)
        return got.stdout.strip()

    def commit(self, subject, files):
        for name, text in files.items():
            (self.repo / name).parent.mkdir(parents=True, exist_ok=True)
            (self.repo / name).write_text(text)
        self.git("add", "-A")
        self.git("commit", "-qm", subject)
        return self.git("rev-parse", "HEAD")

    def merge(self, ours, theirs, settled):
        """A merge of two branches that change the same files, settled as given."""
        self.git("checkout", "-qb", "other")
        self.commit("theirs", theirs)
        self.git("checkout", "-q", "main")
        self.commit("ours", ours)
        self.git("merge", "other", ok=False)
        return self.commit("Merge other", settled) if settled else self.git("rev-parse", "HEAD")

    def job(self, number, ref, status, **more):
        self.jobs[number] = {"id": number, "git_ref": ref, "status": status, "job_type": "range" if ".." in ref else "review", "repo_path": str(self.repo), "branch": "main", **more}

    def after(self, ref, status="skipped", code=0, **more):
        """What is sent once a review of ref ends."""
        before = len(self.sent)
        self.job(1, ref, status, **more)
        # From standard input, as roborev's hook runs it.
        got = subprocess.run([sys.executable, "-I", "-", "1"], input=SCRIPT.read_text(), cwd=self.repo, capture_output=True, text=True, timeout=60,
                             env={**os.environ, "GIT_CONFIG_GLOBAL": "/dev/null", "ROBOREV_DATA_DIR": str(self.root / "data"), "ROBOREV": str(self.root / "roborev"), "ROBOREV_UNREAD_WAIT": "0"})
        self.assertEqual(got.returncode, code, got.stdout + got.stderr)
        return self.sent[before:]

    def test_a_skipped_change_to_markdown_is_sent(self):
        ref = self.commit("rule", {"AGENTS.md": "one\ntwo\nnew rule\n", "docs/a.md": "b\n"})
        [body] = self.after(ref)
        self.assertEqual((body["git_ref"], body["branch"], body["repo_path"], body["review_settings"], body["min_severity"]), (ref, "main", str(self.repo), {}, "medium"))
        self.assertIn("+new rule", body["review_prompt"])
        self.assertIn("docs/a.md", body["review_prompt"])

    def test_beside_code_only_instructions_to_agents_are_sent(self):
        [body] = self.after(self.commit("both", {"AGENTS.md": "one\n", "docs/a.md": "b\n", "app.ts": "4\n"}), "done")
        self.assertIn("AGENTS.md", body["review_prompt"])
        self.assertNotIn("docs/a.md", body["review_prompt"])
        self.assertNotIn("app.ts", body["review_prompt"])
        self.assertEqual(self.after(self.commit("docs", {"docs/a.md": "c\n", "app.ts": "5\n"}), "done"), [])

    def test_a_conflict_settled_by_keeping_one_side_is_sent(self):
        for name, ours, theirs in (("app.ts", "1\nours\n3\n", "1\ntheirs\n3\n"), ("AGENTS.md", "one\nours\nthree\n", "one\ntheirs\nthree\n")):
            with self.subTest(name):
                self.setUp()
                ref = self.merge({name: ours}, {name: theirs}, {name: ours})
                self.assertEqual(self.git("show", "--format=", ref), "")  # what roborev reads
                [body] = self.after(ref)
                self.assertIn("-theirs", body["review_prompt"])
                self.assertIn(name, body["review_prompt"])

    def test_a_reviewed_merge_sends_how_every_conflict_was_settled(self):
        lines = [str(n) + "\n" for n in range(1, 30)]

        def text(second, late):
            return "".join(["1\n", second, *lines[2:27], late, "29\n"])

        self.commit("long", {"long.ts": "".join(lines)})
        # Theirs also changes a later line, with no conflict, so `git show` names the file and still leaves the lost line out.
        ref = self.merge({"long.ts": text("ours\n", "28\n"), "AGENTS.md": "one\nours\nthree\n"}, {"long.ts": text("theirs\n", "late\n"), "AGENTS.md": "one\ntheirs\nthree\n"},
                         {"long.ts": text("ours\n", "late\n"), "AGENTS.md": "one\nboth\nthree\n"})
        self.assertIn("long.ts", self.git("show", "--format=", "--name-only", ref))
        self.assertNotIn("theirs", self.git("show", "--format=", ref, "--", "long.ts"))
        [body] = self.after(ref, "done")
        self.assertIn("Files: AGENTS.md, long.ts\n", body["review_prompt"])
        self.assertEqual(body["review_prompt"].count("\n-theirs"), 2)

    def test_nothing_is_sent_when_nothing_was_left_out(self):
        self.assertEqual(self.after(self.commit("code", {"app.ts": "9\n"}), "done"), [])
        self.assertEqual(self.after(self.merge({"c.ts": "c\n"}, {"AGENTS.md": "one\n"}, {})), [])  # a merge with no conflict
        self.git("commit", "-q", "--allow-empty", "-m", "empty")
        self.assertEqual(self.after(self.git("rev-parse", "HEAD")), [])

    def test_any_exclusion_that_hides_the_markdown_counts(self):
        for pattern, name in (("AGENTS.md", "AGENTS.md"), ("AGENTS.md", "web/AGENTS.md"), ("/docs/", "docs/AGENTS.md"), ("**/*.markdown", ".claude/rules.markdown")):
            with self.subTest(pattern=pattern, name=name):
                self.setUp()
                self.excludes("vendor/," + pattern)
                [body] = self.after(self.commit("rule", {name: "new rule\n"}))
                self.assertIn(f"Files: {name}\n", body["review_prompt"])
                [body] = self.after(self.commit("both", {name: "newer rule\n", "app.ts": "5\n"}), "done")
                self.assertIn(f"Files: {name}\n", body["review_prompt"])

    def test_the_macs_exclusions_still_count_when_the_repo_has_its_own(self):
        self.excludes("**/*.md", repo="vendor/")
        self.assertEqual(len(self.after(self.commit("both", {"AGENTS.md": "one\n", "app.ts": "5\n"}), "done")), 1)
        self.excludes("", repo="**/*.md")
        self.assertEqual(len(self.after(self.commit("again", {"AGENTS.md": "two\n", "app.ts": "6\n"}), "done")), 1)

    def test_a_skipped_commit_sends_its_markdown_whatever_the_patterns_say(self):
        for patterns in ("vendor/", ""):
            self.excludes(patterns)
            self.assertEqual(len(self.after(self.commit("rule", {"AGENTS.md": f"rule {patterns}\n"}))), 1)

    def test_where_markdown_is_not_excluded_it_was_read_already(self):
        self.excludes("vendor/")
        self.assertEqual(self.after(self.commit("rule", {"AGENTS.md": "one\n"}), "done"), [])

    def test_settings_it_cannot_read_are_a_failure_not_nothing_left_out(self):
        ref = self.commit("rule", {"AGENTS.md": "one\n"})
        (self.root / "roborev").write_text("#!/bin/sh\necho 'bad config' >&2\nexit 1\n")
        self.assertEqual(self.after(ref, code=1), [])

    def test_a_range_is_read_commit_by_commit(self):
        base = self.git("rev-parse", "HEAD")
        first = self.commit("first", {"AGENTS.md": "first\n"})
        last = self.commit("last", {"docs/a.md": "last\n"})
        [body] = self.after(f"{base}..{last}")
        self.assertEqual(body["git_ref"], f"{base}..{last}")
        self.assertIn(f"Commit {first}: first", body["review_prompt"])
        self.assertIn(f"Commit {last}: last", body["review_prompt"])

    def test_it_is_sent_once_and_never_about_its_own_review(self):
        ref = self.commit("rule", {"AGENTS.md": "one\n"})
        self.assertEqual(len(self.after(ref)), 1)
        self.assertEqual(self.after(ref), [])
        self.jobs[901]["status"] = "failed"
        self.assertEqual(len(self.after(ref)), 1)
        self.jobs.clear()
        for more in ({"source": "review_prompt"}, {"review_type": "security"}, {"job_type": "task"}):
            self.assertEqual(self.after(ref, "done", **more), [])
        self.assertEqual(self.after(ref, "failed"), [])

    def test_a_busy_roborev_is_asked_again_but_not_twice_for_one_job(self):
        ref = self.commit("rule", {"AGENTS.md": "one\n"})
        self.busy, self.late = 3, True
        self.assertEqual(len(self.after(ref)), 1)
        self.busy = 10 ** 6
        self.assertEqual(self.after(ref, code=1), [])

    def test_a_very_large_diff_is_cut_and_says_how_to_read_the_rest(self):
        ref = self.commit("large", {"AGENTS.md": "x" * 99 + "\n" + "line of text\n" * 40_000})
        [body] = self.after(ref)
        self.assertLess(len(body["review_prompt"]), 310_000)
        self.assertIn(f"`git show --format= {ref} -- FILE` prints the rest", body["review_prompt"])

    def test_the_settings_file_is_never_tracked(self):
        # Tracked, it would stop the worktrees from using the main folder's, and a branch could choose what runs.
        tracked = subprocess.run(["git", "ls-files", ".roborev.toml"], cwd=ROOT, capture_output=True, text=True, check=True).stdout
        self.assertEqual(tracked, "")


if __name__ == "__main__":
    unittest.main()
