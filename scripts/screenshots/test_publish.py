import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

# Git's checkout-specific variables, cleared for each fixture: read once, not once a test.
LOCAL_ENV_VARS = subprocess.check_output(["git", "rev-parse", "--local-env-vars"], text=True).split()

spec = importlib.util.spec_from_file_location("publish", Path(__file__).with_name("publish.py"))
publisher = importlib.util.module_from_spec(spec)
spec.loader.exec_module(publisher)


class PublishEnvironmentTest(unittest.TestCase):
    def test_publish_fixture_leaves_caller_index_untouched(self):
        with tempfile.TemporaryDirectory() as folder:
            caller_index = Path(folder) / "caller.index"
            result = subprocess.run(
                [sys.executable, "-B", str(Path(__file__).resolve()),
                 "PublishTest.test_first_publish_is_isolated_and_repeat_is_noop"],
                env={**os.environ, "GIT_INDEX_FILE": str(caller_index)},
                capture_output=True, text=True, timeout=30,
            )
            self.assertFalse(caller_index.exists(), result.stderr)
            self.assertEqual(result.returncode, 0, result.stderr)


class PublishTest(unittest.TestCase):
    def setUp(self):
        environment = patch.dict(os.environ)
        environment.start()
        self.addCleanup(environment.stop)
        for name in LOCAL_ENV_VARS:
            os.environ.pop(name, None)
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = Path(self.tmp.name)
        self.repo = root / "app"
        self.remote = root / "remote.git"
        self.images = root / "images"
        self.images.mkdir()
        hooks = root / "hooks"
        hooks.mkdir()
        for repo, options in ((self.remote, ["--bare"]), (self.repo, ["-b", "main"])):
            subprocess.run(["git", "-c", f"core.hooksPath={hooks}", "init", *options, str(repo)],
                           check=True, capture_output=True)
        # Written straight into each repo's config: one `git config` call per setting cost every
        # test seven more git processes, and the suite runs in one test with a fixed time limit.
        # Throwaway commits must not depend on the person's own signing setup (a gpg waiting on a passphrase).
        with open(self.remote / "config", "a") as config:
            config.write(f"[core]\n\thooksPath = {json.dumps(str(hooks), ensure_ascii=False)}\n")
        with open(self.repo / ".git" / "config", "a") as config:
            config.write(
                f"[core]\n\thooksPath = {json.dumps(str(hooks), ensure_ascii=False)}\n"
                "[user]\n\tname = Test\n\temail = test@example.com\n"
                "[commit]\n\tgpgsign = false\n[tag]\n\tgpgsign = false\n"
                f"[remote \"origin\"]\n\turl = {json.dumps(str(self.remote), ensure_ascii=False)}\n"
                "\tfetch = +refs/heads/*:refs/remotes/origin/*\n"
            )
        self.first = self.commit("first")
        self.write_images(self.first)

    def git(self, *args, **kwargs):
        return publisher.git(self.repo, *args, **kwargs)

    def commit(self, words):
        (self.repo / "app.txt").write_text(words)
        self.git("add", "app.txt")
        self.git("commit", "-m", words)
        return self.git("rev-parse", "HEAD")

    def write_images(self, source, names=("chat.png", "demo-memory.png")):
        for name in names:
            (self.images / name).write_bytes(b"mock PNG " + source.encode())
        (self.images / "manifest.json").write_text(json.dumps({"source": source, "dirty": False, "images": [{"file": f} for f in names]}))

    def published(self):
        return self.git("ls-remote", "origin", "refs/heads/app-screenshots").split()[0]

    def test_first_publish_is_isolated_and_repeat_is_noop(self):
        self.assertEqual(publisher.publish(self.repo, self.images), "published")
        head = self.published()
        paths = self.git("ls-tree", "--name-only", head).splitlines()
        self.assertEqual(paths, [".generated-screenshots", "chat.png", "demo-memory.png", "manifest.json"])
        self.assertEqual(self.git("branch", "--show-current"), "main")
        self.assertEqual(self.git("status", "--porcelain"), "")
        self.assertEqual(publisher.publish(self.repo, self.images), "already published")
        self.assertEqual(self.published(), head)

    def test_new_source_advances_and_retires_only_generated_images(self):
        publisher.publish(self.repo, self.images)
        old = self.published()
        second = self.commit("second")
        self.write_images(second, ("chat.png", "board.png"))
        self.assertEqual(publisher.publish(self.repo, self.images), "published")
        new = self.published()
        self.assertEqual(self.git("rev-parse", new + "^"), old)
        self.assertNotIn("demo-memory.png", self.git("ls-tree", "--name-only", new))
        self.assertIn("board.png", self.git("ls-tree", "--name-only", new))

    def test_slow_older_capture_cannot_overwrite_newer_source(self):
        publisher.publish(self.repo, self.images)
        second = self.commit("second")
        self.write_images(second)
        publisher.publish(self.repo, self.images)
        newest = self.published()
        self.git("checkout", "--detach", self.first)
        self.write_images(self.first)
        self.assertEqual(publisher.publish(self.repo, self.images), "superseded by a newer app commit")
        self.assertEqual(self.published(), newest)

    def test_mismatched_source_and_unsafe_names_refused(self):
        self.write_images("a" * 40)
        with self.assertRaisesRegex(ValueError, "checked-out"):
            publisher.publish(self.repo, self.images)
        data = {"source": self.first, "dirty": False, "images": [{"file": "../outside.png"}]}
        (self.images / "manifest.json").write_text(json.dumps(data))
        with self.assertRaisesRegex(ValueError, "flat PNG"):
            publisher.publish(self.repo, self.images)

    def test_dirty_source_cannot_be_published(self):
        (self.repo / "uncommitted.txt").write_text("local edits")
        with self.assertRaisesRegex(ValueError, "clean app checkout"):
            publisher.publish(self.repo, self.images)

    def test_confirmed_concurrent_push_retries_from_the_new_remote_tip(self):
        publisher.publish(self.repo, self.images)
        old = self.published()
        concurrent = self.git("commit-tree", self.git("rev-parse", old + "^{tree}"), "-p", old, input="Concurrent publisher\n")
        self.git("push", "origin", concurrent + ":refs/heads/race-fixture")
        source = self.commit("second")
        self.write_images(source)
        real_git = publisher.git
        moved = False

        def racing_git(repo, *args, **kwargs):
            nonlocal moved
            if args[0] == "push" and not moved:
                moved = True
                real_git(self.remote, "update-ref", "refs/heads/app-screenshots", concurrent, old)
            return real_git(repo, *args, **kwargs)

        with patch.object(publisher, "git", side_effect=racing_git):
            self.assertEqual(publisher.publish(self.repo, self.images), "published")
        self.assertTrue(moved)
        self.assertEqual(self.git("rev-parse", self.published() + "^"), concurrent)

    def test_race_with_a_newer_app_capture_keeps_the_concurrent_images(self):
        publisher.publish(self.repo, self.images)
        old = self.published()
        second = self.commit("second")
        third = self.commit("third")
        tree = Path(self.tmp.name) / "concurrent"
        self.git("worktree", "add", "--detach", str(tree), old)
        data = json.loads((tree / "manifest.json").read_text())
        data["source"] = third
        (tree / "manifest.json").write_text(json.dumps(data))
        publisher.git(tree, "add", "manifest.json")
        publisher.git(tree, "commit", "-m", "Newer app capture")
        concurrent = publisher.git(tree, "rev-parse", "HEAD")
        self.git("worktree", "remove", str(tree))
        self.git("push", "origin", concurrent + ":refs/heads/race-fixture")
        self.git("checkout", "--detach", second)
        self.write_images(second)
        real_git = publisher.git
        moved = False

        def racing_git(repo, *args, **kwargs):
            nonlocal moved
            if args[0] == "push" and not moved:
                moved = True
                real_git(self.remote, "update-ref", "refs/heads/app-screenshots", concurrent, old)
            return real_git(repo, *args, **kwargs)

        with patch.object(publisher, "git", side_effect=racing_git):
            self.assertEqual(publisher.publish(self.repo, self.images), "superseded by a newer app commit")
        self.assertTrue(moved)
        self.assertEqual(self.published(), concurrent)

    def test_duplicate_names_and_symlinks_refused(self):
        self.write_images(self.first, ("chat.png", "chat.png"))
        with self.assertRaisesRegex(ValueError, "unique flat"):
            publisher.manifest(self.images)
        self.write_images(self.first, ("chat.png",))
        (self.images / "chat.png").unlink()
        (self.images / "chat.png").symlink_to(self.repo / "app.txt")
        with self.assertRaisesRegex(ValueError, "regular generated"):
            publisher.manifest(self.images)

    def test_unrelated_app_history_fails_with_an_explanation(self):
        publisher.publish(self.repo, self.images)
        self.git("checkout", "--orphan", "unrelated")
        other = self.commit("other")
        self.write_images(other)
        with self.assertRaisesRegex(ValueError, "unrelated or unavailable history"):
            publisher.publish(self.repo, self.images)

    def test_existing_unowned_branch_refused(self):
        self.git("push", "origin", "HEAD:refs/heads/app-screenshots")
        with self.assertRaises(subprocess.CalledProcessError):
            publisher.publish(self.repo, self.images)
        self.assertEqual(self.published(), self.first)


if __name__ == "__main__":
    unittest.main()
