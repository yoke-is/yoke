#!/usr/bin/env python3
"""Remove generated output only from proven-retired, inactive worktrees; dry-run by default."""
from __future__ import annotations

import argparse
import contextlib
import fcntl
import functools
import html
import io
import json
import os
from pathlib import Path
from urllib.parse import unquote
import re
import shutil
import signal
import stat
import subprocess
import sys
import threading
import time
import tempfile
import unicodedata

DAY = 24 * 60 * 60
ARTIFACTS = ("src-tauri/target", "node_modules")
# What Yoke writes in place of a task id's prefix (src/beadReferenceLogic.ts).
KINDS = ("task", "epic", "bug", "feature", "chore")
# What people write after one of those that names no task. A task's own letters can look like any other word.
WORDS = frozenset("""alias assignee audit aware bar based branch change changes chat complete detail details discussion driven
fix fixes flag flags free gated label level list lists media name only page panel pill related report request set specific
sync title tracker wide x""".split())
# The file each tool leaves in what it made. A directory without it may hold something a person put
# there, whatever its name and .gitignore say, so it is kept.
MADE_BY = {"src-tauri/target": "CACHEDIR.TAG", "node_modules": ".package-lock.json"}
# How many artifacts one run removes at most, unless --most says otherwise.
MOST = 20


class Kept(ValueError):
    """An answer: this must stay. Any other error means it couldn't be told, which a report says."""


class Partway(SystemExit):
    """Told to end once files were already going."""


def run(args, cwd):
    out = subprocess.run(args, cwd=cwd, env={**{key: value for key, value in os.environ.items() if not key.startswith("GIT_")}, "GIT_OPTIONAL_LOCKS": "0"},
                          stdin=subprocess.DEVNULL, capture_output=True, timeout=30, check=True).stdout
    # A Mac's names are UTF-8 whatever its locale says, and one may hold a carriage return.
    return io.TextIOWrapper(io.BytesIO(out), encoding="utf-8", errors="surrogateescape", newline="").read()


def worktrees(text):
    rows = []
    for field in text.split("\0"):
        if field.startswith("worktree "):
            rows.append({"path": field[9:], "head": None, "branch": None, "locked": False, "main": not rows})
        elif rows and (field == "locked" or field.startswith("locked ")):
            rows[-1]["locked"] = True
        elif rows and field.startswith("HEAD "):
            rows[-1]["head"] = field[5:]
        elif rows and field.startswith("branch refs/heads/"):
            rows[-1]["branch"] = field[len("branch refs/heads/"):]
    return rows


def process_rows(text):
    rows = {}
    for line in text.splitlines():
        fields = line.strip().split(None, 4)
        if len(fields) != 5:
            raise ValueError("unreadable process table")
        pid, parent, uid = map(int, fields[:3])
        if uid != os.getuid() and not fields[3].startswith("Z") and Path(fields[4]).name in ("claude", "codex", "kitchen"):
            raise RuntimeError("another user has a live cook; process visibility is insufficient")
        if uid == os.getuid() and not fields[3].startswith("Z"):
            rows[pid] = parent
    return rows


def written(name):
    """A name as it is, from how lsof writes it. A character its locale can't print is given byte by
    byte (\\xc3\\xa9 for an accent under LC_ALL=C), and a backslash in the name itself is doubled."""
    def byte(match):
        said = match.group(1)
        if len(said) == 3:
            return bytes.fromhex(said[1:].decode())
        if said not in ESCAPED:
            raise ValueError("a name in the list of open files can't be read")
        return ESCAPED[said]
    return os.fsdecode(re.sub(rb"\\(x[0-9a-f]{2}|.|$)", byte, os.fsencode(name), flags=re.DOTALL))


ESCAPED = {b"\\": b"\\", b"b": b"\b", b"f": b"\f", b"n": b"\n", b"r": b"\r", b"t": b"\t"}


def process_paths(text):
    rows = {}
    pid = descriptor = kind = None
    named = True
    cwd = set()
    # Every file has a line with its name, an empty one too, so one without it was cut off there.
    cut = ValueError("the list of open files was cut off")
    if text and not text.endswith("\n"):
        raise cut
    # Not splitlines: a path may hold one of the other characters that ends a line there.
    for line in text.removesuffix("\n").split("\n") if text else ():
        if line[:1] in ("p", "f") and not named:
            raise cut
        named = line[:1] != "f" and (named or line[:1] == "n")
        if line.startswith("p"):
            pid = int(line[1:])
            rows.setdefault(pid, [])
            descriptor = kind = None
        elif pid is None or line[:1] not in ("f", "t", "n"):
            raise ValueError("unreadable list of open files")
        elif line.startswith("f"):
            descriptor, kind = line[1:], None
        elif line.startswith("t"):
            kind = line[1:]
        elif line[1:].startswith("/"):
            rows[pid].append(written(line[1:]))
            if descriptor == "cwd":
                cwd.add(pid)
        elif not kind and line.endswith(("FD unavailable", "process unavailable")):
            pass  # closed, or its process over, while the list was made
        elif kind in (None, "", "REG", "DIR", "LINK") and line != "n(revoked)":
            # A socket or a pipe has no path. A file always has: one not given can't be placed.
            raise ValueError("a process has a file open whose path is unknown")
    if not named:
        raise cut
    return rows, cwd


def activity(cwd):
    """Every path a live process of this user has open or works in."""
    before = process_rows(run(["ps", "-ax", "-o", "pid=,ppid=,uid=,stat=,comm="], cwd))
    result = subprocess.run(["lsof", "-nP", "-a", "-u", str(os.getuid()), "-Fpftn"], cwd=cwd, stdin=subprocess.DEVNULL,
                            capture_output=True, encoding="utf-8", errors="surrogateescape", timeout=30)
    if result.returncode or result.stderr.strip():
        raise RuntimeError("process-file visibility is incomplete")
    paths, visible = process_paths(result.stdout)
    after = process_rows(run(["ps", "-ax", "-o", "pid=,ppid=,uid=,stat=,comm="], cwd))
    if os.getpid() not in before.keys() & after.keys():
        raise RuntimeError("the list of processes is cut short")  # this one is surely running
    missing = (before.keys() & after.keys()) - visible - {os.getpid()}
    if missing:
        raise RuntimeError(f"working files unavailable for {len(missing)} persistent processes")
    return [path for pid, items in paths.items() if pid != os.getpid() for path in items]


def merged_prs(snapshot, tree):
    """Every merged PR whose head is exactly this checkout's commit, whatever its branch: one into main and
    one into another branch, say. An empty list when the checkout has a branch and no such PR is of it."""
    prs = [pr for pr in snapshot["prs"] if pr.get("mergedAt") and pr.get("headRefOid") == tree["head"]]
    return prs if tree["branch"] is None or any(pr.get("headRefName") == tree["branch"] for pr in prs) else []


@functools.lru_cache(maxsize=None)
def spelled(path):
    """A path as a Mac's disk compares names: neither letter case nor how an accent is written counts.
    On a disk that does tell them apart this only keeps more."""
    return unicodedata.normalize("NFD", unicodedata.normalize("NFD", path).casefold())


