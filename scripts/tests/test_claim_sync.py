"""Run the generated claim command against two real, isolated local trackers."""
import json
import errno
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time
import unittest

ROOT = Path(__file__).resolve().parents[2]
SOURCE = ROOT / "src-tauri/src"


@unittest.skipUnless(all(shutil.which(tool) for tool in ("bd", "dolt", "jq", "rustc")), "needs bd, dolt, jq and rustc")
class ClaimSync(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.build = tempfile.TemporaryDirectory(prefix="claim-command-")
        folder = Path(cls.build.name)
        source = (SOURCE / "preamble.rs").read_text()
        source = source[source.index("pub const WORK_ORDER:"):source.index("const GUIDELINES:")]
        source = source.replace('include_str!("claim_sync.sh")', json.dumps((SOURCE / "claim_sync.sh").read_text()) if (SOURCE / "claim_sync.sh").exists() else '""')
        picture = next(line for line in (SOURCE / "progress_pictures.rs").read_text().splitlines() if line.startswith("pub const STEP:"))
        reserved = (SOURCE / "reserved.rs").read_text()
        reserved = reserved[reserved.index("pub const LIST:"):].split(";\n", 1)[0] + ";\n"
        source = reserved.replace("pub const LIST:", "const RESERVED:", 1) + source
        source = "mod progress_pictures { " + picture + " }\n" + source
        (folder / "command.rs").write_text(source + '\nfn main() { print!("{}", pull_next()); }\n')
        subprocess.run(["rustc", "--edition=2021", str(folder / "command.rs"), "-o", str(folder / "command")], check=True, timeout=60)
        cls.command = subprocess.check_output([str(folder / "command")], text=True)

    @classmethod
    def tearDownClass(cls):
        cls.build.cleanup()

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="claim-trackers-")
        self.addCleanup(self.clean_fixture)
        self.root = Path(self.temp.name)
        for name in ("home", "a", "b", "remote"):
            (self.root / name).mkdir()
        self.env = {"PATH": os.environ["PATH"], "HOME": str(self.root / "home"), "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_CONFIG_NOSYSTEM": "1", "KITCHEN_AGENT": "nova", "KITCHEN_NAME": "test", "YOKE_SYNC_S": "30", "YOKE_ROOM_WAIT_S": "0"}
        self.run_at("home", "dolt", "config", "--global", "--add", "user.name", "test")
        self.run_at("home", "dolt", "config", "--global", "--add", "user.email", "test@example.invalid")
        self.remote = (self.root / "remote").as_uri()
        self.run_at("a", "git", "init", "-q")
        self.run_at("a", "bd", "init", "--prefix", "rx", "--quiet")
        self.run_at("a", "bd", "dolt", "remote", "add", "origin", self.remote)
        self.ids = [json.loads(self.run_at("a", "bd", "create", "--title", title, "--type", "task", "--priority", str(i + 1), "--json"))["id"] for i, title in enumerate(("Contested", "Spare"))]
        self.sql("a", "create table extras (id int primary key, value int); insert into extras values (1, 0); call dolt_add('-A'); call dolt_commit('-m', 'fixture table')")
        self.run_at("a", "bd", "dolt", "push", "--remote", "origin")
        self.run_at("b", "git", "init", "-q")
        self.run_at("b", "bd", "init", "--prefix", "rx", "--quiet", "--remote", self.remote)
        helper = SOURCE / "claim_sync.sh"
        if helper.exists():
            installed = self.root / "home/.yoke/keep-busy"
            installed.mkdir(parents=True)
            shutil.copyfile(helper, installed / "settle-claims.sh")

    def run_at(self, folder, *args):
        result = subprocess.run(args, cwd=self.root / folder, env=self.env, text=True, capture_output=True, timeout=60)
        self.assertEqual(result.returncode, 0, f"{args}: {result.stdout}\n{result.stderr}")
        return result.stdout

    def clean_fixture(self):
        # A CLI's per-home event files can appear while the directory is being removed.
        for attempt in range(5):
            try:
                self.temp.cleanup()
                return
            except OSError as error:
                if error.errno != errno.ENOTEMPTY or attempt == 4:
                    raise
                time.sleep(0.1)

    def sql(self, folder, query):
        base = self.root / folder / ".beads"
        database = json.loads((base / "metadata.json").read_text())["dolt_database"]
        result = subprocess.run(["dolt", "sql", "-r", "json", "-q", query], cwd=base / "embeddeddolt" / database, env=self.env, text=True, capture_output=True, timeout=60)
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout) if query.lower().startswith("select ") else result.stdout

    def pull(self, wrapper=""):
        stubs = '''sysctl() { echo 80; }
top() { for n in 1 2 3; do echo 'CPU usage: 5.0% user, 5.0% sys, 90.0% idle'; done; }
df() { echo 'Filesystem 1024-blocks Used Available Capacity Mounted on'; echo '/dev/test 1 1 104857600 84% /'; }
kitchen() { printf '<%s>' "$@"; echo; }
'''
        result = subprocess.run(["/bin/sh"], input=stubs + wrapper + "\n" + self.command, cwd=self.root / "a", env=self.env, text=True, capture_output=True, timeout=180)
        return result.returncode, result.stdout + result.stderr

    def owners(self):
        answer = []
        for folder in ("a", "b"):
            self.run_at(folder, "bd", "dolt", "pull", "--remote", "origin")
            rows = []
            for task in self.ids:
                row = json.loads(self.run_at(folder, "bd", "show", task, "--json"))
                rows.append((row[0] if isinstance(row, list) else row).get("assignee", ""))
            answer.append(rows)
        return answer

    def test_existing_claim_conflict_keeps_earlier_and_both_comments(self):
        task = self.ids[0]
        self.run_at("b", "bd", "--actor", "wren", "update", task, "--claim")
        self.run_at("b", "bd", "comments", "add", task, "remote comment")
        self.run_at("b", "bd", "dolt", "push", "--remote", "origin")
        self.run_at("a", "bd", "--actor", "nova", "update", task, "--claim")
        self.run_at("a", "bd", "comments", "add", task, "local comment")
        code, out = self.pull()
        self.assertEqual(code, 0, out)
        self.assertIn(f"Claimed {self.ids[1]}", out)
        self.assertEqual(out.count("<ticket>"), 1, out)
        self.assertEqual(self.owners(), [["wren", "nova"], ["wren", "nova"]])
        comments = json.loads(self.run_at("a", "bd", "comments", task, "--json"))
        self.assertEqual({c["text"] for c in comments}, {"local comment", "remote comment"})

    def test_other_table_conflict_leaves_main_unchanged(self):
        self.sql("a", "update extras set value=1; call dolt_add('-A'); call dolt_commit('-m','local edit')")
        self.sql("b", "update extras set value=2; call dolt_add('-A'); call dolt_commit('-m','remote edit')")
        self.run_at("b", "bd", "dolt", "push", "--remote", "origin")
        before = self.sql("a", "select hashof('main') as head")
        code, out = self.pull()
        self.assertEqual(code, 2, out)
        self.assertNotIn("<ticket>", out)
        self.assertIn("extras", out)
        self.assertEqual(self.sql("a", "select hashof('main') as head"), before)

    def test_refused_push_queues_nothing_and_undoes_claim(self):
        code, out = self.pull('bd() { if [ "$1 $2" = "dolt push" ]; then echo "push refused" >&2; return 1; fi; command bd "$@"; }\n')
        self.assertEqual(code, 2, out)
        self.assertNotIn("<ticket>", out)
        self.assertEqual(self.owners(), [["", ""], ["", ""]])
        self.assertIn("Run this again", out)

    def test_second_push_queues_once_and_both_copies_agree(self):
        code, out = self.pull('bd() { if [ "$1 $2" = "dolt push" ] && [ ! -e "$HOME/refused" ]; then touch "$HOME/refused"; echo "push refused" >&2; return 1; fi; command bd "$@"; }\n')
        self.assertEqual(code, 0, out)
        self.assertEqual(out.count("<ticket>"), 1, out)
        self.assertEqual(self.owners(), [["nova", ""], ["nova", ""]])

    def test_a_push_with_its_answer_lost_is_confirmed_on_the_remote(self):
        claims = self.root / "home/.yoke/claims"
        claims.mkdir(parents=True)
        (claims / "test").write_text("o'neil-\n\n")
        # A subshell prevents /bin/sh from execing the delegated command and skipping
        # the simulated lost acknowledgement in a background function.
        wrapper = '''bd() { if [ "$1 $2" = "dolt push" ]; then (command bd "$@") || return; echo "answer lost" >&2; return 1; fi; command bd "$@"; }
dolt() { case "$*" in *"SELECT count(*)"*) printf '%s\\n' "$*" >> "$HOME/confirmation-query";; esac; command dolt "$@"; }
'''
        code, out = self.pull(wrapper)
        self.assertEqual(code, 0, out)
        self.assertEqual(out.count("<ticket>"), 1, out)
        self.assertTrue((self.root / "home/confirmation-query").exists(), "the remote confirmation query must run")
        self.assertEqual(self.owners(), [["o'neil-nova", ""], ["o'neil-nova", ""]])

    def test_a_close_wins_over_a_conflicting_claim(self):
        self.run_at("b", "bd", "close", self.ids[0])
        self.run_at("b", "bd", "dolt", "push", "--remote", "origin")
        self.run_at("a", "bd", "--actor", "nova", "update", self.ids[0], "--claim")
        code, out = self.pull()
        self.assertEqual(code, 0, out)
        self.assertIn(f"Claimed {self.ids[1]}", out)
        row = json.loads(self.run_at("a", "bd", "show", self.ids[0], "--json"))
        self.assertEqual((row[0] if isinstance(row, list) else row)["status"], "closed")

    def test_an_earlier_owner_found_after_push_gets_no_duplicate_ticket(self):
        self.run_at("b", "bd", "--actor", "wren", "update", self.ids[0], "--claim")
        self.run_at("b", "bd", "dolt", "push", "--remote", "origin")
        # The first pull predates the other push; its first push reports success before
        # that competing write is visible, so only the confirmation pull discovers it.
        wrapper = '''bd() {
  if [ "$1 $2" = "dolt pull" ] && [ ! -e "$HOME/pulled" ]; then touch "$HOME/pulled"; return 0; fi
  if [ "$1 $2" = "dolt push" ] && [ ! -e "$HOME/pushed" ]; then touch "$HOME/pushed"; return 0; fi
  command bd "$@"
}
'''
        code, out = self.pull(wrapper)
        self.assertEqual(code, 0, out)
        self.assertIn(f"Claimed {self.ids[1]}", out)
        self.assertEqual(out.count("<ticket>"), 1, out)
        self.assertEqual(self.owners(), [["wren", "nova"], ["wren", "nova"]])

    def test_confirmation_pull_failure_uses_the_remote_claim(self):
        wrapper = '''bd() {
  if [ "$1 $2" = "dolt push" ]; then (command bd "$@") || return; touch "$HOME/sent"; return 0; fi
  if [ "$1 $2" = "dolt pull" ] && [ -e "$HOME/sent" ]; then echo 'pull unavailable' >&2; return 1; fi
  command bd "$@"
}
'''
        code, out = self.pull(wrapper)
        self.assertTrue((self.root / "home/sent").exists(), "claim push must have succeeded")
        self.assertEqual(code, 0, out)
        self.assertEqual(out.count("<ticket>"), 1, out)
        self.assertEqual(self.owners(), [["nova", ""], ["nova", ""]])

    def test_confirmation_show_failure_uses_the_remote_claim(self):
        code, out = self.pull('bd() { if [ "$1" = show ]; then echo "show unavailable" >&2; return 1; fi; command bd "$@"; }\n')
        self.assertEqual(code, 0, out)
        self.assertEqual(out.count("<ticket>"), 1, out)
        self.assertEqual(self.owners(), [["nova", ""], ["nova", ""]])

    def test_refused_push_without_dolt_releases_through_bd(self):
        tools = self.root / "tools"
        tools.mkdir()
        for name in ("bd", "jq"):
            (tools / name).symlink_to(shutil.which(name))
        self.env["PATH"] = f"{tools}:/usr/bin:/bin:/usr/sbin:/sbin"
        self.assertIsNone(shutil.which("dolt", path=self.env["PATH"]))
        code, out = self.pull('bd() { if [ "$1 $2" = "dolt push" ]; then echo "push refused" >&2; return 1; fi; command bd "$@"; }\n')
        self.assertEqual(code, 2, out)
        self.assertNotIn("<ticket>", out)
        self.assertEqual(self.owners(), [["", ""], ["", ""]])

    def test_a_persons_blocked_or_deferred_status_is_not_discarded(self):
        self.run_at("a", "bd", "--actor", "nova", "update", self.ids[0], "--claim")
        before = self.sql("a", "select hashof('main') as head")
        for status in ("blocked", "deferred"):
            with self.subTest(status=status):
                self.run_at("b", "bd", "update", self.ids[0], "--status", status)
                self.run_at("b", "bd", "dolt", "push", "--remote", "origin")
                code, out = self.pull()
                self.assertEqual(code, 2, out)
                self.assertNotIn("<ticket>", out)
                self.assertIn("status", out)
                self.assertEqual(self.sql("a", "select hashof('main') as head"), before)
                row = json.loads(self.run_at("b", "bd", "show", self.ids[0], "--json"))
                self.assertEqual((row[0] if isinstance(row, list) else row)["status"], status)


    def test_a_new_defer_merges_with_an_unrelated_title_edit(self):
        task = self.ids[0]
        self.run_at("a", "bd", "update", task, "--title", "Local title")
        self.run_at("b", "bd", "update", task, "--status", "deferred")
        self.run_at("b", "bd", "dolt", "push", "--remote", "origin")
        code, out = self.pull()
        self.assertEqual(code, 0, out)
        row = json.loads(self.run_at("a", "bd", "show", task, "--json"))
        row = row[0] if isinstance(row, list) else row
        self.assertEqual((row["status"], row["title"]), ("deferred", "Local title"))

    def test_a_reopen_merges_with_an_unrelated_title_edit(self):
        task = self.ids[0]
        self.run_at("a", "bd", "update", task, "--status", "deferred")
        self.run_at("a", "bd", "dolt", "push", "--remote", "origin")
        self.run_at("b", "bd", "dolt", "pull", "--remote", "origin")
        self.run_at("a", "bd", "update", task, "--title", "Local title")
        self.run_at("b", "bd", "update", task, "--status", "open")
        self.run_at("b", "bd", "dolt", "push", "--remote", "origin")
        code, out = self.pull()
        self.assertEqual(code, 0, out)
        self.assertIn(f"Claimed {task}", out)
        row = json.loads(self.run_at("a", "bd", "show", task, "--json"))
        row = row[0] if isinstance(row, list) else row
        self.assertEqual((row["status"], row["title"]), ("in_progress", "Local title"))

    def test_deferred_field_edits_merge_without_changing_the_status(self):
        task = self.ids[0]
        self.run_at("a", "bd", "update", task, "--status", "deferred")
        self.run_at("a", "bd", "dolt", "push", "--remote", "origin")
        self.run_at("b", "bd", "dolt", "pull", "--remote", "origin")
        self.run_at("a", "bd", "update", task, "--title", "Local title")
        self.run_at("b", "bd", "update", task, "--priority", "3")
        self.run_at("b", "bd", "dolt", "push", "--remote", "origin")
        code, out = self.pull()
        self.assertEqual(code, 0, out)
        self.assertEqual(out.count("<ticket>"), 1, out)
        row = json.loads(self.run_at("a", "bd", "show", task, "--json"))
        row = row[0] if isinstance(row, list) else row
        self.assertEqual((row["status"], row["title"], row["priority"]), ("deferred", "Local title", 3))

    def test_a_close_wins_from_a_blocked_base(self):
        task = self.ids[0]
        self.run_at("a", "bd", "update", task, "--status", "blocked")
        self.run_at("a", "bd", "dolt", "push", "--remote", "origin")
        self.run_at("b", "bd", "dolt", "pull", "--remote", "origin")
        self.run_at("a", "bd", "update", task, "--title", "Local title")
        self.run_at("b", "bd", "close", task)
        self.run_at("b", "bd", "dolt", "push", "--remote", "origin")
        code, out = self.pull()
        self.assertEqual(code, 0, out)
        row = json.loads(self.run_at("a", "bd", "show", task, "--json"))
        self.assertEqual((row[0] if isinstance(row, list) else row)["status"], "closed")

    def test_no_dolt_network_outage_releases_the_local_claim(self):
        tools = self.root / "tools"
        tools.mkdir()
        for name in ("bd", "jq"):
            (tools / name).symlink_to(shutil.which(name))
        self.env["PATH"] = f"{tools}:/usr/bin:/bin:/usr/sbin:/sbin"
        self.assertIsNone(shutil.which("dolt", path=self.env["PATH"]))
        code, out = self.pull('''bd() {
  if [ "$1 $2" = "dolt pull" ] && [ ! -e "$HOME/pulled" ]; then (command bd "$@") || return; touch "$HOME/pulled"; return 0; fi
  case "$1 $2" in "dolt push"|"dolt pull") echo "network unavailable" >&2; return 1;; esac
  command bd "$@"
}
''')
        self.assertTrue((self.root / "home/pulled").exists(), "opening pull must succeed")
        self.assertEqual(code, 2, out)
        self.assertNotIn("<ticket>", out)
        self.assertEqual(self.owners(), [["", ""], ["", ""]])

if __name__ == "__main__":
    unittest.main()
