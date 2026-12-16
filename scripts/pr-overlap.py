#!/usr/bin/env python3
"""Trial-merge committed HEAD with open Yoke PRs that touch the same file paths."""

import argparse
import itertools
import json
import os
import subprocess
import sys
import time


def run(*args, input_bytes=None, check=True, timeout=60):
    return subprocess.run(
        args, input=input_bytes, capture_output=True, check=check, timeout=timeout
    )


def changed_files(base, head):
    output = run("git", "diff", "--no-relative", "--no-renames", "--name-only", "-z", f"{base}...{head}").stdout
    return set(output.split(b"\0")) - {b""}


def missing_commits(commits):
    requested = "".join(f"{commit}\n" for commit in sorted(commits)).encode()
    known = run("git", "cat-file", "--batch-check", input_bytes=requested).stdout
    return [line.split()[0].decode() for line in known.splitlines() if line.endswith(b" missing")]


def fetch(commits, *, timeout=60):
    # Fetch objects without updating branches, remote-tracking refs or FETCH_HEAD.
    run(
        "git", "fetch", "--quiet", "--no-tags", "--no-write-fetch-head",
        "--no-auto-maintenance", "--refmap=", "--", "origin", *commits, timeout=timeout,
    )


def fetch_missing(commits):
    missing = missing_commits(commits)
    if not missing:
        return set()
    try:
        fetch(missing)
        return set()
    except subprocess.SubprocessError:
        # A PR may have moved since the snapshot. Recover available objects within a fixed budget.
        deadline = time.monotonic() + 20
        for commit in missing_commits(missing):
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            try:
                fetch([commit], timeout=min(5, remaining))
            except subprocess.SubprocessError:
                continue
    return set(missing_commits(missing))


def trial_merge(left, right):
    result = run("git", "merge-tree", "--write-tree", "--name-only", "-z", left, right, check=False)
    if result.returncode not in (0, 1):
        result.check_returncode()
    if result.returncode == 0:
        return None
    # The tree ID comes first, and a blank field separates paths from Git's messages.
    return set(itertools.takewhile(bool, result.stdout.split(b"\0")[1:]))


def path_list(paths):
    return ", ".join(json.dumps(os.fsdecode(path)) for path in sorted(paths)) or "(paths unavailable)"


def main():
    argparse.ArgumentParser(
        description=__doc__,
        epilog="Run from the branch's checkout with yoke-is/yoke as origin, "
               "before opening a PR or asking for review. "
               "Exit 1 means a merge conflict. Exit 2 means an incomplete check, "
               "even if some trial merges finished and found conflicts.",
    ).parse_args()
    head = run("git", "rev-parse", "HEAD").stdout.decode().strip()
    branch = run("git", "branch", "--show-current").stdout.decode().strip()
    live_main = run("git", "ls-remote", "--exit-code", "origin", "refs/heads/main").stdout.split()[0].decode()
    if missing_commits({live_main}):
        fetch([live_main])
    prs = json.loads(run(
        "gh", "pr", "list", "--repo", "yoke-is/yoke", "--state", "open", "--limit", "1000",
        "--json", "number,baseRefOid,headRefOid,headRefName,isCrossRepository",
    ).stdout)
    if len(prs) == 1000:
        raise ValueError("the open PR list reached its limit")

    prs = [
        pr for pr in prs
        if pr["headRefOid"] != head and (pr["isCrossRepository"] or pr["headRefName"] != branch)
    ]
    unavailable = fetch_missing({pr[key] for pr in prs for key in ("baseRefOid", "headRefOid")})
    ancestry = run("git", "merge-base", "--is-ancestor", live_main, head, check=False)
    if ancestry.returncode == 1:
        print("HEAD is behind current main. Update your branch and re-run to see which conflicts remain.")
    else:
        ancestry.check_returncode()
    mine = changed_files(live_main, head)
    checked = conflicts = skipped = 0
    for pr in prs:
        other = pr["headRefOid"]
        base = pr["baseRefOid"]
        if base in unavailable or other in unavailable:
            print(f"#{pr['number']} skipped: could not fetch its base or head")
            skipped += 1
            continue
        if not mine.intersection(changed_files(base, other)):
            continue
        checked += 1
        paths = trial_merge(head, other)
        if paths is None:
            print(f"#{pr['number']} clean")
            continue
        conflicts += 1
        baseline = trial_merge(live_main, other)
        on_main = f"main also conflicts in {path_list(baseline)}" if baseline is not None else "main merges cleanly"
        print(f"#{pr['number']} conflicts in {path_list(paths)} ({on_main})")
    print(f"Checked {checked} overlapping PRs, {conflicts} with conflicts")
    return 2 if skipped else int(conflicts > 0)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, KeyError, IndexError, subprocess.SubprocessError) as error:
        print(f"Trial merge incomplete: {error}", file=sys.stderr)
        if getattr(error, "stderr", None):
            sys.stderr.write(os.fsdecode(error.stderr))
        sys.exit(2)