def under(path, parent):
    path, parent = spelled(path), spelled(parent)
    return path == parent or path.startswith(parent + os.sep)


def there(path):
    """What has this name, or None. Raises when that can't be told, where os.path and some versions of
    pathlib answer that nothing does."""
    try:
        return os.lstat(path)
    except (FileNotFoundError, NotADirectoryError):
        return None


def one_name(path):
    """Where a path leads, by the one name the system gives that place, which is what lsof writes. Beside
    links, a Mac has names realpath leaves as they are: /System/Volumes/Data/Users is /Users."""
    path = Path(os.path.realpath(path))
    near = next(place for place in (path, *path.parents) if (info := there(place)) and stat.S_ISDIR(info.st_mode))
    if not hasattr(fcntl, "F_GETPATH"):
        return str(path)
    fd = os.open(near, os.O_RDONLY)
    try:
        name = os.fsdecode(fcntl.fcntl(fd, fcntl.F_GETPATH, bytes(1024)).rstrip(b"\0"))
    finally:
        os.close(fd)
    return str(Path(name) / path.relative_to(near))


class Reader:
    def __init__(self, root, repo, github_repo, retired=()):
        self.root, self.repo, self.github_repo = root, repo, github_repo
        # A worktree outside every one of these is never touched.
        self.managed = (root,)
        # The disk whose free space a run reports.
        self.disk = root
        # What tells kitchen each swarm whose agents and tickets count; nothing for the folder's own.
        self.swarms = ([],)
        self.retired = {}
        for binding in retired:
            name, separator, issue = str(binding).rpartition("=")
            if not separator or not name or not re.fullmatch(r"[\w.-]+", issue):
                raise ValueError("retired worktree requires PATH=ISSUE")
            path = spelled(str((root / name).resolve()))
            if path in self.retired and self.retired[path] != issue:
                raise ValueError("conflicting retirement task bindings")
            self.retired[path] = issue
        self._quarantine = None

    def issues(self):
        return json.loads(run(["bd", "list", "--all", "--limit", "0", "--json"], self.root))

    def cited(self, _snapshot, _tree):
        """Tasks this checkout belongs to besides the one its folder is named after."""
        return []

    def snapshot(self):
        issues = self.issues()
        said = [json.loads(run(["kitchen", "status", *which, "--metadata"], self.root)) for which in self.swarms]
        prs = json.loads(run(["gh", "pr", "list", "--repo", self.github_repo, "--state", "merged",
                             "--limit", "1000", "--json", "number,headRefName,headRefOid,mergedAt,baseRefName"], self.root))
        if not isinstance(issues, list) or any(not isinstance(one, dict) or not isinstance(one.get("tickets"), list) for one in said) or not isinstance(prs, list):
            raise ValueError("ownership metadata is unavailable")
        if any(not isinstance(row, dict) or not isinstance(row.get("id"), str) for row in issues):
            raise ValueError("issue identities are unavailable")
        listed_tickets = [ticket for one in said for ticket in one["tickets"]]
        if any(not isinstance(row, dict) for row in listed_tickets + prs):
            raise ValueError("ticket or PR metadata is unreadable")
        tickets = set()
        for ticket in listed_tickets:
            if ticket.get("state") not in ("completed", "interrupted"):
                token = ticket.get("id")
                if not isinstance(token, str) or not token:
                    raise ValueError("active ticket identity is unavailable")
                tickets.add(token)
        paths = activity(self.root)
        return {"worktrees": worktrees(run(["git", "-C", str(self.repo), "worktree", "list", "--porcelain", "-z"], self.root)),
                "issues": {row["id"]: row for row in issues}, "prs": prs, "tickets": tickets,
                "paths": paths}

    def holds(self, tree):
        """Whether the folder there is the worktree git lists: one deleted by hand stays listed, and
        another clone's, or another of this repo's, can have its place since."""
        def told(place, *more):
            said = run(["git", "-C", str(place), "rev-parse", "--git-common-dir", *more], self.root).rstrip("\n").split("\n")
            return [os.path.realpath(os.path.join(place, said[0])), *said[1:]]
        return told(tree["path"], "HEAD", "--symbolic-full-name", "HEAD") == [
            *told(self.repo), tree["head"], f"refs/heads/{tree['branch']}" if tree["branch"] else "HEAD"]

    def checkout(self, path):
        status_args = ["git", "-C", str(path), "status", "--porcelain=v1", "--untracked-files=all"]
        if self._quarantine is not None:
            relative = self._quarantine.relative_to(path)
            if not relative.name.startswith(".yoke-cleanup-"):
                raise ValueError("invalid owned quarantine")
            # The claimed artifact was ignored before its temporary rename. Exclude exactly
            # that verified owned path, never another untracked file or a general wildcard.
            status_args += ["--", ".", ":(exclude)" + relative.as_posix()]
        if run(status_args, self.root):
            return None
        files = run(["git", "-C", str(path), "ls-files", "-z"], self.root).split("\0")
        if any(name == artifact or name.startswith(artifact + "/") for name in files for artifact in ARTIFACTS):
            raise Kept("artifact contains tracked files")
        gitdir = Path(run(["git", "-C", str(path), "rev-parse", "--absolute-git-dir"], self.root).strip())
        latest = 0
        for item in [path / name for name in files if name] + [gitdir / "index", gitdir / "HEAD"]:
            info = there(item)
            if info is None:  # git calls a checkout clean that was told to leave some of its files out
                raise Kept("a tracked file isn't on disk")
            latest = max(latest, info.st_mtime, info.st_ctime)
        return latest


def by_name(names):
    return [["--kitchen", name] if name else [] for name in names]


def on_this_mac(folder):
    """Every swarm there is on this Mac, whichever project it is of: what tells kitchen each one that is
    open, the folders of those that aren't, whose agents and tickets nobody can tell, every one's, and
    their names."""
    said = json.loads(run(["kitchen", "ls"], folder))
    rows = said.get("kitchens") if isinstance(said, dict) else None
    if not isinstance(rows, list) or any(not isinstance(row, dict) or not isinstance(row.get("id"), str) or not isinstance(row.get("cwd"), str)
                                         or not isinstance(row.get("name"), str) or not isinstance(row.get("running"), bool) for row in rows):
        raise ValueError("this Mac's swarms are unavailable")
    return [["--kitchen-id", row["id"]] for row in rows if row["running"]], [row["cwd"] for row in rows if not row["running"]], [row["cwd"] for row in rows], [row["name"] for row in rows]


def claims_from(name):
    """The folder a swarm's agents claim their tasks in when it isn't their own, or None: the second
    line of a file, read as the claim command reads it (CLAIM_AS in src-tauri/src/preamble.rs)."""
    if "/" in name:
        raise ValueError(f"the tracker swarm {name} claims from can't be told from its name")
    place = Path.home() / ".yoke" / "claims" / name
    try:
        if not stat.S_ISREG(place.stat().st_mode):
            return None
        lines = place.read_bytes().split(b"\n")
    except (FileNotFoundError, NotADirectoryError):
        return None
    except OSError:
        raise ValueError(f"what swarm {name} claims from can't be read") from None
    folder = os.fsdecode(lines[1]).strip(" \t") if len(lines) > 1 else ""
    if folder and (not folder.startswith("/") or ".." in folder.split("/")):
        raise ValueError(f"the tracker swarm {name} claims from can't be told: {folder}")
    return Path(folder) if folder else None


