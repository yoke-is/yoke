#!/usr/bin/env python3
"""Find a regular expression in the lines open Yoke PRs add, before a test or lint starts refusing it."""

import argparse
import importlib.util
import json
import os
import re
import subprocess
import sys
from pathlib import Path

sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("pr_overlap", Path(__file__).with_name("pr-overlap.py"))
pr_overlap = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pr_overlap)
run, fetch, fetch_missing, missing_commits = (
    pr_overlap.run, pr_overlap.fetch, pr_overlap.fetch_missing, pr_overlap.missing_commits
)

HUNK = re.compile(rb"^@@ -\S+ \+(\d+)(?:,(\d+))? @@", re.M)

LEADING_BLANK_LINES = re.compile(r"(?:\s*\n)?")


def files_at(head, paths):
    """Each path's text at that commit. Anything but a file, such as a submodule, is left out."""
    names = b"".join(b"%s:%s\n" % (head.encode(), path) for path in paths)
    output = run("git", "cat-file", "--batch", input_bytes=names).stdout
    at = 0
    for path in paths:
        end = output.index(b"\n", at)
        header = output[at:end].rsplit(b" ", 2)
        at = end + 1
        if header[-1] == b"missing":
            continue
        size = int(header[2])
        if header[1] == b"blob":
            yield path, output[at:at + size].decode("utf-8", "replace")
        at += size + 1


def changed_lines(fork, head, path):
    """Ranges of lines the PR wrote. Where it only removed lines, the two lines that now meet."""
    diff = run(
        "git", "--literal-pathspecs", "diff", "--no-ext-diff", "--no-color", "--no-renames",
        "--text", "-U0", fork, head, "--", os.fsdecode(path),
    ).stdout
    for start, count in HUNK.findall(diff):
        start, count = int(start), int(count or 1)
        yield (start, start + count - 1, 1) if count else (start, start + 1, 2)


def hits(pattern, base, head, only):
    fork = run("git", "merge-base", base, head).stdout.decode().strip()
    names = run(
        "git", "diff", "--no-renames", "--diff-filter=d", "--name-only", "-z", fork, head, "--", *only
    ).stdout
    for path, text in files_at(head, [name for name in names.split(b"\0") if name]):
        found = []
        for match in pattern.finditer(text):
            matched = match.group()
            # `^\s*call` starts on the blank lines above the call: the call's own line is the one to name.
            # A pattern that needs those blank lines keeps them.
            blank = LEADING_BLANK_LINES.match(matched).end() if matched.strip() else 0
            if not pattern.match(text, match.start() + blank):
                blank = 0
            first = text.count("\n", 0, match.start() + blank) + 1
            found.append((first, first + matched[blank:].removesuffix("\n").count("\n")))
        if not found:
            continue
        changed = list(changed_lines(fork, head, path))
        for first, last in found:
            if any(min(last, end) - max(first, start) + 1 >= needed for start, end, needed in changed):
                yield path, first, text.split("\n")[first - 1].strip()


def main():
    parser = argparse.ArgumentParser(
        description=__doc__,
        epilog="Run it in a checkout with yoke-is/yoke as origin. A match may span lines, so \\s* finds a call split "
               "over two. Exit 1 means a PR adds the pattern. Exit 2 means at least one PR couldn't be read.",
    )
    parser.add_argument("pattern", help="a Python regular expression")
    parser.add_argument("paths", nargs="*", help="only files matching these Git pathspecs, from the repository's root")
    args = parser.parse_args()
    pattern = re.compile(args.pattern, re.M)
    os.chdir(os.fsdecode(run("git", "rev-parse", "--show-toplevel").stdout.rstrip(b"\n")))
    branch = run("git", "branch", "--show-current").stdout.decode().strip()
    live_main = run("git", "ls-remote", "--exit-code", "origin", "refs/heads/main").stdout.split()[0].decode()
    if missing_commits({live_main}):
        fetch([live_main])
    prs = json.loads(run(
        "gh", "pr", "list", "--repo", "yoke-is/yoke", "--state", "open", "--limit", "1000",
        "--json", "number,title,baseRefName,baseRefOid,headRefOid,headRefName,isCrossRepository",
    ).stdout)
    if len(prs) == 1000:
        raise ValueError("the open PR list reached its limit")

    prs = [pr for pr in prs if not branch or pr["isCrossRepository"] or pr["headRefName"] != branch]
    for pr in prs:
        # A PR's recorded base can be older than the main it has merged since.
        if pr["baseRefName"] == "main":
            pr["baseRefOid"] = live_main
    unavailable = fetch_missing({pr[key] for pr in prs for key in ("baseRefOid", "headRefOid")})
    matching = unread = 0
    for pr in prs:
        try:
            if unavailable & {pr["baseRefOid"], pr["headRefOid"]}:
                raise ValueError("could not fetch its base or head")
            found = list(hits(pattern, pr["baseRefOid"], pr["headRefOid"], args.paths))
        except (OSError, ValueError, subprocess.SubprocessError) as error:
            print(f"#{pr['number']} NOT READ: {error}")
            unread += 1
            continue
        if found:
            matching += 1
            print(f"#{pr['number']} {pr['title']}")
        for path, line, text in found:
            print(f"  {os.fsdecode(path)}:{line}: {text[:160]}")
    print(f"Read {len(prs) - unread} open PRs, {matching} add the pattern, {unread} not read")
    return 2 if unread else int(matching > 0)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, KeyError, IndexError, re.error, subprocess.SubprocessError) as error:
        print(f"Scan incomplete: {error}", file=sys.stderr)
        if getattr(error, "stderr", None):
            sys.stderr.write(os.fsdecode(error.stderr))
        sys.exit(2)
