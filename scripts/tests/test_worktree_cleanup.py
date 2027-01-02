import contextlib
import importlib.util
import io
import copy
import json
import os
import shutil
import signal
import subprocess
import sys
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch
from types import SimpleNamespace

spec = importlib.util.spec_from_file_location("cleanup", Path(__file__).resolve().parents[1] / "worktree-cleanup.py")
cleanup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cleanup)

# The real one: most tests here put a stand-in in its place.
ACTIVITY = cleanup.activity

# Reasons that are an answer. Said to be unchecked, one would have Settings report trouble every day
# over a folder that is simply kept.
ANSWERS = {
    "artifact contains tracked files", "a tracked file isn't on disk", "checkout does not match a merged PR", "the merged PR's base branch is unknown",
    "its history is cut short", "this checkout doesn't have the merged PR's base branch",
    "its commits cite a task no tracker here has", "its commits cite no task", "a waiting ticket or scheduled command names it",
    "an agent or scheduled command works in it", "its path can't be matched to processes", "artifact root is not a real directory",
    "a checkout is inside it", "indirect artifact path", "artifact parent changed", "artifact changed since inspection",
    "another disk is mounted inside it", "artifact replaced during claim", "worktree became active; artifact restored", "ownership or live activity changed",
}


def setUpModule():
    """Every report any test here gets is held to that."""
    real = cleanup.clean
    def held(*args, **more):
        report = real(*args, **more)
        wrong = [row for row in report["items"] if row.get("unchecked") and row.get("reason") in ANSWERS]
        if wrong:
            raise AssertionError(f"an answer said to be unchecked: {wrong}")
        return report
    held_to = patch.object(cleanup, "clean", held)
    held_to.start()
    unittest.addModuleCleanup(held_to.stop)


class FakeReader:
    def holds(self, tree):
        return True

    def __init__(self, root, tree):
        self.root, self.tree = root, tree
        self.managed, self.disk = (root,), root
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

    def cited(self, _snapshot, _tree):
        return []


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
        rows = [cleanup.json.loads(line) for line in manifest.read_text().splitlines() if line]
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
        self.reader.retired = {cleanup.spelled(str(self.path)): "actual-owner"}
        self.reader.data["issues"]["actual-owner"] = {"status": "closed", "issue_type": "task"}
        self.assertEqual(self.actions()[0]["action"], "would-remove")
        self.reader.data["paths"] = [str(self.path / "source.ts")]
        self.assertEqual(self.actions(True)[0]["action"], "skip")
        self.reader.data["paths"] = []
        self.reader.data["issues"] = {"yoke-old": {"status": "in_progress", "issue_type": "task"}}
        self.assertEqual(self.actions(True)[0]["action"], "skip")
        self.assertTrue(self.artifact.exists())

    def test_bound_legacy_task_must_still_be_closed_and_available(self):
        self.reader.retired = {cleanup.spelled(str(self.path)): "actual-owner"}
        for state in ("open", "in_progress", "blocked", None):
            with self.subTest(state=state):
                self.artifact.mkdir(exist_ok=True)
                (self.artifact / "cache").write_text("generated")
                self.reader.data["issues"] = {} if state is None else {"actual-owner": {"status": state, "issue_type": "task"}}
                self.assertEqual(self.actions(True)[0]["action"], "skip")
                self.assertTrue(self.artifact.exists())

    def test_reopened_legacy_owner_before_or_after_claim_preserves_artifact(self):
        self.reader.retired = {cleanup.spelled(str(self.path)): "actual-owner"}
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
        self.assertEqual(self.actions(True)[0]["reason"], "indirect artifact path")
        self.assertTrue(self.artifact.is_symlink())
        self.assertTrue((outside / "precious").exists())
        self.artifact.unlink()
        (self.path / "src-tauri").symlink_to(outside, target_is_directory=True)
        (outside / "target").mkdir()
        self.assertEqual(self.actions(True)[0]["reason"], "indirect artifact path")
        self.assertTrue((outside / "target").exists())
        self.artifact.write_text("a file by that name")
        self.assertEqual([row["reason"] for row in self.actions(True)], ["indirect artifact path", "artifact root is not a real directory"])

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
        with self.assertRaisesRegex(cleanup.Kept, "changed since inspection"):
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

    def test_a_worktree_with_another_inside_it_is_kept_by_the_whole_checkout_mode_too(self):
        inner = self.path / "busy"
        inner.mkdir()
        self.reader.data["worktrees"].append({**self.tree, "path": str(inner)})
        self.assertEqual(self.actions(True)[0]["reason"], "another worktree is inside it")
        self.assertTrue(self.artifact.exists())

    def test_a_marker_still_there_after_a_partial_removal_keeps_its_time(self):
        # npm trusts what is in node_modules when this file is newer than the packages.
        marker = self.artifact / ".package-lock.json"
        os.utime(marker, (1000, 1000))
        def partial(path):
            (Path(path) / "cache").unlink()
            raise OSError("injected partial failure")
        with patch.object(cleanup.shutil, "rmtree", side_effect=partial) as remove:
            remove.avoids_symlink_attacks = True
            self.assertEqual(self.actions(True)[0]["action"], "error")
        self.assertEqual(marker.stat().st_mtime, 1000)

    def test_a_folder_given_the_placeholders_number_is_not_taken_for_it(self):
        # Some disks hand a freed number to the next folder made.
        expected = cleanup.artifact_info(self.artifact)["inode"]
        lstat, claimed = os.lstat, []
        def reused(path):
            info = lstat(path)
            if not str(path).startswith(".yoke-cleanup-"):
                return info
            claimed.append(info.st_ino)
            # The third look is the one that asks whether the rename happened.
            return SimpleNamespace(st_ino=claimed[0]) if len(claimed) > 2 else info
        with patch.object(cleanup.os, "lstat", side_effect=reused), self.assertRaises(ValueError):
            cleanup.remove_artifact(self.artifact, expected, lambda _: False, ".package-lock.json")
        self.assertEqual((self.artifact / "cache").read_text(), "generated")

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
                return processes[0]
            if args[0] == "bd":
                return "[]"
            if args[0] == "kitchen":
                return json_metadata[0]
            if args[0] == "gh":
                return "[]"
            if args[0] == "git":
                return "worktree /work/old\0HEAD " + "1" * 40 + "\0branch refs/heads/old\0\0"
            raise AssertionError(args)
        whole_table = f"424242 1 {os.getuid()} S node\n{os.getpid()} 1 {os.getuid()} S python\n"
        processes = [whole_table]
        json_metadata = ['{"tickets":[{"id":"abcdef12","state":"paused"},{"id":"12345678","state":"completed"}]}']
        result = SimpleNamespace(returncode=0, stderr="", stdout="p424242\nfcwd\nn/work/old\nf3\nn/work/old/source.ts\n")
        with patch.object(cleanup, "run", side_effect=command), patch.object(cleanup.subprocess, "run", return_value=result):
            snapshot = reader.snapshot()
            self.assertEqual(snapshot["tickets"], {"abcdef12"})
            self.assertEqual(snapshot["paths"], ["/work/old", "/work/old/source.ts"])
            for cut in ("", f"424242 1 {os.getuid()} S node\n"):
                processes[0] = cut
                with self.assertRaisesRegex(RuntimeError, "cut short"):
                    reader.snapshot()
            processes[0] = whole_table
            result.stdout = "p424242\nf3\nn/work/old/source.ts\n"
            with self.assertRaisesRegex(RuntimeError, "unavailable"):
                reader.snapshot()
            for odd in ("p424242\nfcwd\nn/work\nmore\n", "p424242\nfcwd\nn/work\n\n", "n/work\np424242\nfcwd\nn/work\n"):
                result.stdout = odd
                with self.assertRaisesRegex(ValueError, "open files"):
                    reader.snapshot()
            for odd in ("tREG\nn", "tREG\nnsource.ts", "tDIR\nn", "n", "n(unknown)"):
                result.stdout = f"p424242\nfcwd\ntDIR\nn/work\nf3\n{odd}\n"
                with self.assertRaisesRegex(ValueError, "path is unknown"):
                    reader.snapshot()
            result.stdout = "p424242\nfcwd\ntDIR\nn/work\nf3\ntIPv4\nn127.0.0.1:80\nf4\ntPIPE\nn\nf5\nn(revoked)\nf6\nnFD unavailable\nf7\nnprocess unavailable\n"
            self.assertEqual(reader.snapshot()["paths"], ["/work"])
            whole = "p424242\nfcwd\ntDIR\nn/work\nf3\ntREG\nn/work/old/source.ts\n"
            for cut in ("p424242\nfcwd\ntDIR\nn/work\nf3\ntREG\n", "p424242\nfcwd\ntDIR\nn/work\nf3\n",
                        "p424242\nfcwd\ntDIR\nn/work\nf3\ntREG\nf4\ntDIR\nn/x\n", "p424242\nfcwd\ntDIR\nn/work\nf3\ntREG\np424243\nfcwd\nn/x\n",
                        whole[:-1], whole[:-5]):
                result.stdout = cut
                with self.subTest(cut=cut), self.assertRaisesRegex(ValueError, "cut off"):
                    reader.snapshot()
            result.stdout = "p424242\nfcwd\nn/work/a\u2028b\n"
            self.assertEqual(reader.snapshot()["paths"], ["/work/a\u2028b"])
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
            with self.assertRaisesRegex(cleanup.Kept, "tracked files"):
                reader.checkout(Path("/work/old"))

    def test_foreign_cook_or_unparseable_process_table_is_not_assumed_idle(self):
        with self.assertRaises(RuntimeError):
            cleanup.process_rows(f"123 1 {os.getuid() + 1} S /usr/bin/claude\n")
        with self.assertRaises(ValueError):
            cleanup.process_rows("not a process table")