def tracked(folder):
    """A folder's tasks, read without changing its tracker."""
    try:
        rows = json.loads(run(["bd", "--readonly", "list", "--all", "--limit", "0", "--json"], folder))
    except (OSError, ValueError, subprocess.SubprocessError):
        raise ValueError(f"the tasks in {folder.name} can't be read") from None
    if not isinstance(rows, list) or any(not isinstance(row, dict) or not isinstance(row.get("id"), str) for row in rows):
        raise ValueError(f"the tasks in {folder.name} can't be read")
    return rows


def plain(text):
    """Words without what a shell, a terminal's colours, a link or a branch name puts between them."""
    return re.sub(r"[^a-z0-9]+", "-", re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]", " ", text).lower()).strip("-")


def words(text):
    """`text` in plain words, as it stands and with what a link, a web page or a quoted string escapes in
    it undone, however often it was."""
    forms = [text]
    for form in forms:
        undone = (unquote(form), html.unescape(form), re.sub(r"\\[abfnrtv]", " ", form),
                  re.sub(r"\\(?:u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|033|e)", lambda code: chr(int(code[1] or code[2] or "1b", 16)), form))
        forms += [one for one in dict.fromkeys(undone) if one not in forms]
    return " ".join(map(plain, forms))


def swarm(folder, swarms):
    """The folders the agents and scheduled commands of these swarms run in, and the words of those
    commands and of the tickets that aren't over."""
    each = [one_swarm(folder, which) for which in swarms]
    return [path for folders, _ in each for path in folders], [text for _, waiting in each for text in waiting]


def one_swarm(folder, which):
    said = json.loads(run(["kitchen", "status", *which, "--full"], folder))
    agents, tickets = (said.get("agents"), said.get("tickets")) if isinstance(said, dict) else (None, None)
    if not isinstance(agents, list) or not isinstance(tickets, list):
        raise ValueError("the swarm's agents and tickets are unavailable")
    folders, waiting = [], []
    for row in agents:
        agent = row.get("agent") if isinstance(row, dict) else None
        if not isinstance(agent, dict):
            raise ValueError("the swarm's agents are unreadable")
        if not isinstance(agent.get("cwd"), str) or not agent["cwd"].startswith("/"):
            raise ValueError("an agent's folder is unavailable")
        folders.append(agent["cwd"])
    for ticket in tickets:
        if not isinstance(ticket, dict):
            raise ValueError("the swarm's tickets are unreadable")
        if ticket.get("status") not in ("completed", "interrupted"):
            if not isinstance(ticket.get("text"), str):
                raise ValueError("a waiting ticket's words are unavailable")
            waiting.append(words(ticket["text"]))
    # A command on a timer has no ticket between its runs. A kitchen without timers lists none.
    schedules = said.get("schedules", [])
    if not isinstance(schedules, list) or any(not isinstance(row, dict) or not isinstance(row.get("name"), str) for row in schedules):
        raise ValueError("the swarm's schedules are unreadable")
    for row in schedules:
        waiting.append(words(row["name"]))
        command = row.get("command")
        if command is None:
            continue
        run_in, line = (command.get("cwd"), command.get("run")) if isinstance(command, dict) else (None, None)
        if not isinstance(line, str) or not isinstance(run_in, str) or not run_in.startswith("/"):
            raise ValueError("a scheduled command is unreadable")
        folders.append(run_in)
        waiting.append(words(line))
    return folders, waiting


def messaged():
    """The folders of this Mac's node agents that a message from a joined project isn't over for. One that
    ended has no process and is in no swarm, but the message starts it there again."""
    app, roster = Path.home() / "Library/Application Support/is.yoke.app", Path.home() / ".yoke/yoked/agents/agents.json"
    more = app / "guest-rooms"
    try:
        rooms = [app / "guest.json", *(more / name for name in (os.listdir(more) if there(more) else ()) if name.endswith(".json"))]
        asks = [ask for room in rooms if there(room) for ask in json.loads(room.read_text("utf-8")).get("asks", ())]
        asked = {ask["node"] for ask in asks if ask["step"]["step"] != "ended" and ask.get("node")}
        # Each message that wakes an agent gives it a new id.
        agents = json.loads(roster.read_text("utf-8")) if asked and there(roster) else {}
        return [os.fspath(row["folder"]) for key, row in agents.items() if asked & {key, *row.get("was", ())}]
    except (OSError, ValueError, LookupError, TypeError, AttributeError) as error:
        raise ValueError(f"a message may wait for an agent, but Yoke's files can't be read: {error}") from error


def listed(folder, cwd):
    """The worktrees of the checkout a folder is in, or was in if it's gone; none if it's in no
    checkout. One git can't list raises: what it holds isn't known."""
    # Git follows links, so the search for its checkout does too.
    real = Path(os.path.realpath(folder))
    near = next(place for place in (real, *real.parents) if (info := there(place)) and stat.S_ISDIR(info.st_mode))
    # A bare repo is its own .git.
    if not any(there(place / ".git") or there(place / "HEAD") and there(place / "objects") for place in (near, *near.parents)):
        return []
    # git refuses a repo of another login of this Mac unless told that it may. This only reads its list.
    rows = worktrees(run(["git", "-c", "safe.directory=*", "-C", str(near), "worktree", "list", "--porcelain", "-z"], cwd))
    if not rows:
        raise subprocess.SubprocessError("git lists no worktree")
    return rows


def in_checkout(folder, trees):
    """Whether a folder is in a checkout with these worktrees, itself one of them, or holds one."""
    try:
        folder = one_name(folder)
    except OSError as error:
        raise ValueError(f"this login can't open a folder that may lead into it: {folder}") from error
    return any(under(folder, tree) or under(tree, folder) for tree in (one_name(tree["path"]) for tree in trees))


