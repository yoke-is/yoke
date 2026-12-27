import contextlib
import importlib.util
import io
import copy
import os
import subprocess
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch
from types import SimpleNamespace

spec = importlib.util.spec_from_file_location("cleanup", Path(__file__).resolve().parents[1] / "worktree-cleanup.py")
cleanup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cleanup)


class FakeReader:
    def __init__(self, root, tree):
        self.root, self.tree = root, tree
        self.data = {"worktrees": [tree], "issues": {"yoke-old": {"status": "closed", "issue_type": "task"}},
                     "prs": [{"headRefName": "old", "headRefOid": "1" * 40, "mergedAt": "yesterday"}],
                     "tickets": set(), "paths": []}
        self.on_snapshot = lambda n: None
        self.calls = 0
        self.retired = {}
        self.dirty = False
        self.activity = 0

    def snapshot(self):
        self.calls += 1
        self.on_snapshot(self.calls)
        return copy.deepcopy(self.data)

    def checkout(self, _path):
        return None if self.dirty else self.activity


class CleanupTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name).resolve()
        self.path = self.root / "yoke-old-abcdef12"
        self.path.mkdir()
        (self.path / ".git").write_text("gitdir: unused-test-metadata\n")
        self.tree = {"path": str(self.path), "head": "1" * 40, "branch": "old", "locked": False}
        self.reader = FakeReader(self.root, self.tree)
        self.now = time.time() + 3 * cleanup.DAY
        self.clock = patch.object(cleanup.time, "time", return_value=self.now)
        self.clock_mock = self.clock.start()
        self.artifact = self.path / "node_modules"
        self.artifact.mkdir()
        (self.artifact / "cache").write_text("generated")
        (self.artifact / ".package-lock.json").touch()
        (self.path / "source.ts").write_text("keep this source")

    def tearDown(self):
        self.clock.stop()
        self.tmp.cleanup()

    def actions(self, apply=False):
        return cleanup.clean(self.reader, apply)["items"]

    def test_default_only_reports_and_apply_removes_only_allowed_generated_output(self):
        self.assertEqual(self.actions()[0]["action"], "would-remove")
        self.assertTrue(self.artifact.exists())
        rows = self.actions(True)
        self.assertEqual(rows[0]["action"], "removed")
        self.assertEqual(rows[0]["logical_bytes"], len("generated"))
        self.assertFalse(self.artifact.exists())
        self.assertEqual((self.path / "source.ts").read_text(), "keep this source")
        self.assertTrue((self.path / ".git").exists())

    def test_retired_targets_can_be_removed_while_recent_dependencies_are_preserved(self):
        target = self.path / "src-tauri" / "target"
        target.mkdir(parents=True)
        (target / "binary").write_bytes(b"old executable")
        (target / "CACHEDIR.TAG").touch()
        self.assertEqual({r.get("artifact") for r in self.actions()}, set(cleanup.ARTIFACTS))
        self.now += cleanup.DAY
        self.clock_mock.return_value = self.now
        os.utime(target / "binary", (self.now, self.now))
        os.utime(self.artifact / "cache", (self.now, self.now))
        planned = self.actions()
        self.assertEqual(next(r for r in planned if r.get("artifact") == "node_modules")["action"], "skip")
        rows = self.actions(True)
        target_row = next(r for r in rows if r.get("artifact") == "src-tauri/target")
        deps_row = next(r for r in rows if r.get("artifact") == "node_modules")
        self.assertEqual(target_row["action"], "removed")
        self.assertEqual(deps_row["action"], "skip")
        self.assertFalse(target.exists())
        self.assertTrue(self.artifact.exists())

    def test_a_directory_its_tool_did_not_mark_is_kept_whatever_its_name(self):
        (self.artifact / ".package-lock.json").unlink()
        row = self.actions(True)[0]
        self.assertEqual((row["action"], row["reason"]), ("skip", "no .package-lock.json: not known to be rebuildable"))
        self.assertTrue(self.artifact.exists())

    def test_one_run_removes_no_more_than_its_limit(self):
        target = self.path / "src-tauri" / "target"
        target.mkdir(parents=True)
        (target / "CACHEDIR.TAG").touch()
        rows = cleanup.clean(self.reader, True, most=1)["items"]
        self.assertEqual([r["action"] for r in rows], ["removed", "skip"])
        self.assertEqual(rows[1]["reason"], "this run's limit of 1 is reached")
        self.assertTrue(self.artifact.exists())
        with self.assertRaises(ValueError):
            cleanup.clean(self.reader, True, most=0)

    def test_the_manifest_names_each_removal_before_and_after_and_the_report_measures_the_disk(self):
        manifest = self.root / "manifest.jsonl"
        free = iter((100, 175))
        with patch.object(cleanup.shutil, "disk_usage", side_effect=lambda _: SimpleNamespace(free=next(free))):
            with patch.object(cleanup, "remove_artifact", wraps=cleanup.remove_artifact) as remove:
                remove.side_effect = lambda *a: (self.assertIn('"removing"', manifest.read_text()), cleanup.shutil.rmtree(a[0]))[1]
                report = cleanup.clean(self.reader, True, manifest=manifest)
        self.assertEqual(report["free_bytes"], {"before": 100, "after": 175})
        rows = [cleanup.json.loads(line) for line in manifest.read_text().splitlines()]
        self.assertEqual([r["action"] for r in rows], ["removing", "removed"])
        self.assertEqual({(r["worktree"], r["artifact"], r["head"]) for r in rows}, {(str(self.path), "node_modules", "1" * 40)})

    def test_a_manifest_that_cannot_be_written_refuses_the_run(self):
        with self.assertRaises(OSError):
            cleanup.clean(self.reader, True, manifest=self.root / "missing" / "manifest.jsonl")
        self.assertTrue(self.artifact.exists())
        with patch.object(cleanup, "record", side_effect=OSError("disk full")):
            report = cleanup.clean(self.reader, True, manifest=self.root / "manifest.jsonl")
        self.assertEqual([r["action"] for r in report["items"]], ["skip"])
        self.assertIn("disk full", report["stopped"])
        self.assertTrue(self.artifact.exists())

    def test_a_manifest_lost_after_a_removal_keeps_it_in_the_report_and_stops_the_run(self):
        target = self.path / "src-tauri" / "target"
        target.mkdir(parents=True)
        (target / "CACHEDIR.TAG").touch()
        with patch.object(cleanup, "record", side_effect=[None, OSError("disk full")]):
            report = cleanup.clean(self.reader, True, manifest=self.root / "manifest.jsonl")
        self.assertEqual([(r["artifact"], r["action"]) for r in report["items"]], [("src-tauri/target", "removed")])
        self.assertIn("disk full", report["stopped"])
        self.assertIn("free_bytes", report)
        self.assertTrue(self.artifact.exists())

    def test_applying_from_the_command_line_needs_a_manifest(self):
        with patch.object(cleanup.sys, "argv", ["cleanup", "--root", str(self.root), "--apply"]), \
                patch.object(cleanup, "clean") as clean, contextlib.redirect_stderr(io.StringIO()):
            with self.assertRaises(SystemExit):
                cleanup.main()
        clean.assert_not_called()

    def test_a_stopped_run_exits_non_zero(self):
        for report, code in (({"items": [], "stopped": "disk full"}, 1), ({"items": []}, 0)):
            with patch.object(cleanup.sys, "argv", ["cleanup", "--root", str(self.root)]), \
                    patch.object(cleanup, "Reader"), patch.object(cleanup, "clean", return_value=report), \
                    contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(cleanup.main(), code)

    def test_a_folder_or_link_swapped_in_during_the_claim_gets_no_marker(self):
        outside = self.root / "outside"
        outside.mkdir()
        rename = os.rename
        for link in (False, True):
            with self.subTest(link=link):
                expected = cleanup.artifact_info(self.artifact)["inode"]
                aside = self.root / f"aside-{link}"
                def swap(source, target):
                    rename(source, target)
                    if source == self.artifact.name:
                        # The original lives on, so what replaces it can't reuse its inode.
                        rename(target, aside)
                        os.symlink(outside, target) if link else os.mkdir(target)
                with patch.object(cleanup.os, "rename", side_effect=swap):
                    with self.assertRaisesRegex(ValueError, "replaced during claim"):
                        cleanup.remove_artifact(self.artifact, expected, lambda _: True, ".package-lock.json")
                self.assertEqual(self.artifact.is_symlink(), link)
                self.assertEqual(list(self.artifact.iterdir()), [])
                self.assertEqual(list(outside.iterdir()), [])
                self.assertEqual((aside / "cache").read_text(), "generated")
                if not link:
                    self.artifact.rmdir()
                    self.artifact.mkdir()
                    (self.artifact / "cache").write_text("generated")

    def test_a_target_without_its_marker_or_with_a_linked_one_is_kept(self):
        target = self.path / "src-tauri" / "target"
        target.mkdir(parents=True)
        for link in (False, True):
            if link:
                (target / "CACHEDIR.TAG").symlink_to(self.path / "source.ts")
            row = next(r for r in self.actions(True) if r.get("artifact") == "src-tauri/target")
            self.assertEqual(row["action"], "skip")
            self.assertTrue(target.exists())

    def test_live_cwd_or_executable_or_open_file_protects_the_entire_worktree(self):
        for suffix in ("", "/src-tauri/target/debug/yoke", "/source.ts", "/node_modules/cache"):
            with self.subTest(suffix=suffix):
                self.reader.data["paths"] = [str(self.path) + suffix]
                self.assertIn("live process", self.actions(True)[0]["reason"])
                self.assertTrue(self.artifact.exists())
        self.reader.data["paths"] = [str(self.path) + "-other/source.ts"]
        self.assertEqual(self.actions()[0]["action"], "would-remove", "path prefixes are not containment")

    def test_active_ticket_blocked_claim_unknown_owner_dirty_tree_or_unmerged_head_never_removes(self):
        original = copy.deepcopy(self.reader.data)
        mutations = [
            lambda d: d["tickets"].add("abcdef1234567890"),
            lambda d: d["issues"]["yoke-old"].update(status="blocked"),
            lambda d: d["issues"].clear(),
            lambda d: d["prs"].clear(),
            lambda d: d["prs"][0].update(headRefOid="2" * 40),
            lambda d: d["worktrees"][0].update(locked=True),
            lambda d: d["issues"]["yoke-old"].update(issue_type="epic"),
        ]
        for mutate in mutations:
            with self.subTest(mutation=mutate):
                self.reader.data = copy.deepcopy(original)
                mutate(self.reader.data)
                self.assertEqual(self.actions(True)[0]["action"], "skip")
                self.assertTrue(self.artifact.exists())
        self.reader.data = original
        self.reader.dirty = True
        self.assertEqual(self.actions(True)[0]["reason"], "dirty checkout")
        self.reader.dirty = False
        self.reader.activity = self.now - 60
        self.assertIn("idle window", self.actions(True)[0]["reason"])

    def test_retirement_attestation_only_unlocks_unmapped_ownership_not_a_live_claim(self):
        self.reader.data["issues"] = {}
        self.assertEqual(self.actions(True)[0]["action"], "skip")
        self.reader.retired = {str(self.path): "actual-owner"}
        self.reader.data["issues"]["actual-owner"] = {"status": "closed", "issue_type": "task"}
        self.assertEqual(self.actions()[0]["action"], "would-remove")
        self.reader.data["paths"] = [str(self.path / "source.ts")]
        self.assertEqual(self.actions(True)[0]["action"], "skip")
        self.reader.data["paths"] = []
        self.reader.data["issues"] = {"yoke-old": {"status": "in_progress", "issue_type": "task"}}
        self.assertEqual(self.actions(True)[0]["action"], "skip")
        self.assertTrue(self.artifact.exists())

    def test_bound_legacy_task_must_still_be_closed_and_available(self):
        self.reader.retired = {str(self.path): "actual-owner"}
        for state in ("open", "in_progress", "blocked", None):
            with self.subTest(state=state):
                self.artifact.mkdir(exist_ok=True)
                (self.artifact / "cache").write_text("generated")
                self.reader.data["issues"] = {} if state is None else {"actual-owner": {"status": state, "issue_type": "task"}}
                self.assertEqual(self.actions(True)[0]["action"], "skip")
                self.assertTrue(self.artifact.exists())

    def test_reopened_legacy_owner_before_or_after_claim_preserves_artifact(self):
        self.reader.retired = {str(self.path): "actual-owner"}
        for boundary in (2, 3):
            with self.subTest(boundary=boundary):
                self.artifact.mkdir(exist_ok=True)
                (self.artifact / "cache").write_text("generated")
                self.reader.calls = 0
                self.reader.data["issues"] = {"actual-owner": {"status": "closed", "issue_type": "task"}}
                def reopen(n):
                    if n == boundary:
                        self.reader.data["issues"]["actual-owner"]["status"] = "in_progress"
                self.reader.on_snapshot = reopen
                self.assertEqual(self.actions(True)[0]["action"], "skip")
                self.assertEqual((self.artifact / "cache").read_text(), "generated")
                self.assertFalse(list(self.path.glob(".yoke-cleanup-*")))

    def test_longest_issue_match_prevents_closed_parent_from_hiding_active_task(self):
        child = self.root / "yoke-old-part-abcdef12"
        self.path.rename(child)
        self.path = child
        self.artifact = child / "node_modules"
        self.reader.data["worktrees"][0]["path"] = str(child)
        self.reader.data["issues"]["yoke-old-part"] = {"status": "in_progress", "issue_type": "task"}
        self.assertIn("not a closed", self.actions(True)[0]["reason"])
        self.assertTrue(self.artifact.exists())

    def test_symlink_root_or_parent_never_follows_or_removes_external_data(self):
        outside = self.root / "outside"
        outside.mkdir()
        (outside / "precious").write_text("leave alone")
        (self.artifact / "cache").unlink()
        (self.artifact / ".package-lock.json").unlink()
        self.artifact.rmdir()
        self.artifact.symlink_to(outside, target_is_directory=True)
        self.assertEqual(self.actions(True)[0]["action"], "skip")
        self.assertTrue(self.artifact.is_symlink())
        self.assertTrue((outside / "precious").exists())
        self.artifact.unlink()
        (self.path / "src-tauri").symlink_to(outside, target_is_directory=True)
        (outside / "target").mkdir()
        self.assertEqual(self.actions(True)[0]["action"], "skip")
        self.assertTrue((outside / "target").exists())

    def test_internal_package_symlink_does_not_traverse_or_delete_its_destination(self):
        outside = self.root / "outside"
        outside.mkdir()
        (outside / "precious").write_text("leave alone")
        (self.artifact / "link").symlink_to(outside, target_is_directory=True)
        self.assertEqual(self.actions(True)[0]["action"], "removed")
        self.assertTrue((outside / "precious").exists())

    def test_new_activity_before_apply_or_after_quarantine_aborts_and_restores(self):
        for when in (2, 3):
            with self.subTest(snapshot=when):
                self.reader.calls = 0
                self.reader.data["paths"] = []
                def activate(n):
                    if n == when:
                        self.reader.data["paths"] = [str(self.path / "source.ts")]
                self.reader.on_snapshot = activate
                self.assertEqual(self.actions(True)[0]["action"], "skip")
                self.assertTrue((self.artifact / "cache").exists())
                self.assertEqual(list(self.artifact.parent.glob(".yoke-cleanup-*")), [])

    def test_replaced_artifact_is_not_deleted(self):
        expected = cleanup.artifact_info(self.artifact)["inode"]
        old = self.path / "previous"
        self.artifact.rename(old)
        self.artifact.mkdir()
        (self.artifact / "new-work").write_text("live output")
        with self.assertRaisesRegex(ValueError, "changed since inspection"):
            cleanup.remove_artifact(self.artifact, expected, lambda _quarantine: True, ".package-lock.json")
        self.assertTrue((self.artifact / "new-work").exists())
        self.assertTrue((old / "cache").exists())

    def test_missing_metadata_fails_closed(self):
        self.reader.snapshot = lambda: (_ for _ in ()).throw(RuntimeError("no process visibility"))
        with self.assertRaises(RuntimeError):
            self.actions(True)
        self.assertTrue(self.artifact.exists())

    def test_lowering_the_idle_window_is_refused(self):
        with self.assertRaisesRegex(ValueError, "at least two days"):
            cleanup.clean(self.reader, True, idle_seconds=1)
        self.assertTrue(self.artifact.exists())

    def test_main_or_shared_cache_or_outside_worktree_is_not_an_artifact_candidate(self):
        for name in (".build-cache/seed-src", "../outside"):
            with self.subTest(name=name):
                self.reader.data["worktrees"] = [{**self.tree, "path": str(self.root / name)}]
                self.assertEqual(self.actions(True)[0]["action"], "skip")
        self.reader.data["worktrees"] = [self.tree]
        (self.path / ".git").unlink()
        (self.path / ".git").mkdir()
        self.assertIn("linked worktree", self.actions(True)[0]["reason"])

    def test_matching_retired_metadata_cannot_authorize_a_sibling_outside_the_root(self):
        with tempfile.TemporaryDirectory(prefix="yoke-old-abcdef12-", dir=self.root.parent) as folder:
            outside = Path(folder).resolve()
            (outside / ".git").write_text("gitdir: test")
            deps = outside / "node_modules"; deps.mkdir()
            (deps / "precious").write_text("not managed")
            self.reader.data["worktrees"] = [{**self.tree, "path": str(outside)}]
            self.assertEqual(self.actions(True)[0]["reason"], "outside managed root")
            self.assertTrue((deps / "precious").exists())
        self.reader.data["worktrees"] = [{**self.tree, "main": True}]
        self.assertEqual(self.actions(True)[0]["reason"], "main checkout")
        self.assertTrue(self.artifact.exists())

    def test_partial_removal_failure_restores_the_remaining_artifact_and_reports_error(self):
        def partial(path):
            (Path(path) / "cache").unlink()
            (Path(path) / ".package-lock.json").unlink()
            raise OSError("injected partial failure")
        with patch.object(cleanup.shutil, "rmtree", side_effect=partial) as remove:
            remove.avoids_symlink_attacks = True
            row = self.actions(True)[0]
        self.assertEqual(row["action"], "error")
        self.assertTrue(self.artifact.is_dir())
        self.assertFalse(list(self.path.glob(".yoke-cleanup-*")))
        self.assertEqual((self.path / "source.ts").read_text(), "keep this source")
        self.now += 3 * cleanup.DAY
        self.clock_mock.return_value = self.now
        self.assertEqual(self.actions(True)[0]["action"], "removed", "a later run finishes it")

    def test_concurrent_replacement_is_kept_alongside_the_claimed_artifact(self):
        expected = cleanup.artifact_info(self.artifact)["inode"]
        def replaced(_quarantine):
            self.artifact.mkdir()
            (self.artifact / "replacement").write_text("new output")
            return False
        with self.assertRaisesRegex(RuntimeError, "concurrent replacement"):
            cleanup.remove_artifact(self.artifact, expected, replaced, ".package-lock.json")
        self.assertEqual((self.artifact / "replacement").read_text(), "new output")
        retained = list(self.path.glob(".yoke-cleanup-*"))
        self.assertEqual(len(retained), 1)
        self.assertEqual((retained[0] / "cache").read_text(), "generated")

    def test_worktree_parser_preserves_spaces_and_locks(self):
        rows = cleanup.worktrees("worktree /work/old project\0HEAD " + "1" * 40 + "\0branch refs/heads/old\0locked retained\0\0")
        self.assertEqual(rows[0]["path"], "/work/old project")
        self.assertEqual(rows[0]["branch"], "old")
        self.assertTrue(rows[0]["locked"])
        self.assertTrue(rows[0]["main"])