class ProjectTest(unittest.TestCase):
    """A project's worktrees, mapped to tasks by what their commits cite, over real git."""

    @classmethod
    def setUpClass(cls):
        # Made once and copied for each test: most of a test's time went into starting git for it.
        made = tempfile.TemporaryDirectory()
        cls.addClassCleanup(made.cleanup)
        cls.start = Path(made.name).resolve() / "code"
        cls.start.mkdir()
        with patch.dict(os.environ, cls.git_env(cls.start.parent)):
            (cls.start / ".gitignore").write_text("node_modules\ntarget\n")
            for args in (["init", "-q", "-b", "main"], ["add", "."], ["commit", "-q", "-m", "start"],
                         ["remote", "add", "origin", "https://user:secret@github.com/acme/app.git"],
                         ["update-ref", "refs/remotes/origin/main", "main"]):
                subprocess.run(["git", "-C", str(cls.start), *args], check=True, capture_output=True)

    @staticmethod
    def git_env(home):
        return {"HOME": str(home), "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_SYSTEM": os.devnull,
                "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@example.com",
                "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@example.com"}

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name).resolve()
        self.folder = self.home / "agents" / "app"
        self.repo = self.home / "code"
        (self.folder / ".beads").mkdir(parents=True)
        shutil.copytree(self.start, self.repo)
        self.env = patch.dict(os.environ, self.git_env(self.home))
        self.env.start()
        self.trackers = {str(self.folder): [{"id": "app-a1b", "status": "closed", "issue_type": "task"},
                                            {"id": "app-a1b.2", "status": "closed", "issue_type": "task"},
                                            {"id": "app-open", "status": "in_progress", "issue_type": "task"},
                                            {"id": "app-epic", "status": "closed", "issue_type": "epic"}]}
        self.prs = []
        self.agents = [{"agent": {"name": "a", "cwd": str(self.repo)}}]
        self.tickets, self.waiting = [], []
        # Every swarm on the Mac by its id: its folder, whether it is open, and what it says.
        self.others = {}
        self.open_paths = []
        self.asked = []
        self.real_run = cleanup.run
        self.runner = patch.object(cleanup, "run", side_effect=self.fake_run)
        self.runner.start()
        self.lsof = patch.object(cleanup, "activity", side_effect=lambda _cwd: list(self.open_paths))
        self.lsof.start()

    def tearDown(self):
        self.lsof.stop()
        self.runner.stop()
        self.env.stop()
        self.tmp.cleanup()

    def git(self, *args, at=None):
        return subprocess.run(["git", "-C", str(at or self.repo), *args], check=True, capture_output=True, text=True).stdout.strip()

    def fake_run(self, args, cwd):
        self.asked.append(list(args))
        if args[0] == "git":
            return self.real_run(args, cwd)
        if args[0] == "bd":
            rows = self.trackers.get(str(cwd))
            if rows is None:
                raise subprocess.CalledProcessError(1, args)
            return json.dumps(rows)
        if args == ["kitchen", "ls"]:
            return json.dumps({"kitchens": [{"id": key, "name": key, "cwd": str(place), "running": running} for key, (place, running, _) in self.others.items()]})
        if args[2:3] == ["--kitchen-id"]:
            said = self.others[args[3]][2]
            return json.dumps(said if "--full" in args else {"tickets": []})
        if args[:2] == ["kitchen", "status"]:
            return json.dumps({"agents": self.agents, "tickets": self.waiting} if "--full" in args else {"tickets": self.tickets})
        if args[0] == "gh":
            return json.dumps(self.prs)
        raise AssertionError(args)

    def worktree(self, name, message, merged=True, base="main", parent="wt"):
        path = self.repo / parent / name
        self.git("worktree", "add", "-q", "-b", name, str(path), "main")
        self.git("commit", "-q", "--allow-empty", "-m", message, at=path)
        target = path / "src-tauri" / "target"
        target.mkdir(parents=True)
        (target / "CACHEDIR.TAG").touch()
        (target / "big").write_text("x" * 100)
        if merged:
            self.prs.append({"number": 1, "headRefName": name, "headRefOid": self.git("rev-parse", "HEAD", at=path),
                             "mergedAt": "yesterday", "baseRefName": base})
        return path

    def look(self):
        return cleanup.project(self.folder, manifest=self.home / "m.jsonl")

    def reasons(self, report=None):
        return {Path(row["worktree"]).name: row.get("reason", row["action"]) for row in (report or self.look())["items"]
                if row.get("reason") != "main, shared cache, or indirect path" or "wt" in Path(row["worktree"]).parts or ".build-cache" in row["worktree"]}

    def unchecked(self, report):
        return sorted(Path(row["worktree"]).name for row in report["items"] if row.get("unchecked"))

    def test_a_folder_that_could_not_be_checked_is_told_from_one_that_is_kept(self):
        path = self.worktree("done", "app-a1b")
        self.worktree("open", "app-open")
        self.worktree("fine", "app-a1b")
        self.assertEqual(self.unchecked(self.look()), [])
        target = path / "src-tauri" / "target"
        scandir, lstat = os.scandir, os.lstat
        def refused(real, place):
            def one(name, **more):
                if str(name) == str(place):
                    raise PermissionError(13, "no", str(name))
                return real(name, **more)
            return one
        # What can't be read could also be a link into another worktree's folder, which then can't be told either.
        for call, real, place, unsure in (("scandir", scandir, target, ["done"]), ("lstat", lstat, target, ["done", "fine"]), ("lstat", lstat, path / ".git", ["done"])):
            with self.subTest(call=call, place=place.name), patch.object(cleanup.os, call, side_effect=refused(real, place)):
                report = self.look()
                self.assertEqual(self.unchecked(report), unsure)
                self.assertEqual(self.reasons(report)["open"], "work is not a closed task")
                self.assertEqual(self.reasons(report)["fine"] == "would-remove", "fine" not in unsure)
        def slow(args, cwd):
            if "status" in args and str(path) in args:
                raise subprocess.TimeoutExpired(args, 30)
            return self.fake_run(args, cwd)
        with patch.object(cleanup, "run", side_effect=slow):
            self.assertEqual(self.unchecked(self.look()), ["done"])

    def test_a_removal_whose_checks_could_not_be_made_says_so_and_one_kept_does_not(self):
        path = self.worktree("done", "app-a1b")
        def remove():
            report = cleanup.project(self.folder, apply=True, only=str(path), manifest=self.home / "m.jsonl")
            self.assertEqual([row["action"] for row in report["items"]], ["skip"])
            self.assertTrue((path / "src-tauri" / "target" / "big").exists())
            return self.unchecked(report)
        # The first look of a removal reports its own trouble; the two after it are told here.
        for turn in (2, 3):
            for trouble, unchecked in ((RuntimeError("no process list"), True), (ValueError("the tasks can't be read"), True), (None, False)):
                with self.subTest(turn=turn, trouble=trouble):
                    asked = [0]
                    def process_list(_cwd):
                        asked[0] += 1
                        if asked[0] == turn:
                            if trouble:
                                raise trouble
                            return [str(path / "file")]
                        return []
                    with patch.object(cleanup, "activity", side_effect=process_list):
                        self.assertEqual(remove(), ["done"] if unchecked else [])
                    self.assertGreaterEqual(asked[0], turn)
        with patch.object(cleanup.os, "rename", side_effect=PermissionError(13, "no")):
            self.assertEqual(remove(), ["done"])

    def test_a_worktree_is_finished_when_every_task_its_commits_cite_is_closed(self):
        self.worktree("done", "Fix it\n\nTask: app-a1b.2.")
        self.worktree("open", "Fix it (app-a1b)\n\nand app-open")
        self.worktree("epic", "app-epic")
        self.worktree("none", "No task named")
        self.worktree("unknown", "app-a1b and app-zzz")
        self.worktree("unmerged", "app-a1b", merged=False)
        got = self.reasons()
        self.assertEqual(got["done"], "would-remove")
        self.assertEqual(got["open"], "work is not a closed task")
        self.assertEqual(got["epic"], "work is not a closed task")
        self.assertEqual(got["none"], "its commits cite no task")
        self.assertEqual(got["unknown"], "its commits cite a task no tracker here has")
        self.assertEqual(got["unmerged"], "checkout does not match a merged PR")

    def test_a_task_cited_only_on_an_earlier_commit_of_the_branch_counts(self):
        path = self.worktree("two", "Start app-open", merged=False)
        self.git("commit", "-q", "--allow-empty", "-m", "Finish app-a1b", at=path)
        self.prs.append({"headRefName": "two", "headRefOid": self.git("rev-parse", "HEAD", at=path), "mergedAt": "y", "baseRefName": "main"})
        self.assertEqual(self.reasons()["two"], "work is not a closed task")

    def test_every_merged_pr_of_a_commit_must_allow_its_worktree(self):
        path = self.worktree("two", "Start app-open", merged=False)
        first = self.git("rev-parse", "HEAD", at=path)
        self.git("update-ref", "refs/remotes/origin/stacked", "main")
        self.git("commit", "-q", "--allow-empty", "-m", "Finish app-a1b", at=path)
        # Main has the first commit already, so against main only the second one counts.
        self.git("update-ref", "refs/remotes/origin/main", first)
        head = self.git("rev-parse", "HEAD", at=path)
        def reason(*prs):
            self.prs = [{"headRefName": "two", "headRefOid": head, "mergedAt": "y", "baseRefName": "main", **pr} for pr in prs]
            return self.reasons()["two"]
        # A base that has every commit already gets nothing from it, so that PR names no task.
        self.git("update-ref", "refs/remotes/origin/whole", head)
        stacked, elsewhere = {"baseRefName": "stacked"}, {"headRefName": "else"}
        # On its branch, then with none checked out.
        for detached in (False, True):
            if detached:
                self.git("checkout", "-q", "--detach", at=path)
            self.assertEqual(reason({}), "would-remove")
            for other, why in ((stacked, "work is not a closed task"),
                               ({"baseRefName": "whole"}, "its commits cite no task"),
                               ({"baseRefName": "gone"}, "this checkout doesn't have the merged PR's base branch"),
                               ({"baseRefName": None}, "the merged PR's base branch is unknown")):
                for other in (other, {**other, **elsewhere}):
                    with self.subTest(detached=detached, other=other):
                        self.assertEqual(reason({}, other), why)
                        self.assertEqual(reason(other, {}), why)
            # One that isn't merged, or is of another commit, says nothing about this one.
            for other in ({"mergedAt": None}, {"headRefOid": first}):
                with self.subTest(detached=detached, other=other):
                    self.assertEqual(reason({}, {**stacked, **other}), "would-remove")
            # Another branch's PR alone doesn't finish the branch checked out here.
            self.assertEqual(reason(elsewhere), "would-remove" if detached else "checkout does not match a merged PR")

    def test_a_base_branch_this_checkout_does_not_have_keeps_the_worktree(self):
        self.worktree("stacked", "app-a1b", base="gone")
        report = self.look()
        self.assertEqual(self.reasons(report)["stacked"], "this checkout doesn't have the merged PR's base branch")
        # An answer, and the same one every day: not a check to try again.
        self.assertEqual(self.unchecked(report), [])
        self.git("update-ref", "refs/remotes/origin/gone/deeper", "main")
        self.assertEqual(self.reasons()["stacked"], "this checkout doesn't have the merged PR's base branch")
        self.prs[0]["baseRefName"] = None
        self.assertEqual(self.reasons()["stacked"], "the merged PR's base branch is unknown")

    def test_a_tracker_beside_the_project_counts_and_an_unreadable_one_keeps_everything(self):
        self.worktree("beside", "lib-x9")
        self.worktree("both", "app-a1b and lib-x9")
        beside = self.folder.parent / "lib"
        (beside / ".beads").mkdir(parents=True)
        report = self.look()
        self.assertEqual(report["items"], [])
        self.assertIn("lib", report["failed"][0])
        self.trackers[str(beside)] = [{"id": "lib-x9", "status": "closed", "issue_type": "task"}]
        self.assertEqual(self.reasons()["beside"], "would-remove")
        self.assertIn(["bd", "--readonly"], [args[:2] for args in self.asked])
        # The same task open in either tracker keeps it, whichever is read last.
        closed, still = {"id": "lib-x9", "status": "closed", "issue_type": "task"}, {"id": "lib-x9", "status": "open", "issue_type": "task"}
        own = list(self.trackers[str(self.folder)])
        for here, there in (([still], [closed]), ([closed], [still]), ([still, closed], [])):
            self.trackers[str(self.folder)], self.trackers[str(beside)] = own + here, there
            self.assertEqual(self.reasons()["beside"], "work is not a closed task")

    def test_the_projects_own_tracker_or_swarm_unreadable_keeps_everything(self):
        self.worktree("done", "app-a1b")
        del self.trackers[str(self.folder)]
        report = self.look()
        self.assertEqual((report["items"], len(report["failed"])), ([], 1))
        self.trackers[str(self.folder)] = [{"no": "id"}]
        self.assertEqual(self.look()["items"], [])
        for agents in (None, ["x"], "x"):
            self.agents = agents
            with self.assertRaises(ValueError):
                self.look()

    def test_a_citation_counts_however_it_is_written(self):
        self.trackers[str(self.folder)] += [{"id": "app-Mixed_1", "status": "open", "issue_type": "task"}]
        for n, cite in enumerate(("APP-OPEN", "App-open", "app-open-fix", "_app-open_", "(app-open).", "x/app-open.", "app-mixed_1", "app-nosuch-thing",
                                   "app-a1b-app-open", "app-a1b_app-open", "app-a1b.2-app-nosuch")):
            with self.subTest(cite):
                self.worktree(f"w{n}", f"app-a1b and {cite}")
                self.assertNotEqual(self.reasons()[f"w{n}"], "would-remove")
        self.worktree("fine", "APP-A1B-notes, snapp-er and app-a1b.2.")
        self.assertEqual(self.reasons()["fine"], "would-remove")

    def test_a_checkout_that_leaves_tracked_files_out_is_kept_and_is_no_failed_check(self):
        path = self.worktree("sparse", "app-a1b")
        self.git("update-index", "--skip-worktree", ".gitignore", at=path)
        # Ignored by the repo's own list once the worktree's is gone.
        exclude = self.repo / ".git" / "info" / "exclude"
        exclude.parent.mkdir(exist_ok=True)
        exclude.write_text("node_modules\ntarget\n")
        (path / ".gitignore").unlink()
        self.assertEqual(self.git("status", "--porcelain", at=path), "")
        report = self.look()
        self.assertEqual(self.reasons(report)["sparse"], "a tracked file isn't on disk")
        self.assertEqual(self.unchecked(report), [])

    def test_a_history_cut_short_keeps_the_worktree(self):
        self.worktree("done", "app-a1b")
        (self.repo / ".git" / "shallow").write_text(self.git("rev-parse", "main") + "\n")
        self.assertEqual(self.reasons()["done"], "its history is cut short")

    def test_a_checkout_inside_a_build_folder_keeps_it(self):
        path = self.worktree("done", "app-a1b")
        inner = path / "src-tauri" / "target" / "inner"
        subprocess.run(["git", "init", "-q", str(inner)], check=True)
        (inner / "unsaved.txt").write_text("work")
        report = cleanup.project(self.folder, apply=True, only=str(path), manifest=self.home / "m.jsonl")
        self.assertEqual(self.reasons(report)["done"], "a checkout is inside it")
        self.assertTrue((inner / "unsaved.txt").exists())

    def test_a_disk_mounted_inside_a_build_folder_keeps_it(self):
        target = self.worktree("done", "app-a1b") / "src-tauri" / "target"
        (target / "disk").mkdir()
        (target / "disk" / "precious").write_text("on another disk")
        scandir = os.scandir
        class Entry:
            """One that is on another disk, as a folder something is mounted on says it is."""
            def __init__(self, real):
                self.name, self.path, self.real = real.name, real.path, real
            def stat(self, **more):
                info = self.real.stat(**more)
                return SimpleNamespace(st_mode=info.st_mode, st_mtime=info.st_mtime, st_ctime=info.st_ctime, st_size=info.st_size, st_dev=info.st_dev + 1)
        @contextlib.contextmanager
        def mounted(place):
            with scandir(place) as rows:
                yield [Entry(row) if row.name == "disk" else row for row in rows]
        with patch.object(cleanup.os, "scandir", mounted):
            report = self.look()
        self.assertEqual((self.reasons(report)["done"], self.unchecked(report)), ("another disk is mounted inside it", []))
        # The folder itself, seen from the one it is in.
        lstat = os.lstat
        def on_another(name, **more):
            info = lstat(name, **more)
            return SimpleNamespace(st_mode=info.st_mode, st_dev=info.st_dev + 1) if str(name) == str(target.parent) else info
        with patch.object(cleanup.os, "lstat", side_effect=on_another):
            self.assertEqual(self.reasons()["done"], "another disk is mounted inside it")
        self.assertEqual(self.reasons()["done"], "would-remove")

    def test_a_folder_another_worktree_links_to_is_kept_even_when_the_link_comes_late(self):
        path = self.worktree("done", "app-a1b")
        other = self.worktree("other", "app-open", merged=False)
        shutil.rmtree(other / "src-tauri" / "target")
        link = other / "src-tauri" / "target"
        link.symlink_to(path / "src-tauri" / "target")
        self.assertEqual(self.reasons()["done"], "another worktree uses it")
        link.unlink()
        (path / "src-tauri" / "target" / "debug").mkdir()
        for place in (path / "src-tauri" / "target" / "debug", path / "src-tauri", path):
            link.symlink_to(place)
            self.assertEqual(self.reasons()["done"], "another worktree uses it")
            link.unlink()
        self.assertEqual(self.reasons()["done"], "would-remove")
        lists = [0]
        def late(args, cwd):
            if args[0] == "gh":
                lists[0] += 1
                if lists[0] == when:
                    link.symlink_to(path / "src-tauri" / "target")
            return self.fake_run(args, cwd)
        for when in (2, 3):
            lists[0] = 0
            with patch.object(cleanup, "run", side_effect=late):
                report = cleanup.project(self.folder, apply=True, only=str(path), manifest=self.home / "m.jsonl")
            self.assertTrue(link.is_symlink())
            self.assertNotIn("removed", [row["action"] for row in report["items"]])
            self.assertTrue((path / "src-tauri" / "target" / "big").exists())
            # Seen before the claim, it is never set aside at all.
            self.assertEqual("removing" in (self.home / "m.jsonl").read_text(), when == 3)
            link.unlink()

    def test_something_written_into_a_folder_after_it_was_set_aside_brings_it_back(self):
        path = self.worktree("done", "app-a1b")
        target = path / "src-tauri" / "target"
        def write(folder):
            (folder / "notes.txt").touch()
        def unmark(folder):
            (folder / "CACHEDIR.TAG").unlink()
        def checkout(folder):
            (folder / ".git").mkdir()
        rename = os.rename
        for change in (write, unmark, checkout):
            def set_aside(old, new):
                rename(old, new)
                if str(new).startswith(".yoke-cleanup-"):
                    change(Path(new))
            with patch.object(cleanup.os, "rename", side_effect=set_aside):
                report = cleanup.project(self.folder, apply=True, only=str(path), manifest=self.home / "m.jsonl")
            self.assertNotIn("removed", [row["action"] for row in report["items"]])
            self.assertTrue((target / "big").exists(), change.__name__)
            self.assertFalse(list(target.parent.glob(".yoke-cleanup-*")))
            if change is unmark:
                (target / "CACHEDIR.TAG").touch()
        self.assertTrue((target / "notes.txt").exists())

    def ended(self, path, report):
        """The one folder of a removal that was told to end, and what is said of it."""
        self.assertTrue(report["ended"])
        self.assertTrue((path / "src-tauri" / "target" / "big").exists())
        self.assertFalse(list(path.glob("src-tauri/.yoke-cleanup-*")))
        self.assertEqual(self.git("status", "--porcelain", at=path), "")
        return [(row["action"], row["reason"]) for row in report["items"]]

    def test_a_run_told_to_end_just_as_it_set_a_folder_aside_puts_it_back(self):
        path = self.worktree("done", "app-a1b")
        rename = os.rename
        def told(old, new):
            rename(old, new)
            if str(new).startswith(".yoke-cleanup-"):
                raise SystemExit(1)
        with patch.object(cleanup.os, "rename", side_effect=told):
            report = cleanup.project(self.folder, apply=True, only=str(path), manifest=self.home / "m.jsonl")
        self.assertEqual(self.ended(path, report), [("skip", "stopped before anything in it was removed")])

    def test_a_stop_while_it_checks_again_removes_nothing(self):
        path = self.worktree("done", "app-a1b")
        self.addCleanup(signal.signal, signal.SIGTERM, signal.getsignal(signal.SIGTERM))
        self.addCleanup(signal.signal, signal.SIGHUP, signal.getsignal(signal.SIGHUP))
        stop = self.home / ".yoke" / "build-cleanup.stop-1"
        # Asked at the first look of the removal, at the look right before the claim, and at the one after it.
        for turn in (1, 2, 3):
            with self.subTest(turn=turn):
                looks = []
                def activity(_cwd):
                    looks.append(1)
                    if len(looks) == turn:
                        stop.touch()
                        time.sleep(5)  # cut short by the Stop
                        self.fail("the check went on after Stop")
                    return []
                cleanup.end_cleanly()
                with patch.object(cleanup, "activity", side_effect=activity), cleanup.stoppable(stop):
                    report = cleanup.project(self.folder, apply=True, only=str(path), manifest=self.home / "m.jsonl", stop=stop)
                self.assertEqual(self.ended(path, report), [("skip", "stopped before anything in it was removed")] if turn > 1 else [])
                self.assertFalse(stop.exists())

    def test_a_stop_that_comes_with_the_last_check_is_seen_before_the_first_file_goes(self):
        path = self.worktree("done", "app-a1b")
        stop = self.home / ".yoke" / "build-cleanup.stop-1"
        real = cleanup.reproducible
        seen = []
        def last(folder, name):
            seen.append(1)
            if len(seen) == 2:
                stop.touch()
            return real(folder, name)
        with patch.object(cleanup, "reproducible", side_effect=last), patch.object(cleanup.shutil, "rmtree") as rmtree:
            rmtree.avoids_symlink_attacks = True
            report = cleanup.project(self.folder, apply=True, only=str(path), manifest=self.home / "m.jsonl", stop=stop)
        rmtree.assert_not_called()
        self.assertEqual(self.ended(path, report), [("skip", "stopped before anything in it was removed")])

    def test_what_went_before_a_stop_is_still_reported(self):
        path = self.worktree("done", "app-a1b")
        modules = path / "node_modules"
        modules.mkdir()
        (modules / ".package-lock.json").touch()
        stop = self.home / ".yoke" / "build-cleanup.stop-1"
        real = cleanup.record
        def noted(manifest, row):
            real(manifest, row)
            if row["action"] == "removed":
                stop.touch()
        with patch.object(cleanup.time, "time", return_value=time.time() + 3 * cleanup.DAY), patch.object(cleanup, "record", side_effect=noted):
            report = cleanup.project(self.folder, apply=True, only=str(path), manifest=self.home / "m.jsonl", stop=stop)
        self.assertTrue(report["ended"])
        self.assertEqual([(row["artifact"], row["action"]) for row in report["items"]], [("src-tauri/target", "removed"), ("node_modules", "skip")])
        self.assertTrue(modules.exists())

    def test_a_stop_file_an_earlier_run_left_is_cleared_away_and_ends_nothing(self):
        path = self.worktree("done", "app-a1b")
        (self.home / ".yoke").mkdir()
        left = self.home / ".yoke" / "build-cleanup.stop-0"
        left.touch()
        stop = self.home / ".yoke" / "build-cleanup.stop-1"
        report = cleanup.project(self.folder, apply=True, only=str(path), manifest=self.home / "m.jsonl", stop=stop)
        self.assertEqual([row["action"] for row in report["items"]], ["removed"])
        self.assertFalse(left.exists())

    def test_a_waiting_ticket_or_an_agents_folder_that_names_it_keeps_it(self):
        path = self.worktree("finished-one", "app-a1b")
        for text in (f"Look at {path}", "Go on in finished-one", "More on APP-A1B please"):
            self.waiting = [{"status": "queued", "text": text}]
            self.assertEqual(self.reasons()["finished-one"], "a waiting ticket or scheduled command names it")
            self.waiting[0]["status"] = "completed"
            self.assertEqual(self.reasons()["finished-one"], "would-remove")
        self.waiting = [{"status": "queued"}]
        with self.assertRaises(ValueError):
            self.look()
        self.waiting = []
        self.agents.append({"agent": {"name": "b", "cwd": str(path / "src-tauri")}})
        self.assertEqual(self.reasons()["finished-one"], "an agent or scheduled command works in it")
        for cwd in ({}, {"cwd": None}, {"cwd": "relative"}):
            self.agents[-1] = {"agent": {"name": "b", **cwd}}
            with self.assertRaisesRegex(ValueError, "folder is unavailable"):
                self.look()

    def test_a_shared_cache_is_never_a_candidate_wherever_the_project_is(self):
        self.worktree("done", "app-a1b")
        inside = self.repo / "agents" / "app"
        (inside / ".build-cache").mkdir(parents=True)
        self.trackers[str(inside)] = self.trackers[str(self.folder)]
        self.git("worktree", "move", str(self.repo / "wt" / "done"), str(inside / ".build-cache" / "seed"))
        self.folder = inside
        self.assertEqual(self.reasons()["seed"], "main, shared cache, or indirect path")

    def test_a_worktree_in_the_projects_own_folder_is_looked_at(self):
        self.worktree("done", "app-a1b")
        self.git("worktree", "move", str(self.repo / "wt" / "done"), str(self.folder / "done"))
        self.assertEqual(self.reasons()["done"], "would-remove")

    def test_a_folder_name_the_process_list_writes_differently_is_kept(self):
        self.worktree("done", "app-a1b")
        self.git("worktree", "move", str(self.repo / "wt" / "done"), str(self.repo / "wt" / "a\\b"))
        self.assertEqual(self.reasons()["a\\b"], "its path can't be matched to processes")

    @contextlib.contextmanager
    def working_in(self, folder, locale):
        """A real process that works in `folder`, as the real lsof tells of it in that locale."""
        real, at_work = subprocess.run, subprocess.Popen(["/bin/sleep", "60"], cwd=folder)
        def lsof(args, **more):
            # Of this process alone: what else runs on the Mac must not decide the result.
            return real([*args, "-p", str(at_work.pid)] if args[0] == "lsof" else args, **more)
        def table(args, cwd):
            return "".join(f"{pid} 1 {os.getuid()} S one\n" for pid in (at_work.pid, os.getpid())) if args[0] == "ps" else self.fake_run(args, cwd)
        env = {"LC_ALL": locale, "PATH": os.environ["PATH"] + ":/usr/sbin"}
        try:
            with patch.object(cleanup, "activity", ACTIVITY), patch.object(cleanup, "run", side_effect=table), \
                    patch.object(cleanup.subprocess, "run", side_effect=lsof), patch.dict(os.environ, env):
                yield
        finally:
            at_work.kill()
            at_work.wait()

    @unittest.skipUnless(sys.platform == "darwin", "how a Mac's lsof writes names")
    def test_a_process_is_seen_in_a_folder_whose_name_lsof_escapes(self):
        self.worktree("done", "app-a1b")
        names = {"accent": "jos\u00e9", "joiner": "zwj\U0001f468\u200d\U0001f4bb", "no width": "zw\u200bsp", "soft hyphen": "so\u00adft"}
        paths = {what: self.worktree(f"b{n}", "app-a1b") for n, what in enumerate(names)}
        for what, name in names.items():
            moved = paths[what].with_name(name)
            self.git("worktree", "move", str(paths[what]), str(moved))
            paths[what] = moved
        for locale in ("C", "en_US.UTF-8"):
            for what, path in paths.items():
                with self.subTest(what=what, locale=locale), self.working_in(path / "src-tauri", locale):
                    said = self.reasons()
                    self.assertEqual(said[path.name], "live process cwd or open file")
                    self.assertEqual(said["done"], "would-remove")
                    report = cleanup.project(self.folder, apply=True, only=str(path), manifest=self.home / "m.jsonl")
                    self.assertEqual(self.reasons(report)[path.name], "live process cwd or open file")
                    self.assertTrue((path / "src-tauri" / "target" / "big").exists())

    def test_a_name_lsof_escaped_is_read_back_exactly_or_not_at_all(self):
        def paths(name):
            return cleanup.process_paths(f"p1\nfcwd\ntDIR\nn/{name}\n")[0][1]
        for written, name in ((r"jos\xc3\xa9", "/jos\u00e9"), (r"a\\x41", r"/a\x41"), (r"a\\\x41", r"/a\A"), (r"a\tb\nc", "/a\tb\nc"), ("a^Ab", "/a^Ab")):
            self.assertEqual(paths(written), [name], written)
        for written in (r"a\qb", r"a\x4", "a\\"):
            with self.subTest(written=written), self.assertRaisesRegex(ValueError, "open files"):
                paths(written)

    def test_a_folder_that_cannot_be_matched_to_processes_is_kept_with_a_managed_root_too(self):
        path = self.worktree("done", "app-a1b")
        tree = {"path": str(path.with_name("a\x1bb")), "head": "1" * 40, "branch": None, "locked": False, "main": False}
        path.rename(tree["path"])
        reader = cleanup.Reader(self.repo, self.repo, "acme/app")
        self.assertEqual(cleanup.reason(reader, {"worktrees": [], "paths": [], "tickets": set(), "issues": {}}, tree, 0, 0), "its path can't be matched to processes")

    def second_repo(self):
        first, self.repo = self.repo, self.home / "second"
        shutil.copytree(self.start, self.repo)
        self.git("remote", "set-url", "origin", "git@github.com:acme/second.git")
        self.agents.append({"agent": {"name": "b", "cwd": str(self.repo)}})
        self.worktree("later", "app-a1b")
        self.repo = first

    def test_one_repo_that_cannot_be_read_holds_up_no_other_and_is_reported(self):
        self.worktree("done", "app-a1b")
        self.second_repo()
        def refuse(args, cwd):
            if args[0] == "gh" and "acme/app" in args:
                raise subprocess.CalledProcessError(1, args)
            return self.fake_run(args, cwd)
        with patch.object(cleanup, "run", side_effect=refuse):
            report = self.look()
        self.assertEqual(self.reasons(report), {"later": "would-remove"})
        self.assertEqual(len(report["failed"]), 1)
        self.assertIn("acme/app", report["failed"][0])

    def test_a_folder_another_repos_worktree_or_an_agents_own_folder_links_to_is_kept(self):
        path = self.worktree("done", "app-a1b")
        self.second_repo()
        plain = self.home / "plain"
        plain.mkdir()
        self.agents.append({"agent": {"name": "c", "cwd": str(plain)}})
        self.assertEqual(self.reasons(), {"done": "would-remove", "later": "would-remove"})
        for user in (self.home / "second" / "wt" / "later", self.home / "second", plain):
            link = user / "node_modules"
            link.symlink_to(path / "src-tauri" / "target")
            self.assertEqual(self.reasons()["done"], "another worktree uses it", user)
            link.unlink()
        # Gone, it is looked for from the nearest folder that is there.
        self.agents[-1]["agent"]["cwd"] = str(self.home / "second" / "wt" / "gone" / "src")
        self.assertEqual(self.reasons()["done"], "would-remove")
        # A checkout that can't be listed could hold such a link.
        self.agents[-1]["agent"]["cwd"] = str(plain)
        (plain / ".git").write_text("gitdir: /nowhere\n")
        report = self.look()
        self.assertEqual((report["items"], len(report["failed"])), ([], 3))

    def test_an_agents_folder_that_is_a_link_counts_as_where_it_leads(self):
        path = self.worktree("done", "app-a1b")
        self.second_repo()
        inner = self.home / "second" / "packages"
        inner.mkdir()
        linked = self.home / "linked"
        linked.symlink_to(inner)
        self.agents[-1]["agent"]["cwd"] = str(linked)
        self.assertEqual(self.reasons()["done"], "would-remove")
        link = self.home / "second" / "wt" / "later" / "node_modules"
        link.symlink_to(path / "src-tauri" / "target")
        self.assertEqual(self.reasons()["done"], "another worktree uses it")
        link.unlink()
        linked.unlink()
        linked.symlink_to(path / "src-tauri")
        self.assertEqual(self.reasons()["done"], "an agent or scheduled command works in it")

    def test_another_repos_trouble_does_not_end_a_removal(self):
        path = self.worktree("done", "app-a1b")
        self.second_repo()
        def refuse(args, cwd):
            if args[0] == "gh" and "acme/second" in args or args[0] == "git" and "get-url" in args and str(self.home / "second") in args:
                raise subprocess.CalledProcessError(1, args)
            return self.fake_run(args, cwd)
        target = path / "src-tauri" / "target"
        def refuse_prs(args, cwd):
            if args[0] == "gh" and "acme/second" in args:
                raise subprocess.CalledProcessError(1, args)
            return self.fake_run(args, cwd)
        for trouble, said in ((refuse, "second: git can't read this checkout"), (refuse_prs, "acme/second: ")):
            with patch.object(cleanup, "run", side_effect=trouble):
                failed = self.look()["failed"]
                self.assertEqual((len(failed), failed[0][:len(said)]), (1, said))
                report = cleanup.project(self.folder, apply=True, only=str(path), manifest=self.home / "m.jsonl")
            self.assertEqual(([row["action"] for row in report["items"]], report["failed"]), (["removed"], []))
            target.mkdir()
            (target / "CACHEDIR.TAG").touch()

    def test_a_folder_another_checkout_has_taken_over_is_not_the_worktree_listed_there(self):
        path = self.worktree("done", "app-a1b")
        other = self.worktree("other", "app-open")
        self.assertEqual(self.reasons()["done"], "would-remove")
        target = path / "src-tauri" / "target"
        # Another clone's worktree, at a path this repo still lists.
        taken = self.home / "clone"
        self.git("clone", "-q", str(self.repo), str(taken))
        shutil.rmtree(path)
        self.git("-C", str(taken), "worktree", "add", "-qb", "live", str(path))
        target.mkdir(parents=True)
        (target / "CACHEDIR.TAG").touch()
        self.assertEqual(self.reasons()["done"], "another checkout is in its place")
        report = cleanup.project(self.folder, apply=True, only=str(path), manifest=self.home / "m.jsonl")
        self.assertEqual(self.reasons(report)["done"], "another checkout is in its place")
        self.assertTrue(target.exists())
        # Even at the same commit, on a branch of the same name.
        shutil.rmtree(path)
        self.git("-C", str(taken), "worktree", "prune")
        self.git("-C", str(taken), "worktree", "add", "-qB", "done", str(path), "origin/done")
        self.assertEqual(self.reasons()["done"], "another checkout is in its place")
        # Or one of this repo's own, moved there by hand, with or without a branch.
        reader = cleanup.ProjectReader(self.folder, self.repo, "acme/app")
        tree = next(tree for tree in cleanup.worktrees(self.git("worktree", "list", "--porcelain", "-z")) if tree["path"] == str(other))
        self.assertTrue(reader.holds(tree))
        self.git("checkout", "-q", "--detach", at=other)
        self.assertTrue(reader.holds({**tree, "branch": None}))
        self.assertFalse(reader.holds({**tree, "branch": None, "head": self.git("rev-parse", "main")}))
        shutil.rmtree(path)
        other.rename(path)
        self.assertEqual(self.reasons()["done"], "another checkout is in its place")

    def test_a_waiting_ticket_counts_however_it_writes_the_name(self):
        # One with other than plain letters can be written in more ways than can be listed.
        names = {"my feature": ("my\\ feature", "my%20feature", "My_Feature"), "caf\u00e9": ("cafe\u0301", "caf\\303\\251", "somewhere")}
        for n, (name, written) in enumerate(names.items()):
            path = self.worktree(f"b{n}", "app-a1b")
            moved = path.with_name(name)
            self.git("worktree", "move", str(path), str(moved))
            self.waiting = []
            self.assertEqual(self.reasons()[moved.name], "would-remove")
            for words in (name, *written):
                self.waiting = [{"status": "queued", "text": f"cd /x/{words} && cargo test"}]
                with self.subTest(words=ascii(words)):
                    self.assertEqual(self.reasons()[moved.name], "a waiting ticket or scheduled command names it" if name.isascii() else "a waiting ticket or scheduled command may name it")
        # Its task, as Yoke writes one for a person.
        for words in ("Reopen task-a1b.", "see bug-A1B"):
            self.waiting = [{"status": "queued", "text": words}]
            self.assertEqual(self.reasons()["my feature"], "a waiting ticket or scheduled command names it")
        self.waiting = [{"status": "queued", "text": "cd /x/my-features && cargo test"}]
        self.assertEqual(self.reasons()["my feature"], "would-remove")

    def test_a_task_cited_as_yoke_writes_one_for_people_counts(self):
        cites = {"open": "app-a1b\n\nPart of task-open", "kind": "Bead: app-a1b. Continues in bug-OPEN", "unknown": "app-a1b and task-zzz9",
                 "dash": "app-a1b\n\nStill open: app\u2011open", "closed": "Done: task-a1b"}
        for name, words in cites.items():
            self.worktree(name, words)
        self.assertEqual(self.reasons(), {"open": "work is not a closed task", "kind": "work is not a closed task", "dash": "work is not a closed task",
                                          "unknown": "its commits cite a task no tracker here has", "closed": "would-remove"})

    def test_an_ordinary_word_after_a_kind_is_no_task(self):
        for n, words in enumerate(("add a feature-flag", "now bug-free", "task-based queue", "Feature-X", "a task-list-2 pill")):
            with self.subTest(words):
                self.worktree(f"w{n}", f"app-a1b {words}")
                self.assertEqual(self.reasons()[f"w{n}"], "would-remove")
        self.worktree("alone", "add a feature-flag")
        self.assertEqual(self.reasons()["alone"], "its commits cite no task")
        # A task still counts beside such a word, inside it, or when it is all letters itself.
        for n, (words, why) in enumerate((("bug-free, see task-a1c", "its commits cite a task no tracker here has"),
                                          ("task-list.2", "its commits cite a task no tracker here has"),
                                          ("task-qzkf", "its commits cite a task no tracker here has"),
                                          ("feature-flag-app-open", "work is not a closed task"),
                                          ("task-open", "work is not a closed task"))):
            with self.subTest(words):
                self.worktree(f"k{n}", f"app-a1b {words}")
                self.assertEqual(self.reasons()[f"k{n}"], why)

    def test_a_project_named_like_a_kind_has_every_word_after_it_counted(self):
        self.trackers[str(self.folder)] += [{"id": "feature-a1", "status": "closed", "issue_type": "task"}]
        self.worktree("named", "app-a1b add a feature-flag")
        self.assertEqual(self.reasons()["named"], "its commits cite a task no tracker here has")

    def test_a_link_in_another_worktrees_packages_counts_as_a_use(self):
        path = self.worktree("done", "app-a1b")
        target = path / "src-tauri" / "target"
        packages = self.worktree("open", "app-open", merged=False) / "node_modules"
        (packages / "@scope").mkdir(parents=True)
        self.assertEqual(self.reasons()["done"], "would-remove")
        for link, to in ((packages / "lib", target), (packages / "@scope" / "lib", target / "debug"), (packages / "whole", path)):
            link.symlink_to(to)
            with self.subTest(link=link.name):
                self.assertEqual(self.reasons()["done"], "another worktree uses it")
            link.unlink()

    def test_a_package_link_in_the_folder_itself_is_no_other_worktrees_use(self):
        path = self.worktree("done", "app-a1b")
        modules = path / "node_modules"
        (modules / "real").mkdir(parents=True)
        (modules / ".package-lock.json").touch()
        (modules / "alias").symlink_to("real")
        (modules / "self").symlink_to(path)
        with patch.object(cleanup.time, "time", return_value=time.time() + 3 * cleanup.DAY):
            self.assertEqual([row["action"] for row in self.look()["items"] if "artifact" in row], ["would-remove"] * 2)

    def test_a_link_in_packages_that_worktrees_share_counts_as_a_use(self):
        path = self.worktree("done", "app-a1b")
        copy = self.home / "copy"
        copy.mkdir()
        (copy / "lib").symlink_to(path / "src-tauri" / "target")
        (path / "node_modules").symlink_to(copy)
        def target():
            return next(row.get("reason", row["action"]) for row in self.look()["items"] if (row["worktree"], row.get("artifact")) == (str(path), "src-tauri/target"))
        self.assertEqual(target(), "would-remove")
        (self.worktree("open", "app-open", merged=False) / "node_modules").symlink_to(copy)
        self.assertEqual(target(), "another worktree uses it")

    def test_git_listing_no_worktree_is_trouble_not_nothing_to_clear(self):
        self.worktree("done", "app-a1b")
        with patch.object(cleanup, "run", side_effect=lambda args, cwd: "" if "worktree" in args else self.fake_run(args, cwd)):
            report = self.look()
        self.assertEqual((report["items"], report["failed"]), ([], ["code: git can't read this checkout"]))

    def test_a_worktree_with_no_commit_or_no_repo_is_kept_without_trouble(self):
        self.worktree("done", "app-a1b")
        broken = self.worktree("broken", "app-open", merged=False)
        (broken / ".git").write_text("gitdir: /nowhere\n")
        empty = self.worktree("empty", "app-open", merged=False)
        self.git("checkout", "-q", "--orphan", "new", at=empty)
        report = self.look()
        self.assertEqual((report["failed"], self.unchecked(report)), ([], []))
        self.assertEqual(self.reasons(report)["done"], "would-remove")

    def test_a_checkout_many_agents_work_in_is_told_of_once(self):
        path = self.worktree("done", "app-a1b")
        self.agents += [{"agent": {"name": f"n{n}", "cwd": str(place)}} for n, place in enumerate((path, self.repo / "src"))]
        report = cleanup.project(self.folder, elsewhere=[str(self.repo)])
        self.assertEqual((report["failed"], report["left_alone"]), ([], ["acme/app"]))

    def test_a_worktree_that_cannot_be_opened_does_not_refuse_the_run(self):
        self.worktree("done", "app-a1b")
        self.second_repo()
        hidden = self.home / "second" / "wt"
        hidden.chmod(0)
        try:
            report = cleanup.project(self.folder, elsewhere=[str(self.home / "away")])
        finally:
            hidden.chmod(0o700)
        self.assertEqual([one.split(": ")[0] for one in report["failed"] if "second" in one.split(": ")[0]], ["acme/second"])
        self.assertIn("done", self.reasons(report))

    def test_a_folder_that_cannot_be_looked_in_is_not_taken_to_be_empty(self):
        path = self.worktree("done", "app-a1b")
        beside = self.folder.parent / "lib"
        plain = self.home / "plain"
        for folder in (beside, plain):
            folder.mkdir()
        self.agents.append({"agent": {"name": "c", "cwd": str(plain)}})
        self.assertEqual(self.reasons()["done"], "would-remove")
        lstat = os.lstat
        # A link to it by way of a folder that can't be looked in.
        hop = self.home / "closed" / "hop"
        hop.parent.mkdir()
        hop.symlink_to(path / "src-tauri" / "target")
        (plain / "node_modules").symlink_to(hop)
        for place in (hop, beside / ".beads", plain / ".git", self.repo / "node_modules", plain):
            if place != hop:
                (plain / "node_modules").unlink(missing_ok=True)
            def hidden(one, **more):
                if str(one) == str(place):
                    raise PermissionError(13, "no", str(one))
                return lstat(one, **more)
            with patch.object(cleanup.os, "lstat", side_effect=hidden):
                self.assertNotEqual(self.reasons().get("done"), "would-remove", place)
        self.assertTrue(path.exists())

    def test_a_check_that_fails_after_the_claim_brings_the_folder_back_as_a_skip(self):
        path = self.worktree("done", "app-a1b")
        asked = [0]
        def slow(args, cwd):
            if args[0] == "gh":
                asked[0] += 1
                if asked[0] == 3:
                    raise subprocess.TimeoutExpired(args, 30)
            return self.fake_run(args, cwd)
        with patch.object(cleanup, "run", side_effect=slow):
            report = cleanup.project(self.folder, apply=True, only=str(path), manifest=self.home / "m.jsonl")
        self.assertEqual((asked[0], [row["action"] for row in report["items"]]), (3, ["skip"]))
        self.assertIn("timed out", report["items"][0]["reason"])
        self.assertTrue((path / "src-tauri" / "target" / "big").exists())

    def test_a_folder_gone_as_it_is_claimed_leaves_nothing_behind(self):
        path = self.worktree("done", "app-a1b")
        target = path / "src-tauri" / "target"
        rename = os.rename
        def gone(old, new):
            shutil.rmtree(old)
            rename(old, new)
        with patch.object(cleanup.os, "rename", side_effect=gone):
            report = cleanup.project(self.folder, apply=True, only=str(path), manifest=self.home / "m.jsonl")
        self.assertEqual([row["action"] for row in report["items"]], ["skip"])
        self.assertEqual(list(target.parent.iterdir()), [])

    def test_the_command_line_takes_only_the_folder_it_names_and_waits_for_no_other_run(self):
        path = self.worktree("done", "app-a1b")
        modules = path / "node_modules"
        modules.mkdir()
        (modules / ".package-lock.json").touch()
        for one in (signal.SIGTERM, signal.SIGHUP):
            self.addCleanup(signal.signal, one, signal.getsignal(one))
        manifest = ["--apply", "--manifest", str(self.home / "m.jsonl")]
        def ask(*args):
            with patch.object(sys, "argv", ["x", *args, *manifest]), contextlib.redirect_stdout(io.StringIO()) as said:
                cleanup.main()
            return json.loads(said.getvalue())
        with patch.object(cleanup.time, "time", return_value=time.time() + 3 * cleanup.DAY):
            report = ask("--project", str(self.folder), "--only", str(path), "--artifact", "src-tauri/target")
        self.assertEqual([(row["artifact"], row["action"]) for row in report["items"]], [("src-tauri/target", "removed")])
        self.assertTrue(modules.exists())
        with cleanup.alone(), patch.object(cleanup, "clean") as clean:
            self.assertEqual(ask("--root", str(self.folder))["mode"], "refused")
        clean.assert_not_called()

    def test_a_worktree_whose_repo_cannot_be_read_is_not_said_to_be_cleared(self):
        path = self.worktree("done", "app-a1b")
        def refuse(args, cwd):
            if args[0] == "git" and "get-url" in args:
                raise subprocess.TimeoutExpired(args, 30)
            return self.fake_run(args, cwd)
        with patch.object(cleanup, "run", side_effect=refuse):
            report = cleanup.project(self.folder, apply=True, only=str(path), manifest=self.home / "m.jsonl")
        self.assertEqual((report["items"], report["failed"]), ([], ["code: git can't read this checkout"]))
        # Read, and not one of the project's: its folder is still there, so it isn't said to be gone.
        self.git("remote", "remove", "origin")
        report = cleanup.project(self.folder, apply=True, only=str(path), manifest=self.home / "m.jsonl")
        self.assertEqual((report["items"][0]["reason"], report["failed"]), ("no longer a worktree this project can clear", []))

    def test_only_the_folders_named_are_removed(self):
        path = self.worktree("done", "app-a1b")
        modules = path / "node_modules"
        modules.mkdir()
        (modules / ".package-lock.json").touch()
        with patch.object(cleanup.time, "time", return_value=time.time() + 3 * cleanup.DAY):
            self.assertEqual([row["action"] for row in self.look()["items"] if "artifact" in row], ["would-remove"] * 2)
            cleanup.project(self.folder, apply=True, only=str(path), manifest=self.home / "m.jsonl", artifacts=["src-tauri/target"])
        self.assertFalse((path / "src-tauri" / "target").exists())
        self.assertTrue(modules.exists())

    def test_the_folder_set_aside_is_checked_to_be_the_same_one_at_the_end(self):
        path = self.worktree("done", "app-a1b")
        target = path / "src-tauri" / "target"
        info = cleanup.artifact_info
        def another(folder):
            return {**info(folder), **({"inode": (0, 0)} if folder.name.startswith(".yoke-cleanup-") else {})}
        with patch.object(cleanup, "artifact_info", side_effect=another):
            report = cleanup.project(self.folder, apply=True, only=str(path), manifest=self.home / "m.jsonl")
        self.assertEqual([row["action"] for row in report["items"]], ["skip"])
        self.assertTrue((target / "big").exists())

    def test_a_file_gone_during_the_last_look_brings_the_folder_back_as_a_skip(self):
        path = self.worktree("done", "app-a1b")
        info = cleanup.artifact_info
        def going(folder):
            if folder.name.startswith(".yoke-cleanup-"):
                raise FileNotFoundError(2, "gone")
            return info(folder)
        with patch.object(cleanup, "artifact_info", side_effect=going):
            report = cleanup.project(self.folder, apply=True, only=str(path), manifest=self.home / "m.jsonl")
        self.assertEqual([row["action"] for row in report["items"]], ["skip"])
        self.assertTrue((path / "src-tauri" / "target" / "big").exists())

    def test_a_folder_gone_just_before_the_claim_is_not_blamed_on_the_manifest(self):
        path = self.worktree("done", "app-a1b")
        with patch.object(cleanup, "identity", side_effect=FileNotFoundError(2, "gone")):
            report = cleanup.project(self.folder, apply=True, only=str(path), manifest=self.home / "m.jsonl")
        self.assertNotIn("stopped", report)
        self.assertEqual([row["action"] for row in report["items"]], ["skip"])

    def test_a_leftover_is_put_back_after_an_error_and_one_that_cannot_be_holds_up_no_other(self):
        path, other = self.worktree("done", "app-a1b"), self.worktree("other", "app-a1b")
        target = path / "src-tauri" / "target"
        left = target.parent / ".yoke-cleanup-abc"
        target.rename(left)
        (left / "CACHEDIR.TAG").unlink()
        row = {"worktree": str(path), "artifact": "src-tauri/target"}
        manifest = self.home / "m.jsonl"
        manifest.write_text(json.dumps({**row, "action": "removing", "identity": cleanup.identity(left)}) + "\n" +
                            json.dumps({**row, "action": "error"}) + "\n")
        with patch.object(cleanup.Path, "touch", side_effect=PermissionError(13, "no")):
            report = self.look()
        self.assertEqual((self.reasons(report)["other"], report["failed"]), ("would-remove", []))
        self.assertTrue(left.exists() and other.exists())
        self.assertEqual(self.reasons()["done"], "would-remove")
        self.assertTrue((target / "big").exists())

    def test_the_limit_is_for_all_repos_together(self):
        self.worktree("done", "app-a1b")
        self.second_repo()
        self.assertEqual(self.reasons(cleanup.project(self.folder, most=1)), {"done": "would-remove"})
        self.assertEqual(self.reasons(), {"done": "would-remove", "later": "would-remove"})

    def test_a_pr_not_merged_or_from_another_branch_keeps_the_worktree(self):
        self.worktree("done", "app-a1b")
        self.prs[0]["mergedAt"] = None
        self.assertEqual(self.reasons()["done"], "checkout does not match a merged PR")
        self.prs[0].update(mergedAt="y", headRefName="someone-elses")
        self.assertEqual(self.reasons()["done"], "checkout does not match a merged PR")

    def test_a_claim_a_killed_run_left_is_put_back_and_cleared_later(self):
        path = self.worktree("done", "app-a1b")
        target = path / "src-tauri" / "target"
        def killed(_path):
            raise KeyboardInterrupt
        killed.avoids_symlink_attacks = True
        manifest = self.home / "m.jsonl"
        with patch.object(cleanup.shutil, "rmtree", killed), self.assertRaises(KeyboardInterrupt):
            cleanup.project(self.folder, apply=True, only=str(path), manifest=manifest)
        os.utime(target / "CACHEDIR.TAG", (1000, 1000))
        target.rename(target.parent / ".yoke-cleanup-abc")
        self.assertEqual(self.reasons()["done"], "would-remove")
        self.assertEqual((target / "CACHEDIR.TAG").stat().st_mtime, 1000)
        with patch.object(cleanup.shutil, "rmtree", killed), self.assertRaises(KeyboardInterrupt):
            cleanup.project(self.folder, apply=True, only=str(path), manifest=manifest)
        (target / "CACHEDIR.TAG").unlink()
        target.rename(target.parent / ".yoke-cleanup-abc")
        self.assertEqual(self.reasons()["done"], "would-remove")
        self.assertTrue((target / "big").exists())
        self.assertEqual(json.loads(manifest.read_text().splitlines()[-1])["action"], "put-back")
        # A folder built since is left as it is, and so is the leftover.
        (target.parent / ".yoke-cleanup-abc").mkdir()
        (target.parent / ".yoke-cleanup-abc" / "old").touch()
        self.assertEqual(self.reasons()["done"], "dirty checkout")
        self.assertTrue((target / "big").exists())

    def test_a_claim_after_a_line_a_crash_cut_off_is_still_put_back(self):
        path = self.worktree("done", "app-a1b")
        target = path / "src-tauri" / "target"
        def killed(_path):
            raise KeyboardInterrupt
        killed.avoids_symlink_attacks = True
        manifest = self.home / "m.jsonl"
        manifest.write_text('{"worktree": "/somewhere/else", "artif')
        with patch.object(cleanup.shutil, "rmtree", killed), self.assertRaises(KeyboardInterrupt):
            cleanup.project(self.folder, apply=True, only=str(path), manifest=manifest)
        target.rename(target.parent / ".yoke-cleanup-abc")
        self.assertEqual(self.reasons()["done"], "would-remove")
        self.assertTrue((target / "big").exists())

    def test_a_folder_only_named_like_a_claim_is_never_put_back_or_cleared(self):
        path = self.worktree("done", "app-a1b")
        target = path / "src-tauri" / "target"
        mine = path / "src-tauri" / ".yoke-cleanup-mine"
        target.rename(mine)
        manifest = self.home / "m.jsonl"
        number, made = cleanup.identity(mine)
        if sys.platform == "darwin":
            self.assertEqual(made, mine.stat().st_birthtime)
        other = {"worktree": str(path), "artifact": "src-tauri/target", "action": "removing", "identity": [1, made]}
        ended = {**other, "identity": [number, made]}
        for lines in ("", "not json\n[]\n", json.dumps(other) + "\n",
                      json.dumps({**other, "identity": [number, 5.0]}) + "\n",
                      json.dumps({**other, "identity": None}) + "\n",
                      json.dumps(ended) + "\n" + json.dumps({**other, "action": "removed"}) + "\n",
                      json.dumps(ended) + "\n" + json.dumps({**ended, "action": "put-back"}) + "\n",
                      json.dumps({**other, "worktree": "/else", "identity": [number, made]}) + "\n"):
            manifest.write_text(lines)
            self.look()
            self.assertTrue((mine / "big").exists())
            self.assertFalse(target.exists())

    def test_a_worktree_gone_since_the_look_is_said_to_be(self):
        path = self.worktree("done", "app-a1b")
        self.git("worktree", "remove", "--force", str(path))
        self.worktree("other", "app-open")
        report = cleanup.project(self.folder, apply=True, only=str(path), manifest=self.home / "m.jsonl")
        self.assertEqual(report["items"], [{"worktree": str(path), "action": "skip", "reason": "nothing to clear there any more"}])

    def test_two_runs_at_once_on_one_mac_are_refused(self):
        self.worktree("done", "app-a1b")
        with cleanup.alone(), self.assertRaisesRegex(RuntimeError, "already"):
            self.look()
        self.assertEqual(self.reasons()["done"], "would-remove")

    def test_a_run_told_to_end_mid_removal_puts_the_rest_back(self):
        path = self.worktree("done", "app-a1b")
        def told(_path):
            os.kill(os.getpid(), signal.SIGTERM)
        old = signal.getsignal(signal.SIGTERM)
        self.addCleanup(signal.signal, signal.SIGTERM, old)
        cleanup.end_cleanly()
        told.avoids_symlink_attacks = True
        with patch.object(cleanup.shutil, "rmtree", told):
            report = cleanup.project(self.folder, apply=True, only=str(path), manifest=self.home / "m.jsonl")
        self.assertEqual(self.ended(path, report), [("error", "stopped partway: part of it may be gone")])

    def test_a_stop_that_comes_once_a_folder_is_gone_still_says_it_went(self):
        path = self.worktree("done", "app-a1b")
        for step in ("remove_artifact", "clean"):
            real = getattr(cleanup, step)
            def told(*args, **more):
                real(*args, **more)
                raise SystemExit(1)
            build = path / "src-tauri" / "target"
            if not build.exists():
                shutil.copytree(self.home / "kept", build, symlinks=True)
            else:
                shutil.copytree(build, self.home / "kept", symlinks=True)
            with self.subTest(after=step), patch.object(cleanup, step, side_effect=told):
                report = cleanup.project(self.folder, apply=True, only=str(path), manifest=self.home / "m.jsonl", artifacts=["src-tauri/target"])
                self.assertFalse(build.exists())
                self.assertTrue(report["ended"])
                self.assertEqual([row["action"] for row in report["items"]], ["removed"])

    def test_a_look_told_to_end_reports_nothing(self):
        self.worktree("done", "app-a1b")
        with patch.object(cleanup, "activity", side_effect=SystemExit(1)), self.assertRaises(SystemExit):
            self.look()

    def test_project_flags_need_a_project(self):
        for flags in (["--swarm", "x"], ["--only", "/x"], ["--artifact", "node_modules"], ["--stop-file", "/x"]):
            with contextlib.redirect_stderr(io.StringIO()), patch.object(sys, "argv", ["x", "--root", "/r", *flags]), self.assertRaises(SystemExit):
                cleanup.main()

    def test_a_repo_elsewhere_than_github_is_left_alone(self):
        self.worktree("done", "app-a1b")
        self.git("remote", "set-url", "origin", "https://example.com/acme/app.git")
        self.assertEqual(self.look()["items"], [])

    def test_the_repos_address_is_read_without_its_sign_in(self):
        self.worktree("done", "app-a1b")
        self.assertNotIn("secret", json.dumps(self.look()))
        self.assertIn(["acme/app"], [args[args.index("--repo") + 1:][:1] for args in self.asked if args[0] == "gh"])

    def test_a_worktree_outside_the_checkout_and_the_project_is_kept(self):
        self.worktree("done", "app-a1b")
        self.git("worktree", "move", str(self.repo / "wt" / "done"), str(self.home / "done"))
        self.assertEqual(self.reasons()["done"], "outside managed root")

    def test_an_agent_working_in_it_keeps_it(self):
        path = self.worktree("done", "app-a1b")
        self.open_paths = [str(path / "src")]
        self.assertEqual(self.reasons()["done"], "live process cwd or open file")

    def test_a_path_spelled_in_another_case_is_the_same_folder(self):
        # A Mac's disk takes any spelling, and a process or agent keeps the one it was started with.
        path = self.worktree("done", "app-a1b")
        accented = self.worktree("caf\u00e9", "app-a1b")
        self.assertEqual(self.reasons()["done"], "would-remove")
        for seen in (str(path).upper() + "/SRC", str(path).replace("/wt/done", "/WT/Done")):
            self.open_paths = [seen]
            self.assertEqual(self.reasons()["done"], "live process cwd or open file", seen)
        self.open_paths = [str(accented).replace("caf\u00e9", "CAFE\u0301")]
        self.assertEqual(self.reasons()[accented.name], "live process cwd or open file")
        self.open_paths = [str(path) + "-2/src"]
        self.assertEqual(self.reasons()["done"], "would-remove")
        self.agents.append({"agent": {"name": "b", "cwd": str(path).replace("/wt/done", "/wt/DONE")}})
        self.assertEqual(self.reasons()["done"], "an agent or scheduled command works in it")

    def test_a_removal_sees_a_process_that_came_under_another_spelling(self):
        path = self.worktree("done", "app-a1b")
        self.assertEqual(self.reasons()["done"], "would-remove")
        self.open_paths = [str(path).replace("/wt/done", "/WT/DONE") + "/src-tauri/target/big"]
        report = cleanup.project(self.folder, apply=True, only=str(path), manifest=self.home / "m.jsonl")
        self.assertEqual(self.reasons(report)["done"], "live process cwd or open file")
        self.assertTrue((path / "src-tauri" / "target" / "big").exists())

    def test_a_link_to_it_under_another_spelling_keeps_it(self):
        path, other = self.worktree("done", "app-a1b"), self.worktree("other", "app-open")
        shutil.rmtree(other / "src-tauri" / "target")
        (other / "src-tauri" / "target").symlink_to(str(path / "src-tauri" / "target").replace("/wt/done", "/WT/DONE"))
        self.assertEqual(self.reasons()["done"], "another worktree uses it")

    def test_a_link_from_a_worktree_with_a_carriage_return_in_its_name_keeps_it(self):
        path, made = self.worktree("done", "app-a1b"), self.worktree("other", "app-open")
        other = made.with_name("o\rther")
        self.git("worktree", "move", str(made), str(other))
        shutil.rmtree(other / "src-tauri" / "target")
        (other / "src-tauri" / "target").symlink_to(path / "src-tauri" / "target")
        self.assertEqual(self.reasons()["done"], "another worktree uses it")

    def test_an_ended_node_agent_with_a_message_waiting_keeps_its_folder(self):
        path = self.worktree("done", "app-a1b")
        app, node = self.home / "Library" / "Application Support" / "is.yoke.app", self.home / ".yoke" / "yoked" / "agents"
        (app / "guest-rooms").mkdir(parents=True)
        node.mkdir(parents=True)
        roster = json.dumps({"r2": {"id": "r2", "was": ["r0", "r1"], "folder": str(path), "life": "exited"},
                             "x1": {"id": "x1", "folder": str(self.home), "life": "exited"}})
        (node / "agents.json").write_text(roster)
        works = "an agent or scheduled command works in it"
        for room in (app / "guest.json", app / "guest-rooms" / "01J.json"):
            for asks, reason in (([("r2", "waiting")], works), ([("r1", "waiting")], works), ([("r2", "ended"), ("r2", "queued")], works),
                                 ([("r2", "ended"), ("x1", "waiting"), ("gone", "waiting"), (None, "waiting")], "would-remove"), ([], "would-remove")):
                with self.subTest(room=room.name, asks=asks):
                    room.write_text(json.dumps({"room": "01J", **({"asks": [{"step": {"step": step}, **({"node": to} if to else {})} for to, step in asks]} if asks else {})}))
                    self.assertEqual(self.reasons()["done"], reason)
        # What can't be read may name it.
        waiting = json.dumps({"asks": [{"node": "r2", "step": {"step": "waiting"}}]})
        for file, words, other in ((room, "zqxv\udcff", roster), (room, "{half", roster), (room, "[]", roster), (room, '{"asks": [{"node": "r2"}]}', roster),
                                   (node / "agents.json", "{half", waiting), (node / "agents.json", '{"r2": {}}', waiting)):
            with self.subTest(file=file.name, words=words):
                (room if file != room else node / "agents.json").write_text(other)
                file.write_text(words, errors="surrogateescape")
                report = self.look()
                self.assertEqual(report["items"], [])
                self.assertIn("a message may wait for an agent, but Yoke's files can't be read", report["failed"][0])
                self.assertNotIn("zqxv", report["failed"][0])  # a room's file holds its key
        # No node here: nothing to wake.
        (node / "agents.json").unlink()
        self.assertEqual(self.reasons()["done"], "would-remove")

    def test_a_swarm_of_another_project_on_this_mac_counts_too(self):
        path = self.worktree("done", "app-a1b")
        self.assertEqual(self.reasons()["done"], "would-remove")
        idle = {"agents": [], "tickets": []}
        for said, reason in (({**idle, "agents": [{"agent": {"name": "b", "cwd": str(path)}}]}, "an agent or scheduled command works in it"),
                             ({**idle, "tickets": [{"status": "queued", "text": f"build in {path}"}]}, "a waiting ticket or scheduled command names it"),
                             (idle, "would-remove")):
            self.others = {"k1": (self.home, True, said)}
            self.assertEqual(self.reasons()["done"], reason)
        # A command it runs on a timer counts between its runs too. A timer that sends a ticket has none.
        timer = {"name": "digest", "command": {"run": "npm run digest", "cwd": str(self.home)}}
        for schedule, reason in (({**timer, "command": {"run": "npm test", "cwd": str(path)}}, "an agent or scheduled command works in it"),
                                 ({**timer, "command": {"run": f"cd {path} && npm test", "cwd": str(self.home)}}, "a waiting ticket or scheduled command names it"),
                                 ({**timer, "name": "build done"}, "a waiting ticket or scheduled command names it"),
                                 (timer, "would-remove"), ({"name": "nudge", "command": None}, "would-remove")):
            self.others = {"k1": (self.home, True, {**idle, "schedules": [schedule]})}
            self.assertEqual(self.reasons()["done"], reason, schedule)
        for broken in ("x", ["x"], [{"command": None}], [{**timer, "command": {"run": "x"}}], [{**timer, "command": {"cwd": "/x"}}], [{**timer, "command": {"run": "x", "cwd": "x"}}]):
            self.others = {"k1": (self.home, True, {**idle, "schedules": broken})}
            report = self.look()
            self.assertEqual((report["items"], len(report["failed"])), ([], 1), broken)
        # One that comes after the look counts at the removal.
        self.others = {"k1": (self.home, True, {**idle, "agents": [{"agent": {"name": "b", "cwd": str(path)}}]})}
        report = cleanup.project(self.folder, apply=True, only=str(path), manifest=self.home / "m.jsonl")
        self.assertEqual(self.reasons(report)["done"], "an agent or scheduled command works in it")
        # One that isn't open can't be asked: only the checkout its folder is in waits.
        self.others = {"k1": (self.home / "elsewhere", False, None)}
        self.assertEqual(self.reasons()["done"], "would-remove")
        for place in (path, self.repo, self.repo / "src", self.home):
            self.others = {"k1": (place, False, None)}
            report = self.look()
            self.assertEqual((report["items"], report["failed"]), ([], [f"acme/app: a swarm that isn't open has its folder in it: {place}"]))
        # And a Mac that doesn't list its swarms has nothing cleared.
        for said in ("{}", '{"kitchens":[{"id":"k1"}]}', '{"kitchens":[{"id":"k1","cwd":"/x","running":false}]}', "[]", ""):
            with patch.object(cleanup, "run", side_effect=lambda args, cwd: said if args == ["kitchen", "ls"] else self.fake_run(args, cwd)):
                report = self.look()
            self.assertEqual((report["items"], len(report["failed"])), ([], 1), said)

    def claims(self, swarm, text):
        """What `~/.yoke/claims/SWARM` says, as bytes when it is no text."""
        place = self.home / ".yoke" / "claims" / swarm
        place.parent.mkdir(parents=True, exist_ok=True)
        place.write_bytes(text if isinstance(text, bytes) else text.encode())
        return place

    def test_a_tracker_a_swarm_claims_from_counts_wherever_it_is(self):
        self.worktree("both", "app-a1b and shared-x1")
        self.worktree("only", "shared-x1")
        self.worktree("own", "app-a1b")
        tracker = self.home / "a tracker"
        tracker.mkdir()
        rows = self.trackers[str(tracker)] = [{"id": "shared-x1", "status": "open", "issue_type": "task"}]
        # One that isn't open right now has its tasks too.
        for running, text in ((True, f"imac-\n{tracker}\n"), (False, f"\n \t{tracker} "), (True, f"\n{tracker}\nmore\n")):
            with self.subTest(text=text):
                self.others = {"blue": (self.home / "elsewhere", running, {"agents": [], "tickets": []})}
                self.claims("blue", text)
                rows[0]["status"] = "open"
                got = self.reasons()
                self.assertEqual((got["both"], got["only"], got["own"]), ("work is not a closed task", "work is not a closed task", "would-remove"))
                rows[0]["status"] = "closed"
                got = self.reasons()
                self.assertEqual((got["both"], got["only"]), ("would-remove", "would-remove"))
        # A task it has open is open, whatever another tracker's copy says.
        rows.append({"id": "app-a1b", "status": "open", "issue_type": "task"})
        self.assertEqual(self.reasons()["own"], "work is not a closed task")

    def test_a_removal_reads_the_tracker_a_swarm_claims_from_again(self):
        path = self.worktree("done", "app-a1b and shared-x1")
        tracker = self.home / "tracker"
        tracker.mkdir()
        self.others = {"blue": (self.home / "elsewhere", True, {"agents": [], "tickets": []})}
        self.claims("blue", f"\n{tracker}\n")
        for turn in (1, 2, 3):
            with self.subTest(turn=turn):
                asked = [0]
                def reopened(args, cwd):
                    if args[0] == "bd" and str(cwd) == str(tracker):
                        asked[0] += 1
                        return json.dumps([{"id": "shared-x1", "status": "open" if asked[0] == turn else "closed", "issue_type": "task"}])
                    return self.fake_run(args, cwd)
                with patch.object(cleanup, "run", side_effect=reopened):
                    report = cleanup.project(self.folder, apply=True, only=str(path), manifest=self.home / "m.jsonl")
                self.assertEqual([row["action"] for row in report["items"]], ["skip"])
                self.assertGreaterEqual(asked[0], turn)
                self.assertTrue((path / "src-tauri" / "target" / "big").exists())

    def test_a_claims_file_or_its_tracker_that_cannot_be_read_keeps_everything(self):
        self.worktree("done", "app-a1b")
        self.others = {"blue": (self.home / "elsewhere", True, {"agents": [], "tickets": []})}
        gone = self.home / "gone"
        for text, why in ((f"\n{gone}\n", f"the tracker swarm blue claims from can't be read: {gone}"),
                          ("\nprojects\n", "the tracker swarm blue claims from can't be told: projects"),
                          ("\n~/projects\n", "the tracker swarm blue claims from can't be told: ~/projects"),
                          # A shell goes back by name here, and a program through the link.
                          (f"\n{gone}/../lib\n", f"the tracker swarm blue claims from can't be told: {gone}/../lib")):
            with self.subTest(text=text):
                self.claims("blue", text)
                report = self.look()
                self.assertEqual((report["items"], report["failed"]), ([], [f"acme/app: {why}"]))
        # A return at a line's end is part of the name to the shell too.
        here = self.home / "here"
        self.trackers[str(here)] = [{"id": "x-1", "status": "closed", "issue_type": "task"}]
        for text in (b"\n/a\0b\n", b"\n/\xff\n", f"\n{here}\r\n".encode()):
            with self.subTest(text=text):
                self.claims("blue", text)
                report = self.look()
                self.assertEqual((report["items"], len(report["failed"])), ([], 1))
        # The report names the swarm in whole characters: half of one would make Yoke refuse all of it.
        self.claims("blue", b"\n/gone/\xff\n")
        self.assertEqual(self.look()["failed"], ["acme/app: the tracker swarm blue claims from can't be read: /gone/?"])
        place = self.claims("blue", "\n")
        for shut in (place, place.parent):
            with self.subTest(shut=shut.name):
                mode = shut.stat().st_mode
                shut.chmod(0)
                try:
                    report = self.look()
                finally:
                    shut.chmod(mode)
                self.assertEqual((report["items"], report["failed"]), ([], ["acme/app: what swarm blue claims from can't be read"]))

    def test_a_swarm_name_that_is_a_path_keeps_everything(self):
        self.worktree("done", "app-a1b")
        for name in (str(self.home / "blue"), "a/blue"):
            with self.subTest(name=name):
                self.others = {name: (self.home / "elsewhere", True, {"agents": [], "tickets": []})}
                report = self.look()
                self.assertEqual((report["items"], report["failed"]), ([], [f"acme/app: the tracker swarm {name} claims from can't be told from its name"]))

    def test_a_claims_file_that_names_no_tracker_or_no_swarm_here_changes_nothing(self):
        self.worktree("done", "app-a1b")
        self.others = {"blue": (self.home / "elsewhere", True, {"agents": [], "tickets": []})}
        (self.home / ".yoke" / "claims").mkdir(parents=True)
        self.assertEqual(self.reasons()["done"], "would-remove")
        for swarm, text in (("blue", ""), ("blue", "imac-"), ("blue", "imac-\n"), ("blue", "imac-\n  \n"), ("red", "\n/gone\n"), (".DS_Store", "\n/gone\n")):
            with self.subTest(swarm=swarm, text=text):
                self.claims(swarm, text)
                self.assertEqual(self.reasons()["done"], "would-remove")
        # The claim command passes over one that is no file.
        (self.home / ".yoke" / "claims" / "blue").unlink()
        (self.home / ".yoke" / "claims" / "blue").mkdir()
        self.assertEqual(self.reasons()["done"], "would-remove")

    def test_a_link_from_a_project_with_no_open_swarm_counts(self):
        path = self.worktree("done", "app-a1b")
        user = self.home / "user"
        subprocess.run(["git", "init", "-q", str(user)], check=True)
        (user / "src-tauri").mkdir()
        (user / "src-tauri" / "target").symlink_to(path / "src-tauri" / "target")
        self.others = {"k1": (user / "src-tauri", False, None)}
        self.assertEqual(self.reasons()["done"], "another worktree uses it")
        # Nor need an open one have an agent.
        self.others = {"k1": (user / "src-tauri", True, {"agents": [], "tickets": []})}
        self.assertEqual(self.reasons()["done"], "another worktree uses it")
        self.others = {}
        self.assertEqual(self.reasons()["done"], "would-remove")
        for told in ("beside", "elsewhere", "unsure"):
            self.assertEqual(self.reasons(cleanup.project(self.folder, **{told: [str(user)]}))["done"], "another worktree uses it", told)
        # One git can't read may have such a link in a worktree nobody can name. One that is gone has none.
        (user / ".git" / "HEAD").unlink()
        (user / "src-tauri" / "target").unlink()
        report = cleanup.project(self.folder, beside=[str(user)])
        self.assertEqual((report["items"], len(report["failed"])), ([], 1))
        self.assertIn(f"git can't list the worktrees of another project's folder: {user}", report["failed"][0])
        self.assertEqual(self.reasons(cleanup.project(self.folder, beside=[str(self.home / "gone")]))["done"], "would-remove")

    def test_any_link_near_the_top_of_another_worktree_counts(self):
        path = self.worktree("done", "app-a1b")
        user = self.home / "user"
        subprocess.run(["git", "init", "-q", str(user)], check=True)
        (user / "relay" / "deep").mkdir(parents=True)
        build = path / "src-tauri" / "target"
        for place, to, seen in (("target", build, True), ("relay/node_modules", build, True), ("built", build / "debug", True), ("other", path, True),
                                ("relay/deep/target", build, False), ("around", self.home, False), (".git/target", build, False)):
            (user / place).symlink_to(to)
            self.assertEqual(self.reasons(cleanup.project(self.folder, beside=[str(user)]))["done"], "another worktree uses it" if seen else "would-remove", place)
            (user / place).unlink()
        # One that can't be looked in may hold such a link.
        (user / "relay").chmod(0)
        report = cleanup.project(self.folder, beside=[str(user)])
        (user / "relay").chmod(0o700)
        for row in (row for row in report["items"] if row["worktree"] == str(path)):
            self.assertEqual((row["action"], row["unchecked"]), ("skip", True))
            self.assertIn(str(user / "relay"), row["reason"])
        # One that leads somewhere private says nothing of this worktree, and nobody is asked to open it.
        private = self.home / "private"
        (private / "in").mkdir(parents=True)
        (user / "assets").symlink_to(private / "in")
        private.chmod(0)
        seen = self.reasons(cleanup.project(self.folder, beside=[str(user)]))["done"]
        private.chmod(0o700)
        self.assertEqual(seen, "would-remove")
        (user / "assets").unlink()
        # A checkout around someone's home isn't searched: macOS asks them about folders there.
        (user / "target").symlink_to(build)
        self.assertEqual(cleanup.links_near(str(user), {}), [str(user / "target")])
        for home in (user, user / "relay"):
            with patch.object(cleanup.Path, "home", return_value=home):
                self.assertEqual(cleanup.links_near(str(user), {}), [])

    @unittest.skipUnless(os.path.exists("/System/Volumes/Data/Users"), "only a Mac has other names for a folder")
    def test_a_link_or_an_inner_worktree_under_a_macs_other_names_counts(self):
        path = self.worktree("done", "app-a1b")
        build = path / "src-tauri" / "target"
        user = self.home / "user"
        subprocess.run(["git", "init", "-q", str(user)], check=True)
        for place in (Path("/System/Volumes/Data") / build.relative_to("/"), Path("/SYSTEM/volumes/Data") / build.relative_to("/"), Path(f"/.vol/{build.stat().st_dev}/{build.stat().st_ino}")):
            (user / "target").symlink_to(place)
            self.assertEqual(self.reasons(cleanup.project(self.folder, beside=[str(user)]))["done"], "another worktree uses it", place)
            (user / "target").unlink()
        self.ignore("busy/")
        self.assertEqual(self.reasons()["done"], "would-remove")
        self.git("worktree", "add", "-q", "-b", "busy", f"/System/Volumes/Data{path}/busy")
        self.assertIn(f"/System/Volumes/Data{path}/busy", self.git("worktree", "list"))
        self.assertEqual(self.reasons()["done"], "another worktree is inside it")

    def ignore(self, line):
        exclude = self.repo / ".git" / "info" / "exclude"
        exclude.parent.mkdir(exist_ok=True)
        with exclude.open("a") as file:
            file.write(line + "\n")

    def test_a_worktree_with_a_projects_folder_inside_it_is_kept(self):
        path = self.worktree("done", "app-a1b")
        self.ignore("app")
        def seen(folder):
            return self.reasons(cleanup.project(self.folder, beside=[str(folder)]))["done"]
        self.assertEqual(seen(path / "app"), "would-remove", "a folder no longer there")
        (path / "app").mkdir()
        self.assertEqual(seen(path / "app"), "a project's folder is inside it")
        (self.home / "link").symlink_to(path / "app")
        self.assertEqual(seen(self.home / "link"), "a project's folder is inside it")
        self.assertEqual(seen(path), "would-remove")
        (self.home / "saved").symlink_to(path)
        self.assertEqual(seen(self.home / "saved"), "would-remove")
        # Saved through a link in the worktree, it is somewhere else, and what it links to is in use.
        (path / "app").rmdir()
        project = self.home / "elsewhere"
        project.mkdir()
        (path / "app").symlink_to(project)
        self.assertEqual(seen(path / "app"), "would-remove")
        (project / "node_modules").symlink_to(path / "src-tauri" / "target")
        self.assertEqual(seen(path / "app"), "another worktree uses it")

    def test_a_link_counts_when_the_folder_that_holds_it_has_this_ones_name_in_other_case(self):
        # Two folders on a disk that tells case apart.
        leads = {"leads": [("/v/fix", "/v/Fix/src-tauri/target")]}
        self.assertTrue(cleanup.used_elsewhere(leads, "/v/Fix/src-tauri/target"))

    @unittest.skipUnless(hasattr(cleanup.fcntl, "F_GETPATH"), "only a Mac gives a folder its on-disk name")
    def test_a_worktree_listed_in_another_case_does_not_count_as_using_itself(self):
        (self.repo / "wt").mkdir()
        if not (self.repo / "WT").is_dir():
            self.skipTest("needs a disk that treats letter case as the same name")
        path = self.worktree("done", "app-a1b", parent="WT")
        self.assertIn(str(path), self.git("worktree", "list", "--porcelain"))
        self.assertNotEqual(str(path), cleanup.one_name(path))
        self.assertEqual(self.reasons()["done"], "would-remove")

    def test_a_worktrees_own_links_dont_keep_it_wherever_it_is(self):
        bare = self.home / "b.git"
        subprocess.run(["git", "clone", "-q", "--bare", str(self.repo), str(bare)], check=True)
        inside = bare / "done"
        subprocess.run(["git", "-C", str(bare), "worktree", "add", "-q", "--detach", str(inside)], check=True)
        (inside / "CLAUDE.md").symlink_to("AGENTS.md")
        self.assertEqual(cleanup.links_near(str(bare), {str(inside)}), [])
        self.assertEqual(cleanup.links_near(str(inside), {str(inside)}), [str(inside / "CLAUDE.md")])

    def test_a_worktree_with_another_one_inside_it_is_kept(self):
        # Node looks for packages in the folders around it, so that one can use this one's with no link.
        path = self.worktree("done", "app-a1b")
        self.ignore("busy/")
        self.assertEqual(self.reasons()["done"], "would-remove")
        self.git("worktree", "add", "-q", "-b", "busy", str(path / "busy"))
        self.assertEqual(self.reasons()["done"], "another worktree is inside it")
        shutil.rmtree(path / "busy")
        self.assertEqual(self.reasons()["done"], "would-remove")

    def test_a_package_link_anywhere_into_a_worktree_keeps_it(self):
        # The package it leads to loads its own packages from that worktree.
        path, other = self.worktree("done", "app-a1b"), self.worktree("open", "app-open")
        (path / "packages").mkdir()
        (other / "node_modules" / "@us").mkdir(parents=True)
        for link in ("foo", "@us/foo"):
            (other / "node_modules" / link).symlink_to(path / "packages")
            self.assertEqual(self.reasons()["done"], "another worktree uses it", link)
            (other / "node_modules" / link).unlink()
        # One that leads somewhere private says nothing of this worktree.
        private = self.home / "private"
        (private / "in").mkdir(parents=True)
        (other / "node_modules" / "foo").symlink_to(private / "in")
        private.chmod(0)
        seen = self.reasons()["done"]
        private.chmod(0o700)
        self.assertEqual(seen, "would-remove")

    def test_a_repo_of_another_login_is_listed(self):
        real = subprocess.run
        def as_theirs(args, **kw):
            return real(args, **{**kw, "env": {**kw["env"], "GIT_TEST_ASSUME_DIFFERENT_OWNER": "1",
                                                       # Some machines, CI's among them, trust every folder.
                                                       "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_SYSTEM": os.devnull}})
        with patch.object(cleanup, "run", self.real_run), patch.object(cleanup.subprocess, "run", as_theirs):
            with self.assertRaises(subprocess.CalledProcessError):
                cleanup.run(["git", "-C", str(self.repo), "status"], "/")
            self.assertEqual([tree["path"] for tree in cleanup.listed(str(self.repo), "/")], [str(self.repo)])

    def test_a_link_from_a_worktree_of_a_bare_repo_counts(self):
        path = self.worktree("done", "app-a1b")
        bare, later = self.home / "b.git", self.home / "later"
        subprocess.run(["git", "clone", "-q", "--bare", str(self.repo), str(bare)], check=True)
        subprocess.run(["git", "-C", str(bare), "worktree", "add", "-q", "-b", "later", str(later)], check=True)
        (later / "src-tauri").mkdir(exist_ok=True)
        (later / "src-tauri" / "target").symlink_to(path / "src-tauri" / "target")
        self.assertEqual(self.reasons()["done"], "would-remove")
        self.assertEqual(self.reasons(cleanup.project(self.folder, beside=[str(bare)]))["done"], "another worktree uses it")
        self.others = {"k1": (bare, True, {"agents": [{"agent": {"name": "b", "cwd": str(bare)}}], "tickets": []})}
        self.assertEqual(self.reasons()["done"], "another worktree uses it")

    def test_a_ticket_may_name_a_worktree_whose_name_has_no_letters(self):
        path = self.worktree("+", "app-a1b")
        self.assertEqual(self.reasons()[path.name], "would-remove")
        self.waiting = [{"status": "queued", "text": "build in wt/+"}]
        self.assertEqual(self.reasons()[path.name], "a waiting ticket or scheduled command may name it")

    def test_a_ticket_that_names_the_branch_of_a_detached_or_rebasing_worktree_counts(self):
        path = self.worktree("done", "app-a1b")
        self.prs[0]["headRefName"] = "fix-login"
        self.git("checkout", "-q", "--detach", at=path)
        self.assertEqual(self.reasons()["done"], "would-remove")
        self.waiting = [{"status": "queued", "text": "finish branch fix-login"}]
        self.assertEqual(self.reasons()["done"], "a waiting ticket or scheduled command names it")
        self.waiting = []
        for name in ("rebase-merge", "rebase-apply"):
            state = Path(self.git("rev-parse", "--absolute-git-dir", at=path)) / name
            state.mkdir()
            self.assertEqual(self.reasons()["done"], "a rebase is under way in it")
            state.rmdir()

    def test_a_ticket_that_names_it_in_code_or_a_link_counts(self):
        path = self.worktree("d&ne", "app-a1b")
        for text, reason in ((r"see\nd&ne now", "names"), (r"see\\td&ne", "names"), ("wt%2Fd%2526ne", "names"), ("x/d&amp;ne", "names"), ("x%2Fd%26amp%3Bne", "names"),
                             (r"x/d\u0026ne", "names"), (r"\u003cd&ne\u003e", "names"), (r"x\x1bd&ne", "names"),
                             ("\x1b[1md&ne\x1b[0m", "names"), (r"\u001b[1;31md&ne", "names"), (r"\033[1md&ne", "names"), (r"\e[1md&ne", "names"), ("see and one", "")):
            self.waiting = [{"status": "queued", "text": text}]
            self.assertEqual(self.reasons()[path.name], "a waiting ticket or scheduled command names it" if reason else "would-remove", text)

    def test_a_checkout_that_holds_a_project_kept_elsewhere_or_unknown_is_left_alone(self):
        path = self.worktree("done", "app-a1b")
        for place in (path, self.repo, self.home):
            report = cleanup.project(self.folder, elsewhere=[str(place)])
            self.assertEqual((report["items"], report["failed"], report["left_alone"]), ([], [], ["acme/app"]), place)
            report = cleanup.project(self.folder, unsure=[str(place)])
            self.assertEqual((report["items"], report["failed"]), ([], [f"acme/app: a project Yoke can't tell enough about has its folder in it: {place}"]))
            report = cleanup.project(self.folder, apply=True, only=str(path), manifest=self.home / "m.jsonl", unsure=[str(place)])
            self.assertNotIn("removed", [row["action"] for row in report["items"]])
        # One git can't read holds up all: a link from another worktree of its checkout would go unseen.
        broken = self.home / "broken"
        broken.mkdir()
        (broken / ".git").write_text("gitdir: /nowhere\n")
        self.others = {"k1": (broken, False, None)}
        looks = [self.look()]
        self.others = {}
        looks += [cleanup.project(self.folder, elsewhere=[str(broken)]), cleanup.project(self.folder, unsure=[str(broken)])]
        for report in looks:
            self.assertEqual((report["items"], report["failed"]), ([], [f"acme/app: git can't list the worktrees of another project's folder: {broken}"]))
        self.others = {"k1": (self.home, True, {"agents": [{"agent": {"name": "b", "cwd": str(broken)}}], "tickets": []})}
        report = self.look()
        self.assertEqual((report["items"], report["failed"]), ([], [f"acme/app: git can't list the worktrees of an agent's folder: {broken}"]))
        self.others = {}
        # One this login can't open may be a link into any checkout, so all wait, and say why.
        private = self.home / "private"
        private.mkdir()
        (private / "project").symlink_to(path)
        private.chmod(0)
        shut = str(private / "project")
        self.others = {"k1": (shut, False, None)}
        looks = [self.look()]
        self.others = {}
        looks += [cleanup.project(self.folder, elsewhere=[shut]), cleanup.project(self.folder, unsure=[shut])]
        private.chmod(0o700)
        for report in looks:
            self.assertEqual((report["items"], report["failed"]), ([], [f"acme/app: this login can't open a folder that may lead into it: {shut}"]))
        away = [str(self.home / "away")]
        self.assertEqual(self.reasons(cleanup.project(self.folder, elsewhere=away, unsure=away))["done"], "would-remove")

    def test_names_are_read_the_same_whatever_the_locale(self):
        path, other = self.worktree("done", "app-a1b"), self.worktree("é中", "app-open")
        shutil.rmtree(other / "src-tauri" / "target")
        (other / "src-tauri" / "target").symlink_to(path / "src-tauri" / "target")
        code = ("import sys, importlib.util as u; s = u.spec_from_file_location('c', sys.argv[1]); c = u.module_from_spec(s); s.loader.exec_module(c); "
                "print(ascii([t['path'] for t in c.worktrees(c.run(['git', '-C', sys.argv[2], 'worktree', 'list', '--porcelain', '-z'], '/'))]))")
        said = {place: subprocess.run([sys.executable, "-B", "-c", code, cleanup.__file__, str(self.repo)], check=True, capture_output=True, text=True,
                                      env={**os.environ, "LC_ALL": place}).stdout for place in ("en_US.UTF-8", "en_US.ISO8859-1", "ja_JP.SJIS", "C")}
        self.assertEqual(set(said.values()), {said["en_US.UTF-8"]})
        self.assertIn(ascii(other.name)[1:-1], said["en_US.UTF-8"])

    @unittest.skipUnless(os.path.exists("/System/Volumes/Data/Users"), "only a Mac has two names for a folder")
    def test_the_other_name_a_mac_has_for_a_folder_hides_no_use_of_it(self):
        path, other = self.worktree("done", "app-a1b"), self.worktree("other", "app-open")
        self.assertEqual(self.reasons()["done"], "would-remove")
        info = path.stat()
        for name in (f"/System/Volumes/Data{path}", f"/.vol/{info.st_dev}/{info.st_ino}"):
            with self.subTest(name=name):
                link = other / "node_modules"
                link.symlink_to(name + "/src-tauri/target")
                self.assertEqual(self.reasons()["done"], "another worktree uses it")
                link.unlink()
                # One that leads to what isn't there yet, in it.
                link.symlink_to(name + "/src-tauri/target/gone")
                self.assertEqual(self.reasons()["done"], "another worktree uses it")
                link.unlink()
                self.agents.append({"agent": {"name": "b", "cwd": name + "/src-tauri"}})
                self.assertEqual(self.reasons()["done"], "an agent or scheduled command works in it")
                self.agents.pop()
        # lsof writes the short name, so a process in a worktree git has under the long one can't be seen.
        moved = f"{self.folder}/wt/moved"
        self.trackers["/System/Volumes/Data" + str(self.folder)] = self.trackers[str(self.folder)]
        self.folder = Path(f"/System/Volumes/Data{self.folder}")
        self.folder.joinpath("wt").mkdir()
        self.git("worktree", "move", str(path), f"/System/Volumes/Data{moved}")
        self.open_paths = [moved + "/src-tauri/target/big"]
        self.assertEqual(self.reasons()["moved"], "main, shared cache, or indirect path")

    def test_removing_takes_only_the_one_worktree_named_and_measures_its_disk(self):
        one, two = self.worktree("one", "app-a1b"), self.worktree("two", "app-a1b")
        manifest = self.home / "m.jsonl"
        report = cleanup.project(self.folder, apply=True, only=str(one), manifest=manifest)
        self.assertEqual([(row["worktree"], row["action"]) for row in report["items"]], [(str(one), "removed")])
        self.assertFalse((one / "src-tauri" / "target").exists())
        self.assertTrue((two / "src-tauri" / "target" / "big").exists())
        self.assertEqual(sorted(report["free_bytes"]), ["after", "before"])
        self.assertEqual(self.git("status", "--porcelain", at=one), "")

    def test_a_task_reopened_after_the_look_keeps_its_output(self):
        one = self.worktree("one", "app-a1b")
        self.assertEqual(self.reasons()["one"], "would-remove")
        self.trackers[str(self.folder)][0]["status"] = "open"
        report = cleanup.project(self.folder, apply=True, only=str(one), manifest=self.home / "m.jsonl")
        self.assertEqual(self.reasons(report)["one"], "work is not a closed task")
        self.assertTrue((one / "src-tauri" / "target" / "big").exists())

    def test_removing_needs_a_worktree_named_and_a_manifest(self):
        with self.assertRaises(ValueError):
            cleanup.project(self.folder, apply=True, manifest=self.home / "m.jsonl")
        with self.assertRaises(ValueError):
            cleanup.project(self.folder, apply=True, only=str(self.repo / "wt" / "one"))

    def test_the_swarm_named_is_the_one_asked(self):
        self.worktree("done", "app-a1b")
        cleanup.project(self.folder, swarms=["blue"])
        asked = [args for args in self.asked if args[0] == "kitchen"]
        self.assertEqual({tuple(args[1:4]) for args in asked}, {("ls",), ("status", "--kitchen", "blue")})

    def test_a_second_stop_does_not_cut_short_what_puts_the_folder_back(self):
        path = self.worktree("done", "app-a1b")
        for one in (signal.SIGTERM, signal.SIGHUP):
            self.addCleanup(signal.signal, one, signal.getsignal(one))
        cleanup.end_cleanly()
        rename = os.rename
        def told(old, new, *rest, **more):
            # Once as the folder is set aside, and again as it is about to go back.
            if not str(new).startswith(".yoke-cleanup-"):
                os.kill(os.getpid(), signal.SIGTERM)
            rename(old, new, *rest, **more)
            if str(new).startswith(".yoke-cleanup-"):
                os.kill(os.getpid(), signal.SIGTERM)
        with patch.object(cleanup.os, "rename", side_effect=told) as renamed:
            report = cleanup.project(self.folder, apply=True, only=str(path), manifest=self.home / "m.jsonl")
        self.assertEqual(renamed.call_count, 2)
        self.assertEqual(self.ended(path, report), [("skip", "stopped before anything in it was removed")])

    def test_a_first_stop_while_a_kept_folder_goes_back_waits_until_it_is_back(self):
        path = self.worktree("done", "app-a1b")
        for one in (signal.SIGTERM, signal.SIGHUP):
            self.addCleanup(signal.signal, one, signal.getsignal(one))
        cleanup.end_cleanly()
        rename = os.rename
        def told(old, new, *rest, **more):
            if str(new).startswith(".yoke-cleanup-"):
                rename(old, new, *rest, **more)
                self.open_paths = [str(path / "src")]  # so the last check keeps it
            else:
                os.kill(os.getpid(), signal.SIGTERM)
                rename(old, new, *rest, **more)
        with patch.object(cleanup.os, "rename", side_effect=told):
            report = cleanup.project(self.folder, apply=True, only=str(path), manifest=self.home / "m.jsonl")
        self.assertEqual(self.ended(path, report), [("skip", "stopped before anything in it was removed")])

    def test_a_stop_while_what_a_failed_removal_left_goes_back_says_part_may_be_gone(self):
        path = self.worktree("done", "app-a1b")
        for one in (signal.SIGTERM, signal.SIGHUP):
            self.addCleanup(signal.signal, one, signal.getsignal(one))
        cleanup.end_cleanly()
        rename = os.rename
        def told(old, new, *rest, **more):
            if not str(new).startswith(".yoke-cleanup-"):
                os.kill(os.getpid(), signal.SIGTERM)
            rename(old, new, *rest, **more)
        def fails(_path):
            raise OSError("disk")
        fails.avoids_symlink_attacks = True
        with patch.object(cleanup.os, "rename", side_effect=told), patch.object(cleanup.shutil, "rmtree", fails):
            report = cleanup.project(self.folder, apply=True, only=str(path), manifest=self.home / "m.jsonl")
        self.assertEqual(self.ended(path, report), [("error", "stopped partway: part of it may be gone")])

    def test_a_stop_that_came_before_the_run_began_still_ends_it(self):
        path = self.worktree("done", "app-a1b")
        (self.home / ".yoke").mkdir()
        stop = self.home / ".yoke" / "build-cleanup.stop-1"
        stop.touch()
        report = cleanup.project(self.folder, apply=True, only=str(path), manifest=self.home / "m.jsonl", stop=stop)
        self.assertEqual(self.ended(path, report), [("skip", "stopped before anything in it was removed")])

    def test_the_command_line_passes_every_swarm_and_an_ended_run_exits_non_zero(self):
        for one in (signal.SIGTERM, signal.SIGHUP):
            self.addCleanup(signal.signal, one, signal.getsignal(one))
        stop = self.home / "stop"
        for flags, swarms, more_folders in (([], [""], []), (["--swarm", "", "--swarm", "blue", "--elsewhere", "/a", "--unsure", "/b", "--beside", "/c"], ["", "blue"], ["/a", "/b", "/c"])):
            for more, code in (({}, 0), ({"ended": True}, 1)):
                argv = ["cleanup", "--project", str(self.folder), "--stop-file", str(stop), *flags]
                with self.subTest(flags=flags, code=code), patch.object(cleanup.sys, "argv", argv), \
                        patch.object(cleanup, "project", return_value={"items": [], **more}) as asked, contextlib.redirect_stdout(io.StringIO()):
                    self.assertEqual(cleanup.main(), code)
                self.assertEqual((asked.call_args.args[1], *asked.call_args.args[-4:]), (swarms, stop, more_folders[:1], more_folders[1:2], more_folders[2:]))

    def test_every_swarm_that_shares_the_folder_is_asked(self):
        path = self.worktree("done", "app-a1b")
        self.assertEqual(self.reasons(cleanup.project(self.folder, swarms=["", "blue"]))["done"], "would-remove")
        said = {"agents": {"agents": [{"agent": {"name": "b", "cwd": str(path)}}], "tickets": []},
                "waiting": {"agents": [], "tickets": [{"status": "queued", "text": "carry on with app-a1b"}]}}
        for what, reason in (("agents", "an agent or scheduled command works in it"), ("waiting", "a waiting ticket or scheduled command names it")):
            def second(args, cwd):
                if args[0] == "kitchen" and "blue" in args and "--full" in args:
                    return json.dumps(said[what])
                return self.fake_run(args, cwd)
            with self.subTest(what=what), patch.object(cleanup, "run", side_effect=second):
                self.assertEqual(self.reasons(cleanup.project(self.folder, swarms=["", "blue"]))["done"], reason)
        def ticket(args, cwd):
            if args[0] == "kitchen" and "blue" in args and "--metadata" in args:
                return json.dumps({"tickets": [{"id": "abcdef1234", "state": "queued"}]})
            return self.fake_run(args, cwd)
        named = self.worktree("done-abcdef12", "app-a1b")
        with patch.object(cleanup, "run", side_effect=ticket):
            self.assertEqual(self.reasons(cleanup.project(self.folder, swarms=["", "blue"]))[named.name], "active or queued ticket")
        def gone(args, cwd):
            if args[0] == "kitchen" and "blue" in args:
                raise subprocess.CalledProcessError(1, args)
            return self.fake_run(args, cwd)
        with patch.object(cleanup, "run", side_effect=gone), self.assertRaises(subprocess.CalledProcessError):
            cleanup.project(self.folder, swarms=["", "blue"])

    @unittest.skipUnless(sys.platform == "darwin", "asks the Mac which one it is")
    def test_a_mac_says_which_names_lead_to_the_same_folder(self):
        one, shut = self.home / "one", self.home / "shut"
        (shut / "in").mkdir(parents=True)
        one.mkdir()
        (self.home / "link").symlink_to(one)
        names = [str(one), str(one) + "/", str(self.home / "link"), str(self.home / "gone"), str(one / "file" / "x"), str(self.home), str(shut / "in")]
        (one / "file").touch()
        shut.chmod(0)
        try:
            with patch.object(cleanup, "run", self.real_run), patch.object(cleanup.sys, "argv", ["cleanup", "--places", *names]), \
                    contextlib.redirect_stdout(io.StringIO()) as out:
                self.assertEqual(cleanup.main(), 0)
        finally:
            shut.chmod(0o700)
        said = json.loads(out.getvalue())
        same = said["folders"][str(one)]
        self.assertEqual([said["folders"].get(name) == same for name in names], [True, True, True, False, False, False, False])
        self.assertEqual([said["folders"].get(name, "") for name in names[3:5]], [None, None])
        self.assertEqual((said["mode"], said["login"], said["unread"]), ("places", os.getuid(), [str(shut / "in")]))
        self.assertRegex(said["mac"], r"^[0-9A-F-]{36}$")

    def test_a_mac_that_does_not_say_which_one_it_is_refuses(self):
        with patch.object(cleanup, "run", return_value="nothing"), patch.object(cleanup.sys, "argv", ["cleanup", "--places", "/"]), \
                contextlib.redirect_stdout(io.StringIO()) as out:
            self.assertEqual(cleanup.main(), 1)
        self.assertEqual(json.loads(out.getvalue()), {"mode": "refused", "reason": "that Mac doesn't say which one it is"})

    def test_it_runs_from_standard_input_as_the_app_sends_it(self):
        script = Path(cleanup.__file__).read_text()
        done = subprocess.run([sys.executable, "-I", "-", "--project", str(self.home / "nowhere")],
                              input=script, capture_output=True, text=True, timeout=30)
        self.assertEqual((done.returncode, json.loads(done.stdout)["mode"]), (1, "refused"), done.stderr)


if __name__ == "__main__":
    unittest.main()