class ProjectReader(Reader):
    """Worktrees of a checkout a project's agents work in. Agents name those as they like, so the
    tasks one belongs to are the ones the commits it adds to its base branch cite."""

    def __init__(self, folder, repo, github_repo, swarms=("",), unsure=(), beside=()):
        super().__init__(folder, repo, github_repo)
        self.managed, self.disk, self.own, self.unsure, self.beside = (repo, folder), repo, by_name(swarms), unsure, beside

    def issues(self):
        # A Mac's agents can work on tasks whose tracker sits beside their own project's folder, or
        # wherever a swarm was told to claim from. One that can't be read stops the run: what it would
        # say is open can't be told from other words.
        read = [self.root, *(folder for folder in sorted(self.root.parent.iterdir()) if folder != self.root and there(folder / ".beads"))]
        rows = [row for folder in read for row in tracked(folder)]
        for name in self.names:
            folder = claims_from(name)
            if folder is None or folder in read:
                continue
            read.append(folder)
            try:
                rows += tracked(folder)
            except ValueError:
                raise ValueError(f"the tracker swarm {name} claims from can't be read: {folder}") from None
        found = {}
        for row in rows:
            if row["id"] not in found or found[row["id"]].get("status") == "closed":
                found[row["id"]] = row
        return list(found.values())

    def snapshot(self):
        # Another project's agents can work in this checkout too.
        others, closed, homes, self.names = on_this_mac(self.root)
        self.swarms = [*self.own, *others]
        folders, waiting = swarm(self.root, self.swarms)
        folders += messaged()
        seen = super().snapshot()
        for why, places in (("a swarm that isn't open", closed), ("a project Yoke can't tell enough about", self.unsure)):
            for place in places:
                if in_checkout(place, seen["worktrees"]):
                    raise ValueError(f"{why} has its folder in it: {place}")
        # A build folder can be a link into another repo's worktree, so every repo's are looked at, whether
        # its project has a swarm open now, or an agent, or not.
        places, trees = dict.fromkeys([str(self.root), *folders, *homes, *self.beside, *self.unsure]), [tree["path"] for tree in seen["worktrees"]]
        for folder in places:
            try:
                trees += [tree["path"] for tree in listed(folder, self.root)]
            except subprocess.SubprocessError as error:
                whose = "an agent's" if folder in folders else "another project's"
                raise ValueError(f"git can't list the worktrees of {whose} folder: {folder}") from error
        return {**seen, "agents": [*folders, *map(one_name, folders)], "waiting": waiting, "trees": trees, "sharing": list(dict.fromkeys([*trees, *places]))}

    def cited(self, snapshot, tree):
        prs = merged_prs(snapshot, tree)
        if not prs:
            raise Kept("checkout does not match a merged PR")
        # What a commit adds differs by base branch, so each of its PRs has to allow this.
        return sorted(set().union(*(self.cited_in(pr, snapshot, tree) for pr in prs)))

    def cited_in(self, pr, snapshot, tree):
        """The tasks cited by the commits this checkout adds to one merged PR's base branch."""
        base = pr.get("baseRefName")
        if not isinstance(base, str) or not base:
            raise Kept("the merged PR's base branch is unknown")
        git = ["git", "-C", str(self.repo)]
        if run([*git, "rev-parse", "--is-shallow-repository"], self.root).strip() != "false":
            raise Kept("its history is cut short")
        ref = f"refs/remotes/origin/{base}"
        # Lists the branches under that name too.
        if ref not in run([*git, "for-each-ref", "--format=%(refname)", ref], self.root).splitlines():
            raise Kept("this checkout doesn't have the merged PR's base branch")
        text = run([*git, "log", "--format=%B", tree["head"], "--not", ref, "--"], self.root)
        # People write ids in any case, and run them into other words: app-a1-notes is app-a1.
        # Yoke writes it task-a1 or bug-a1 for a person to read, whatever its project is called.
        ids = {}
        for key in snapshot["issues"]:
            for name in (key, *(f"{kind}-{key.rpartition('-')[2]}" for kind in KINDS)):
                ids.setdefault(name.lower(), set()).add(key)
        projects = {key.rpartition("-")[0].lower() for key in snapshot["issues"]} - {""}
        prefixes = sorted(projects | set(KINDS), key=len, reverse=True)
        shaped = r"(?<![a-z0-9])(" + "|".join(map(re.escape, prefixes)) + r")-[a-z0-9][\w-]*(?:\.\d+)*"
        cited, words, at = set(), re.sub("[\u2010-\u2015\u2212]", "-", text.lower()), 0
        while match := re.compile(shaped).search(words, at):
            word = match.group()
            known = next((word[:end] for end in range(len(word), 0, -1)
                          if word[:end] in ids and not re.match(r"[a-z0-9]|\.\d", word[end:])), None)
            # A task can follow an ordinary word: feature-flag-app-a1.
            if known is None and match[1] not in projects and re.match(r"\w+(?:\.\d+)*", words[match.end(1) + 1:])[0] in WORDS:
                at = match.end(1) + 1
                continue
            # Anything else shaped like a task counts as one: it may be open where this Mac can't look.
            if known is None:
                raise Kept("its commits cite a task no tracker here has")
            cited.update(ids[known])
            # Another can follow in the same word: app-a1-app-b2.
            at = match.start() + len(known)
        if not cited:
            raise Kept("its commits cite no task")
        path = tree["path"]
        # git lists a worktree in a rebase, or detached, with no branch: the PR's is the one it had.
        if any(there(Path(path, at)) for name in ("rebase-merge", "rebase-apply")
               for at in [run(["git", "-C", path, "rev-parse", "--git-path", name], self.root).rstrip("\n")]):
            raise Kept("a rebase is under way in it")
        # Whatever stands before it, what follows the prefix is enough.
        names = {Path(path).name, *(key.rpartition("-")[2] for key in cited), *filter(None, (tree["branch"], pr.get("headRefName")))}
        if snapshot["waiting"] and not all(name.isascii() and plain(name) for name in names):
            raise Kept("a waiting ticket or scheduled command may name it")  # it can be written in more ways than one
        if any(re.search(r"(?<![a-z0-9])" + plain(name) + r"(?![a-z0-9])", words) for name in names for words in snapshot["waiting"]):
            raise Kept("a waiting ticket or scheduled command names it")
        if any(under(folder, path) for folder in snapshot["agents"]):
            raise Kept("an agent or scheduled command works in it")
        return sorted(cited)


def package_links(folder):
    """The links right inside `folder`, a node_modules, where npm puts a package that is somewhere else."""
    links, inside = [], [folder] if os.path.isdir(folder) else []
    while inside:
        with os.scandir(inside.pop()) as entries:
            for entry in entries:
                if entry.is_symlink():
                    links.append(entry.path)
                elif entry.name.startswith("@") and entry.is_dir(follow_symlinks=False):
                    inside.append(entry.path)
    return links


def links_near(checkout, trees):
    """The links in a checkout and in the folders right inside it, but not in another of `trees`, which has
    its own. One around the person's home has none: macOS asks them before anything looks in some of the
    folders there."""
    if not os.path.isdir(checkout) or under(os.path.realpath(Path.home()), os.path.realpath(checkout)):
        return []
    links, inside = [], [checkout]
    for folder in inside:
        with contextlib.suppress(FileNotFoundError), os.scandir(folder) as entries:
            for entry in entries:
                if entry.is_symlink():
                    links.append(entry.path)
                elif folder == checkout and entry.name not in (".git", *ARTIFACTS) and entry.path not in trees and entry.is_dir(follow_symlinks=False):
                    inside.append(entry.path)
    return links


def meant(path):
    """Where a path leads, by its name alone: opening a private folder could fail, or ask the person."""
    to = os.path.realpath(path)
    if to.lower().startswith("/.vol/"):
        with contextlib.suppress(OSError):
            return one_name(to)
    return re.sub(r"^/system/volumes/data(?=/)", "", to, flags=re.IGNORECASE)