class ReaderTest(unittest.TestCase):
    def test_legacy_retirement_requires_an_explicit_task_binding(self):
        root = Path("/work")
        with self.assertRaisesRegex(ValueError, "PATH=ISSUE"):
            cleanup.Reader(root, root, "org/repo", ["legacy"])
        reader = cleanup.Reader(root, root, "org/repo", ["legacy=closed-task"])
        self.assertEqual(reader.retired, {"/work/legacy": "closed-task"})
        with self.assertRaisesRegex(ValueError, "conflicting"):
            cleanup.Reader(root, root, "org/repo", ["legacy=task-one", "legacy=task-two"])

    def test_process_visibility_and_ticket_metadata_fail_closed(self):
        reader = cleanup.Reader(Path("/work"), Path("/work/repo"), "org/repo")
        def command(args, _cwd):
            if args[0] == "ps":
                return f"424242 1 {os.getuid()} S node\n"
            if args[0] == "bd":
                return "[]"
            if args[0] == "kitchen":
                return json_metadata[0]
            if args[0] == "gh":
                return "[]"
            if args[0] == "git":
                return "worktree /work/old\0HEAD " + "1" * 40 + "\0branch refs/heads/old\0\0"
            raise AssertionError(args)
        json_metadata = ['{"tickets":[{"id":"abcdef12","state":"paused"},{"id":"12345678","state":"completed"}]}']
        result = SimpleNamespace(returncode=0, stderr="", stdout="p424242\nfcwd\nn/work/old\nf3\nn/work/old/source.ts\n")
        with patch.object(cleanup, "run", side_effect=command), patch.object(cleanup.subprocess, "run", return_value=result):
            snapshot = reader.snapshot()
            self.assertEqual(snapshot["tickets"], {"abcdef12"})
            self.assertEqual(snapshot["paths"], ["/work/old", "/work/old/source.ts"])
            result.stdout = "p424242\nf3\nn/work/old/source.ts\n"
            with self.assertRaisesRegex(RuntimeError, "unavailable"):
                reader.snapshot()
            result.stderr = "permission denied"
            with self.assertRaisesRegex(RuntimeError, "incomplete"):
                reader.snapshot()
            result.stderr, result.stdout = "", "p424242\nn/work\n"
            json_metadata[0] = "{}"
            with self.assertRaisesRegex(ValueError, "metadata"):
                reader.snapshot()

    def test_real_git_ignores_only_the_verified_owned_quarantine_during_revalidation(self):
        environment = patch.dict(os.environ)
        environment.start()
        self.addCleanup(environment.stop)
        for name in subprocess.check_output(["git", "rev-parse", "--local-env-vars"], text=True).split():
            os.environ.pop(name, None)
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            subprocess.run(["git", "init", "-q", str(root)], check=True, capture_output=True)
            subprocess.run(["git", "-C", str(root), "read-tree", "--empty"], check=True, capture_output=True)
            quarantine = root / ".yoke-cleanup-owned"
            quarantine.mkdir()
            (quarantine / "generated").write_text("cache")
            reader = cleanup.Reader(root, root, "org/repo")
            reader._quarantine = quarantine
            self.assertIsNotNone(reader.checkout(root))
            (root / "foreign.txt").write_text("real user work")
            self.assertIsNone(reader.checkout(root))

    def test_generated_directory_names_do_not_authorize_removing_tracked_files(self):
        reader = cleanup.Reader(Path("/work"), Path("/work/repo"), "org/repo")
        with patch.object(cleanup, "run", side_effect=["", "src-tauri/target/kept.txt\0", "/work/git"]), patch.object(Path, "lstat", return_value=SimpleNamespace(st_mtime=0, st_ctime=0)):
            with self.assertRaisesRegex(ValueError, "tracked files"):
                reader.checkout(Path("/work/old"))

    def test_foreign_cook_or_unparseable_process_table_is_not_assumed_idle(self):
        with self.assertRaises(RuntimeError):
            cleanup.process_rows(f"123 1 {os.getuid() + 1} S /usr/bin/claude\n")
        with self.assertRaises(ValueError):
            cleanup.process_rows("not a process table")


if __name__ == "__main__":
    unittest.main()