def all_trees(snapshot):
    """Every worktree there is to look in, once each: other repos' too, when a project's are known."""
    return dict.fromkeys(snapshot.get("trees") or [tree["path"] for tree in snapshot["worktrees"]])


def leads(snapshot):
    """(worktree, where it leads) for each worktree's build folders, the links in its packages, which
    worktrees can share a copy of, and the links near its top. Read once for each snapshot."""
    if "leads" not in snapshot:
        found, copies = [], {}
        trees = all_trees(snapshot)
        for folder in trees:
            found += [(folder, meant(link)) for link in links_near(folder, trees)]
        for folder in snapshot.get("sharing") or trees:
            if there(folder) is None:
                continue  # git still lists one deleted by hand
            folder = one_name(folder)
            for name in ARTIFACTS:
                real = one_name(os.path.join(folder, name))
                if name == "node_modules" and real not in copies:
                    copies[real] = [meant(link) for link in package_links(real)]
                found += [(folder, to) for to in (real, *copies.get(real, []))]
        snapshot["leads"] = found
    return snapshot["leads"]


def used_elsewhere(snapshot, artifact):
    """Whether a link in another worktree, or its build folder, leads into this one."""
    artifact = str(artifact)
    own = [artifact.removesuffix("/" + name) for name in ARTIFACTS]
    own += [one_name(folder) for folder in own]
    return any(folder not in own and any(under(real, one) for one in own) for folder, real in leads(snapshot))


def holds_one(path, folders):
    """Whether one of these folders, by whatever name, is inside this worktree. The worktree itself isn't."""
    return any(under(inner := meant(folder), str(path)) and spelled(inner) != spelled(str(path)) and there(folder) for folder in folders)


def reason(reader, snapshot, tree, now, idle_seconds):
    path = Path(tree["path"])
    root = next((root for root in reader.managed if path.is_relative_to(root)), None)
    if root is None:
        return "outside managed root"
    relative = path.relative_to(root)
    if not relative.parts or ".build-cache" in relative.parts or path.is_symlink() or path.resolve() != path or spelled(one_name(path)) != spelled(str(path)):
        return "main, shared cache, or indirect path"
    if tree.get("main"):
        return "main checkout"
    git = there(path / ".git")
    if git and stat.S_ISLNK(git.st_mode):
        return "indirect Git metadata"
    if tree.get("locked"):
        return "locked worktree"
    if not isinstance(tree.get("head"), str) or not re.fullmatch(r"[0-9a-f]{40}", tree["head"]):
        return "unreadable checkout commit"
    if not git or not stat.S_ISREG(git.st_mode):
        return "not a linked worktree"
    # Node finds packages in the folders around it, so that one can use this one's with no link to them.
    if holds_one(path, all_trees(snapshot)):
        return "another worktree is inside it"
    # lsof writes a control character as a caret and a letter, which a name can also hold as typed, and
    # some versions leave a backslash single: a process there might not be seen.
    if re.search(r"[\\\x00-\x1f\x7f]", str(path)):
        return "its path can't be matched to processes"
    if any(under(item, str(path)) for item in snapshot["paths"]):
        return "live process cwd or open file"
    tokens = re.findall(r"(?:^|-)([0-9a-f]{8,})(?=-|$)", path.name)
    if any(ticket.startswith(token) or token.startswith(ticket) for token in tokens for ticket in snapshot["tickets"]):
        return "active or queued ticket"
    matches = [key for key in snapshot["issues"] if path.name == key or path.name.startswith(key + "-")]
    owners = [max(matches, key=len)] if matches else []
    bound = reader.retired.get(spelled(str(path)))
    if bound is not None:
        owners.append(bound)
    owners += reader.cited(snapshot, tree)
    if not owners:
        return "unmapped ownership; explicit retirement task binding required"
    # An explicit legacy binding supplements the path-derived owner. Both must remain
    # closed at every recheck, including after the artifact has been quarantined.
    for owner in owners:
        issue = snapshot["issues"].get(owner)
        if issue is None:
            return "bound retirement task metadata unavailable"
        if issue.get("status") != "closed" or issue.get("issue_type") == "epic":
            return "work is not a closed task"
    if not merged_prs(snapshot, tree):
        return "checkout does not match a merged PR"
    if not reader.holds(tree):
        return "another checkout is in its place"
    latest = reader.checkout(path)
    if latest is None:
        return "dirty checkout"
    if now - latest < idle_seconds:
        return "checkout used within idle window"
    if holds_one(path, snapshot.get("sharing", ())):
        return "a project's folder is inside it"
    return None


def artifact_info(path):
    """No symlink traversal, even for package-manager links inside a dependency tree."""
    root = path.lstat()
    if not stat.S_ISDIR(root.st_mode) or path.is_symlink():
        raise Kept("artifact root is not a real directory")
    # What is mounted there isn't build output, and deleting the folder would empty it too.
    mounted = Kept("another disk is mounted inside it")
    if root.st_dev != os.lstat(path.parent).st_dev:
        raise mounted
    latest, size, count = root.st_mtime, 0, 0
    def walk(folder):
        nonlocal latest, size, count
        with os.scandir(folder) as entries:
            for entry in entries:
                if entry.name == ".git":
                    raise Kept("a checkout is inside it")
                info = entry.stat(follow_symlinks=False)
                if info.st_dev != root.st_dev:
                    raise mounted
                latest, count = max(latest, info.st_mtime, info.st_ctime), count + 1
                if stat.S_ISDIR(info.st_mode):
                    walk(entry.path)
                else:
                    size += info.st_size
    walk(path)
    # Renaming the folder changes its own ctime, so what is in it is told without that.
    return {"inode": (root.st_dev, root.st_ino), "latest": max(latest, root.st_ctime), "logical_bytes": size, "content": (latest, size, count)}


def reproducible(artifact, name):
    marker = there(artifact / MADE_BY[name])
    return marker is not None and stat.S_ISREG(marker.st_mode)


def mark(marker):
    """Makes a tool's marker if it is gone. One still there keeps its time: npm takes a newer one as proof
    that every package is whole."""
    if there(marker) is None:
        marker.touch()


def record(manifest, row):
    """One line of the manifest, on disk before the caller goes on."""
    if manifest is None:
        return
    with open(manifest, "a", encoding="utf-8") as out:
        # Starts on a line of its own even after one a crash cut off.
        out.write("\n" + json.dumps(row) + "\n")
        out.flush()
        os.fsync(out.fileno())


def direct_artifact(tree, name):
    path = Path(tree["path"])
    for part in Path(name).parts:
        path /= part
        info = there(path)
        if info and stat.S_ISLNK(info.st_mode):
            raise Kept("indirect artifact path")
    return path


@contextlib.contextmanager
def anchored(parent):
    old = os.open(".", os.O_RDONLY)
    expected = parent.stat()
    fd = os.open(parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        actual = os.fstat(fd)
        if (actual.st_dev, actual.st_ino) != (expected.st_dev, expected.st_ino):
            raise Kept("artifact parent changed")
        os.fchdir(fd)
        yield
    finally:
        os.fchdir(old)
        os.close(fd)
        os.close(old)


def remove_artifact(path, expected, still_retired, marker):
    if not shutil.rmtree.avoids_symlink_attacks:
        raise RuntimeError("this Python cannot safely remove directory trees")
    with anchored(path.parent), HOLD:
        info = os.lstat(path.name)
        if (info.st_dev, info.st_ino) != tuple(expected):
            raise Kept("artifact changed since inspection")
        quarantine = Path(tempfile.mkdtemp(prefix=".yoke-cleanup-", dir=".")).name
        placeholder = os.lstat(quarantine).st_ino
        removing = False
        try:
            try:
                os.rename(path.name, quarantine)
            except OSError as error:
                os.rmdir(quarantine)  # still the empty one made above
                raise ValueError(f"it couldn't be set aside: {error}") from None
            info = os.lstat(quarantine)
            if (info.st_dev, info.st_ino) != tuple(expected) or stat.S_ISLNK(info.st_mode):
                raise Kept("artifact replaced during claim")
            with HOLD.lifted():
                kept = not still_retired(path.parent / quarantine)
            if kept:
                raise Kept("worktree became active; artifact restored")
            HOLD.end_if_told()
            removing = True
            try:
                with HOLD.lifted():
                    shutil.rmtree(quarantine)
            except SystemExit as told:
                raise Partway(told.code) from None
        finally:
            if os.path.lexists(quarantine):
                # Asked of the disk: a run told to end right after the rename has noted nothing yet.
                # The rename frees the placeholder's number for reuse, so that alone doesn't tell.
                if os.lstat(quarantine).st_ino == placeholder and os.path.lexists(path.name):
                    os.rmdir(quarantine)
                elif os.path.lexists(path.name):
                    raise RuntimeError(f"concurrent replacement; retained {path.parent / quarantine}")
                else:
                    # A removal that stopped partway may have taken the marker, without which no
                    # later run would finish it. Anything else restored here is as it was found.
                    if removing:
                        with contextlib.suppress(OSError):
                            mark(Path(quarantine) / marker)
                    os.rename(quarantine, path.name)


def clean(reader, apply=False, idle_seconds=2 * DAY, now=None, most=MOST, manifest=None, only=None, artifacts=ARTIFACTS, stop=None, items=None):
    """`items`: the list the report's rows go in, for a caller that needs them when this is told to end."""
    now = time.time() if now is None else now
    if idle_seconds < 2 * DAY:
        raise ValueError("the inactivity window must be at least two days")
    if most < 1:
        raise ValueError("the limit must be at least one artifact")
    if apply and manifest is not None:
        with open(manifest, "a", encoding="utf-8"):
            pass  # refuses the run here, before anything is removed
    snapshot = reader.snapshot()
    free_before = shutil.disk_usage(reader.disk).free
    removals = 0

    def measured(report):
        if apply:
            # What the disk gained, other programs' writes meanwhile included; APFS clones can make
            # it far less than the logical bytes.
            report["free_bytes"] = {"before": free_before, "after": shutil.disk_usage(reader.disk).free}
        return report

    report = {"mode": "apply" if apply else "dry-run", "inactivity_days": {"src-tauri/target": 0, "node_modules": idle_seconds / DAY}, "items": [] if items is None else items}
    for tree in snapshot["worktrees"]:
        if only is not None and tree["path"] != only:
            continue
        path = Path(tree["path"])
        try:
            blocked = reason(reader, snapshot, tree, now, 0)
            if blocked:
                report["items"].append({"worktree": str(path), "action": "skip", "reason": blocked})
                continue
            for name in artifacts:
                item = {"worktree": str(path), "artifact": name, "action": "skip"}
                deleting = False
                try:
                    artifact = direct_artifact(tree, name)
                    if there(artifact) is None:
                        continue
                    info = artifact_info(artifact)
                    inactivity = idle_seconds if name == "node_modules" else 0
                    source_reason = reason(reader, snapshot, tree, now, inactivity)
                    if source_reason:
                        item["reason"] = source_reason
                    elif used_elsewhere(snapshot, artifact):
                        item["reason"] = "another worktree uses it"
                    elif not reproducible(artifact, name):
                        item["reason"] = f"no {MADE_BY[name]}: not known to be rebuildable"
                    elif now - info["latest"] < inactivity:
                        item["reason"] = "artifact used within idle window"
                    elif removals >= most:
                        item["reason"] = f"this run's limit of {most} is reached"
                    elif not apply:
                        removals += 1
                        item.update(action="would-remove", logical_bytes=info["logical_bytes"])
                    else:
                        fresh = reader.snapshot()
                        current = next((row for row in fresh["worktrees"] if row["path"] == str(path)), None)
                        if not current or current != tree or reason(reader, fresh, current, time.time(), inactivity) or used_elsewhere(fresh, artifact):
                            raise Kept("ownership or live activity changed")
                        again = artifact_info(artifact)
                        if (again["inode"] != info["inode"] or again["latest"] != info["latest"] or
                                again["content"] != info["content"] or time.time() - again["latest"] < inactivity):
                            raise Kept("artifact changed since inspection")
                        def retired(quarantine):
                            reader._quarantine = quarantine
                            try:
                                latest = reader.snapshot()
                                row = next((row for row in latest["worktrees"] if row["path"] == str(path)), None)
                                if row != tree or reason(reader, latest, row, time.time(), inactivity) or used_elsewhere(latest, artifact):
                                    return False
                                # Last, and under its new name: whoever still held it open may have written to it.
                                moved = artifact_info(quarantine)
                                same = all(moved[key] == again[key] for key in ("inode", "content")) and reproducible(quarantine, name)
                                end_if_told(stop)
                                return same
                            except (OSError, RuntimeError, subprocess.SubprocessError) as error:
                                # Nothing is removed yet, so this keeps the folder like any other doubt.
                                raise ValueError(str(error)) from None
                            finally:
                                reader._quarantine = None
                        claim = {**item, "action": "removing", "head": tree["head"], "identity": identity(artifact), "at": int(time.time())}
                        # Written first: a run cut off here still says what it was removing.
                        try:
                            record(manifest, claim)
                        except OSError as error:
                            item["reason"] = report["stopped"] = f"the manifest can't be written: {error}"
                            report["items"].append(item)
                            return measured(report)
                        removals += 1
                        deleting = True
                        # Listed before it goes, so that being told to end can't lose what became of it.
                        report["items"].append(item)
                        remove_artifact(artifact, info["inode"], retired, MADE_BY[name])
                        item.update(action="removed", logical_bytes=again["logical_bytes"])
                except SystemExit as told:
                    if deleting and not os.path.lexists(artifact):
                        item.update(action="removed", logical_bytes=again["logical_bytes"])
                    elif isinstance(told, Partway):
                        item.update(action="error", reason="stopped partway: part of it may be gone")
                    else:
                        item["reason"] = "stopped before anything in it was removed"
                    if not deleting:
                        report["items"].append(item)
                    raise
                except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
                    item["reason"] = str(error)
                    if deleting and not isinstance(error, ValueError):
                        item["action"] = "error"
                    elif not isinstance(error, Kept):
                        item["unchecked"] = True
                if not deleting:
                    report["items"].append(item)
                else:
                    try:
                        record(manifest, {**item, "head": tree["head"], "at": int(time.time())})
                    except OSError as error:
                        report["stopped"] = f"the manifest can't be written: {error}"
                        return measured(report)
        except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
            report["items"].append({"worktree": str(path), "action": "skip", "reason": str(error),
                                    **({} if isinstance(error, Kept) else {"unchecked": True})})
    return measured(report)


def checkouts(folder, swarms, elsewhere=()):
    """(main checkout, GitHub repo, its worktrees) of each repo with worktrees that the project's
    folder or one of its agents' folders is in, what is wrong with those that can't be read, and those
    left alone for the folder of a project whose tasks are kept elsewhere. A repo hosted elsewhere is
    left out: its merged PRs can't be read."""
    found, unread, left_alone, seen = {}, [], [], set()
    for one in dict.fromkeys([str(folder), *swarm(folder, by_name(swarms))[0]]):
        try:
            rows = listed(one, folder)
            if len(rows) < 2 or rows[0]["path"] in seen:
                continue
            seen.add(rows[0]["path"])
            # The address may hold a sign-in, so only the repo's name leaves this line.
            address = run(["git", "-C", rows[0]["path"], "remote", "get-url", "origin"], folder).strip()
        except (OSError, subprocess.SubprocessError) as error:
            if getattr(error, "returncode", None) != 2:  # git's answer when there is no origin
                unread.append(f"{Path(one).name}: git can't read this checkout")
            continue
        match = re.fullmatch(r"(?:https://(?:[^@/]+@)?github\.com/|(?:ssh://)?git@github\.com[:/])([\w.-]+/[\w.-]+?)(?:\.git)?/?", address)
        try:
            if match and any(in_checkout(place, rows) for place in elsewhere):
                left_alone.append(match.group(1))
            elif match:
                found[rows[0]["path"]] = match.group(1), {row["path"] for row in rows[1:]}
        except (OSError, ValueError) as error:
            unread.append(f"{match.group(1)}: {error}")
    return [(Path(path), *rest) for path, rest in found.items()], unread, left_alone


def places(folders):
    """Which folder each of these names leads to on this Mac, and which Mac and login that is: only the
    Mac itself can tell that two names, or two addresses it is reached at, are the same one."""
    hardware = re.search(r'"IOPlatformUUID" = "([^"]+)"', run(["ioreg", "-rd1", "-c", "IOPlatformExpertDevice"], "/"))
    if hardware is None:
        raise ValueError("that Mac doesn't say which one it is")
    found, unread = {}, []
    for folder in folders:
        try:
            info = os.stat(folder)
            found[folder] = f"{info.st_dev}:{info.st_ino}"
        except (FileNotFoundError, NotADirectoryError):
            found[folder] = None
        except OSError:
            unread.append(folder)
    return {"mode": "places", "mac": hardware.group(1), "login": os.getuid(), "folders": found, "unread": unread}


@contextlib.contextmanager
def alone():
    """One cleanup at a time on this Mac. The lock goes with the process, however that ends."""
    folder = Path.home() / ".yoke"
    folder.mkdir(exist_ok=True)
    with open(folder / "build-cleanup.lock", "w", encoding="utf-8") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            raise RuntimeError("another cleanup is already running on this Mac") from None
        yield


# Set once this run is ending: being told again must not cut short what puts a claimed folder back.
ENDING = threading.Event()


class Hold:
    """While a folder is set aside, being told to end waits for the steps that put it back, whatever
    they follow. It is let through where it can take long: the last check and the removal itself."""
    on = told = False

    def end_if_told(self):
        if self.told:
            self.told = False
            ENDING.set()
            raise SystemExit(1)

    def __enter__(self):
        self.on = True

    def __exit__(self, _kind, error, _trace):
        self.on = False
        if self.told and error is not None and not isinstance(error, ValueError):
            self.told = False
            ENDING.set()
            raise Partway(1)  # the removal had failed by then
        self.end_if_told()

    @contextlib.contextmanager
    def lifted(self):
        self.on = False
        try:
            self.end_if_told()
            yield
        finally:
            self.on = True


HOLD = Hold()


def end_cleanly():
    """Told to end, unwind as after any error, which puts a claimed folder back under its name."""
    ENDING.clear()
    HOLD.on = HOLD.told = False
    def told(*_):
        if ENDING.is_set():
            return
        if HOLD.on:
            HOLD.told = True
            return
        ENDING.set()
        sys.exit(1)
    for one in (signal.SIGTERM, signal.SIGHUP):
        signal.signal(one, told)


def end_if_told(stop):
    if stop is not None and os.path.lexists(stop):
        ENDING.set()
        raise SystemExit(1)


@contextlib.contextmanager
def stoppable(stop):
    """Ends this run soon after a file by this name appears, whatever it is doing. The app on another
    Mac has no other way: closing its connection leaves the run going. Needs end_cleanly() first."""
    if stop is None:
        yield
        return
    over = threading.Event()
    def watch():
        while not over.wait(0.2):
            if os.path.lexists(stop):
                # To the main thread itself, so that it wakes from whatever command it waits for.
                signal.pthread_kill(threading.main_thread().ident, signal.SIGTERM)
                return
    watcher = threading.Thread(target=watch, daemon=True)
    watcher.start()
    try:
        yield
    finally:
        ENDING.set()
        over.set()
        watcher.join()
        with contextlib.suppress(OSError):
            os.unlink(stop)


def clear_stops(mine):
    """Files that told an earlier run to end, and came once it had. Only call this inside alone()."""
    for left in (Path.home() / ".yoke").glob("build-cleanup.stop-*"):
        if left != mine:
            with contextlib.suppress(OSError):
                left.unlink()


def identity(folder):
    """A folder's number and when it was made. A rename keeps both, and a folder given the same number
    later was made later. Not its disk's number, which can change when the Mac restarts."""
    info = os.lstat(folder)
    return [info.st_ino, getattr(info, "st_birthtime", None)]  # only macOS and BSD tell the time


def claims(manifest):
    """(worktree, artifact) to the identity of the folder set aside there and not heard of since."""
    found = {}
    with contextlib.suppress(FileNotFoundError), open(manifest, encoding="utf-8", errors="replace") as lines:
        for line in lines:
            with contextlib.suppress(ValueError):
                row = json.loads(line)
                if isinstance(row, dict):
                    key = str(row.get("worktree")), str(row.get("artifact"))
                    if row.get("action") == "removing":
                        found[key] = row.get("identity")
                    elif row.get("action") != "error":  # after one, it can still be set aside
                        found.pop(key, None)
    return found


def put_back(repo, manifest):
    """A run that was killed, or a Mac that lost power, leaves a folder under its claimed name, which
    makes the checkout look changed for good. Only a folder the manifest says was claimed is touched:
    anyone may use such a name. Only call this inside alone(): it could be in use."""
    if manifest is None:
        return
    claimed = claims(manifest)
    for tree in worktrees(run(["git", "-C", str(repo), "worktree", "list", "--porcelain", "-z"], repo))[1:]:
        for name in ARTIFACTS:
            artifact = Path(tree["path"]) / name
            for left in artifact.parent.glob(".yoke-cleanup-*"):
                if left.is_symlink() or artifact.parent.is_symlink() or not left.is_dir() or os.path.lexists(artifact):
                    continue
                try:
                    if claimed.get((tree["path"], name)) != identity(left):
                        continue
                    mark(left / MADE_BY[name])
                    left.rename(artifact)
                except OSError:
                    continue  # its own worktree is kept as changed; the others go on
                # Written last: it ends the claim, without which the folder couldn't be put back.
                record(manifest, {"worktree": tree["path"], "artifact": name, "action": "put-back", "at": int(time.time())})


def project(folder, swarms=("",), apply=False, only=None, most=MOST, manifest=None, artifacts=ARTIFACTS, stop=None, elsewhere=(), unsure=(), beside=()):
    """One report for every checkout a project's agents work in. Removing takes one worktree at a
    time, and one told to end still reports what it had removed, with "ended"."""
    if apply and (only is None or manifest is None):
        raise ValueError("removing needs one worktree and a manifest")
    report = {"mode": "apply" if apply else "dry-run", "items": [], "failed": [], "left_alone": []}
    try:
        with alone():
            clear_stops(stop)
            repos, unread, report["left_alone"] = checkouts(folder, swarms, elsewhere)
            if only is not None:
                # Another repo's trouble is the look's to tell, and no reason to end the removals.
                repos = [row for row in repos if only in row[2]]
            if not repos or only is None:
                report["failed"] += unread
            for repo, name, _ in repos:
                before = len(report["items"])
                try:
                    put_back(repo, manifest)
                    part = clean(ProjectReader(folder, repo, name, swarms, unsure, [*beside, *elsewhere]), apply, most=most, manifest=manifest, only=only, artifacts=artifacts, stop=stop, items=report["items"])
                except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
                    # Yoke reads no report that holds half a character, as a name that isn't text gives.
                    report["failed"].append(f"{name}: {error}".encode("utf-8", "replace").decode())
                    continue
                mine = report["items"][before:]
                most -= sum(row["action"] in ("would-remove", "removed") for row in mine)
                if mine or "stopped" in part:
                    report.update({key: part[key] for key in ("free_bytes", "stopped") if key in part})
                if "stopped" in part or most < 1:
                    break
    except SystemExit:
        if not apply:
            raise  # half a look says nothing
        report["ended"] = True
        return report
    if apply and not report["items"] and not report["failed"] and "stopped" not in report:
        # Said, so an answer that names nothing can only be a broken one.
        remains = any(os.path.lexists(os.path.join(only, name)) for name in artifacts)
        report["items"].append({"worktree": only, "action": "skip", "reason": "no longer a worktree this project can clear" if remains else "nothing to clear there any more"})
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    where = parser.add_mutually_exclusive_group(required=True)
    where.add_argument("--project", type=Path, help="a project's folder: looks in every checkout its agents work in, and maps worktrees to the tasks their commits cite")
    where.add_argument("--places", nargs="+", metavar="FOLDER", help="only say which folder each of these names leads to here, and which Mac this is")
    where.add_argument("--root", type=Path, help="managed worktree parent; also the Beads/Kitchen context")
    parser.add_argument("--swarm", action="append", help="with --project: the name of a swarm that works in the folder (repeatable; '' or none: the folder's own)")
    parser.add_argument("--elsewhere", action="append", default=[], metavar="FOLDER", help="with --project: a folder of a project whose tasks aren't in bd, whose checkout is left alone (repeatable)")
    parser.add_argument("--beside", action="append", default=[], metavar="FOLDER", help="with --project: the folder of another project on this Mac, whose build folders may be links into this one's (repeatable)")
    parser.add_argument("--unsure", action="append", default=[], metavar="FOLDER", help="with --project: a folder that a project nobody can ask about may use, whose checkout can't be checked (repeatable)")
    parser.add_argument("--only", help="with --project: the one worktree to look at, which --apply needs")
    parser.add_argument("--artifact", choices=ARTIFACTS, action="append", help="with --only: a folder in it to look at (repeatable; default: each)")
    parser.add_argument("--stop-file", type=Path, help="with --project: a file whose appearing ends this run: a folder not yet being deleted is put back whole")
    parser.add_argument("--repo", type=Path, help="the checkout whose worktrees to look at (default: this script's own)")
    parser.add_argument("--github-repo", default="yoke-is/yoke")
    parser.add_argument("--retired-worktree", metavar="PATH=ISSUE", action="append", default=[],
                        help="bind an exact legacy worktree to its task; the task must remain closed at every recheck")
    parser.add_argument("--apply", action="store_true", help="remove only artifacts that still pass every guard")
    parser.add_argument("--manifest", type=Path, help="file that gets a line before and after each removal; needed with --apply. With --project, a folder it says a killed run set aside is put back")
    parser.add_argument("--most", type=int, default=MOST, help="artifacts one run removes at most (default %(default)s)")
    args = parser.parse_args()
    if args.apply and args.manifest is None:
        parser.error("--apply needs --manifest")
    if not re.fullmatch(r"[\w.-]+/[\w.-]+", args.github_repo):
        parser.error("invalid GitHub repository")
    if args.places and args.apply:
        parser.error("--places removes nothing")
    if args.project is None and (args.swarm or args.elsewhere or args.unsure or args.beside or args.only or args.stop_file):
        parser.error("--swarm, --elsewhere, --unsure, --beside, --only and --stop-file go with --project")
    if args.artifact and not args.only:
        parser.error("--artifact goes with --only")
    if args.project is not None and (args.repo or args.retired_worktree):
        parser.error("--repo and --retired-worktree go with --root")
    try:
        if args.places:
            print(json.dumps(places(args.places)))
            return 0
        if args.project is not None:
            end_cleanly()
            with stoppable(args.stop_file):
                report = project(args.project.resolve(), args.swarm or [""], args.apply, args.only, args.most, args.manifest, args.artifact or ARTIFACTS, args.stop_file, args.elsewhere, args.unsure, args.beside)
        else:
            repo = args.repo or Path(__file__).resolve().parent.parent
            with alone() if args.apply else contextlib.nullcontext():
                report = clean(Reader(args.root.resolve(), repo.resolve(), args.github_repo, args.retired_worktree), args.apply, most=args.most, manifest=args.manifest)
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
        print(json.dumps({"mode": "refused", "reason": str(error)}))
        return 1
    print(json.dumps(report, indent=2))
    return 1 if "stopped" in report or "ended" in report or any(row["action"] == "error" for row in report["items"]) else 0


if __name__ == "__main__":
    raise SystemExit(main())
