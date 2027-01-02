#!/usr/bin/env python3
"""Tells this Mac's lead, and the lead of all the Macs, when this Mac's task list stops syncing.
With --ask, sends the question on stdin to the lead of all the Macs; a later run brings the answer.

Run every 5 minutes from the folder that holds .beads, on a schedule that tickets the lead when a
run fails. Setup and what it sends: docs/tracker-sync-watch.md.
"""
from __future__ import annotations

import argparse
import contextlib
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import signal
import socket
import subprocess
import sys
import tempfile
import time

LIMIT = 30 * 60  # how long a change may wait on either side, or a check may keep failing
PILE = 100  # unsent changes that count as piling up, however new they are
REPEAT = 60 * 60
TITLE = "Task list not syncing: "
QUESTION = "Question from the lead on: "
LOCKED = re.compile(r"read only|locked by another|database is locked")
MIGRATE = re.compile(r"this bd release uses schema v|requires v\d+ \(\d+ pending|bd migrate schema")

# dolt push starts a list's shared Git history over at 64 commits, or when old data is dropped, unless told not to.
# 0 is no limit: any other number only puts it off.
KEEP_HISTORY = {"DOLT_GIT_REMOTE_MAX_HISTORY_COMMITS": "0", "DOLT_GIT_REMOTE_RESET_HISTORY_ON_PRUNE": "false"}


class Failed(Exception):
    pass


def reason(text):
    """The error in a command's output: its last line before any usage text, without bd's guesses."""
    if MIGRATE.search(text):
        return "this bd wants to change the task list's format, which would lock out the other Macs. Don't migrate it"
    lines = []
    for line in re.split(r"[\n\r\b]+", text):
        line = re.sub(r"^(?:[-\\|/] Fetching\.\.\.)+", "", line.strip()).strip()
        if line.startswith("Usage:"):
            break
        if line and not line.startswith("hint:"):
            lines.append(line)
    last = re.sub(r"//[^/@\s]+@", "//", lines[-1]) if lines else ""
    return last.replace(str(Path.home()), "~")[:400]


def run(args, limit, cwd=None, env=None):
    """The command's stdout. Output goes to files: a child that outlives a timeout holds a pipe open."""
    with tempfile.TemporaryFile() as out, tempfile.TemporaryFile() as err:
        try:
            p = subprocess.Popen(args, cwd=cwd, env={**os.environ, **(env or {})}, stdin=subprocess.DEVNULL, stdout=out, stderr=err, start_new_session=True)
        except OSError as e:
            raise Failed(f"couldn't start {args[0]}: {e.strerror}") from e
        deadline = time.monotonic() + limit
        while True:
            try:
                code = p.wait(max(0, deadline - time.monotonic()))
                break
            except subprocess.TimeoutExpired:
                # Python 3.15.0 to 3.15.3 on macOS can raise this early, just as the child exits
                # (python/cpython#162438).
                if time.monotonic() < deadline:
                    continue
                # macOS answers PermissionError for a child that has exited but isn't reaped yet.
                with contextlib.suppress(ProcessLookupError, PermissionError):
                    os.killpg(p.pid, signal.SIGKILL)
                p.wait()
                raise Failed(f"no answer in {limit} s") from None
        out.seek(0)
        err.seek(0)
        said = out.read().decode(errors="replace")
        if code:
            raise Failed(reason(said + "\n" + err.read().decode(errors="replace")) or f"exit {code}")
        return said


def sql(store, query):
    return json.loads(run(["dolt", "sql", "-r", "json", "-q", query], 60, store) or "{}").get("rows", [])


def shared_url(store):
    rows = sql(store, "select url from dolt_remotes where name = 'origin'")
    return rows[0]["url"] if rows else ""


def push(beads, store):
    """Sends this Mac's changes. bd ignores KEEP_HISTORY, and once the shared Git history starts over every
    Mac downloads the whole list again, so a list shared through Git never goes with bd."""
    if not shared_url(store).startswith("git+"):
        return run(["bd", "dolt", "push", "--remote", "origin"], 90, beads.parent)
    if "git-remote.max-history-commits" not in run(["dolt", "config", "--help"], 30):
        raise Failed("this dolt is too old to keep the shared list's history, so nothing was sent. Update dolt")
    with tempfile.TemporaryDirectory() as home:  # settings of its own: by default dolt reports its use to DoltHub
        (Path(home) / ".dolt").mkdir()
        (Path(home) / ".dolt/config_global.json").write_text('{"metrics.disabled":"true"}')
        return run(["dolt", "push", "origin", "main"], 90, store, {**KEEP_HISTORY, "DOLT_ROOT_PATH": home})


def fetch(store):
    """Reads the shared list's latest state. bd holds the store in short turns, so wait for a gap.
    Few tries: each one downloads again, and a later run gets another chance."""
    for left in range(4, -1, -1):
        try:
            return run(["dolt", "fetch", "origin"], 120, store)
        except Failed as e:
            if not left or not LOCKED.search(str(e)):
                raise
        time.sleep(3)


def age(date, now):
    return now - datetime.fromisoformat(date.split(".")[0]).replace(tzinfo=timezone.utc).timestamp()


def waiting(store, commits, now):
    """How many commits are in the range, and the age in seconds of the oldest."""
    row = sql(store, f"select count(*) n, min(date) oldest from dolt_log('{commits}')")[0]
    return (row["n"], age(row["oldest"], now)) if row["n"] else (0, 0)


def heard_lately(store, now):
    """Whether the shared list as last read here has a change recent enough to show it is being read."""
    rows = sql(store, "select latest_commit_date newest from dolt_remote_branches where name = 'remotes/origin/main'")
    return bool(rows) and age(rows[0]["newest"], now) <= LIMIT


def behind(store, now, synced=False):
    """What is overdue on this Mac's copy, or None. Raises Failed when it can't be read.
    `synced`: a pull and a push just worked. dolt can push from a held store but can't note there what
    was sent, so the next run compares."""
    held = None
    try:
        fetch(store)
    except Failed as e:
        if not LOCKED.search(str(e)):
            raise
        if synced:
            return None
        held = e  # comparing needs no lock, and each sync leaves the shared list's state in the store
    unsent, unsent_age = waiting(store, "origin/main..main", now)
    unread, unread_age = waiting(store, "main..origin/main", now)
    if unsent_age <= LIMIT and unread_age <= LIMIT and unsent < PILE:
        if held and not heard_lately(store, now):
            raise held
        return None
    return f"{unsent} changes here not sent, {unread} from other Macs not received"


def check(beads, now):
    """None when the list syncs, else (what is behind, why). An overdue list gets one real sync."""
    try:
        store = beads / "embeddeddolt" / json.loads((beads / "metadata.json").read_text())["dolt_database"]
        overdue = behind(store, now)
    except (Failed, OSError, ValueError, KeyError) as e:
        return "couldn't compare it with the shared list", str(e)
    if not overdue:
        return None
    pull = lambda: run(["bd", "dolt", "pull", "--remote", "origin"], 300, beads.parent)
    for step, sync in (("pull", pull), ("push", lambda: push(beads, store))):
        try:
            sync()
        except Failed as e:
            return overdue, f"{step}: {e}"
    try:
        overdue = behind(store, now, synced=True)
    except Failed as e:
        return "couldn't compare it with the shared list", str(e)
    return (overdue, "the pull and push both said they worked") if overdue else None


def tracker_repo(beads):
    """The GitHub repo the list syncs through, as OWNER/NAME. Reports are written to and read from
    a private one only: what is read goes to an agent."""
    meta = json.loads((beads / "metadata.json").read_text())
    m = re.search(r"github\.com[/:]([\w.-]+/[\w.-]+?)(?:\.git)?/?$", shared_url(beads / "embeddeddolt" / meta["dolt_database"]))
    if not m:
        raise Failed("the list doesn't sync through GitHub")
    if run(["gh", "repo", "view", m[1], "--json", "isPrivate", "-q", ".isPrivate"], 30).strip() != "true":
        raise Failed(f"{m[1]} isn't private")
    return m[1]


def open_issues(repo, titles=TITLE, state="open"):
    found = json.loads(run(["gh", "issue", "list", "-R", repo, "--state", state, "--limit", "100",
                            "--json", "number,title,body"], 30))
    return [i for i in found if i["title"].startswith(titles)]


def tell_fleet(beads, mac, text, number):
    """The number of this Mac's open report, opened now if there is none."""
    repo = tracker_repo(beads)
    for issue in open_issues(repo):
        if issue["number"] == number or issue["title"] == TITLE + mac:
            return issue["number"]
    url = run(["gh", "issue", "create", "-R", repo, "--title", TITLE + mac, "--body", text], 30)
    return int(url.strip().rsplit("/", 1)[-1])


def clear_fleet(beads, mac, number):
    """Closes this Mac's report: by number, or by name when an earlier run's state is gone."""
    repo = tracker_repo(beads)
    for issue in open_issues(repo):
        if issue["number"] == number or (number is None and issue["title"] == TITLE + mac):
            run(["gh", "issue", "close", str(issue["number"]), "-R", repo, "--comment", "Syncing again."], 30)


def ask(beads, mac, question, asked):
    """Opens the question as an issue, and a file named for its number in `asked` until it's answered.
    A try that fails can still have opened it, and it can be answered before the next try. So each
    question's own reference is kept until its number is, and the next try looks for that first."""
    asked.mkdir(parents=True, exist_ok=True)
    pending = asked / ("pending-" + hashlib.sha256(question.encode()).hexdigest()[:16])
    number = None
    ref = pending.read_text() if pending.exists() else ""
    if ref.endswith(")"):  # one cut short while being written would match other questions
        repo = tracker_repo(beads)
        number = next((str(i["number"]) for i in open_issues(repo, QUESTION, "all") if ref in i["body"]), None)
    else:
        ref = f"(question {secrets.token_hex(8)})"
        pending.write_text(ref)
        repo = tracker_repo(beads)
    if not number:
        body = f"The lead on {mac} (an agent, not a person) asks:\n{question}\n{ref}"
        url = run(["gh", "issue", "create", "-R", repo, "--title", QUESTION + mac, "--body", body], 30)
        number = url.strip().rsplit("/", 1)[-1]
    (asked / number).write_text(question)
    pending.unlink()
    return number


def answers(beads, asked):
    """The answers to this Mac's questions that came since the last run. GitHub is asked only while one is open."""
    say = []
    for file in sorted(asked.glob("[0-9]*")):
        try:
            issue = json.loads(run(["gh", "issue", "view", file.name, "-R", tracker_repo(beads), "--json", "state,comments"], 30))
            if issue["state"] == "CLOSED":
                said = issue["comments"][-1]["body"] if issue["comments"] else "(closed without an answer)"
                say.append(f"The lead of all the Macs answered your question.\nYou asked: {file.read_text()}\nAnswer: {said}")
                file.unlink()
        except (Failed, OSError, ValueError, KeyError):
            pass  # the next run tries again
    return say


def mac_name():
    try:
        return run(["scutil", "--get", "ComputerName"], 10).strip()
    except Failed:
        return socket.gethostname()


def watch(beads, state, mac, fleet_lead, now):
    """Updates state and returns what the lead should hear now, if anything."""
    say = []
    trouble = check(beads, now)
    if trouble is None:
        state.update(ok=now, failing=None, failed_runs=0, told=0)
        # "issue" is this Mac's open report, 0 for none; a state without it may have lost one.
        if state.get("issue") != 0:
            try:
                clear_fleet(beads, mac, state.get("issue"))
                state["issue"] = 0
            except (Failed, OSError, ValueError, KeyError):
                pass  # the next run tries again
    else:
        what, why = trouble
        state["failed_runs"] = state.get("failed_runs", 0) + 1
        # The first run after a sleep can fail before the network is back, so one failure says nothing.
        state["failing"] = state.get("failing") or now
        overdue = not what.startswith("couldn't") or now - state["failing"] > LIMIT
        if overdue and state["failed_runs"] > 1:
            since = datetime.fromtimestamp(state["ok"], timezone.utc).strftime("%Y-%m-%d %H:%MZ") if state.get("ok") else "none yet"
            text = f"{mac}: the task list isn't syncing ({what}). Last check with nothing overdue: {since}. Last error: {why}"
            unsent = ""
            due = now - state.get("told", 0) >= REPEAT
            # Looked at again each hour: a Mac with the same name may have closed it.
            if not fleet_lead and (due or not state.get("issue")):
                # Unknown until GitHub answers, since a report can be opened and the answer lost.
                number = state.pop("issue", None)
                try:
                    state["issue"] = tell_fleet(beads, mac, text, number)
                except (Failed, OSError, ValueError, KeyError) as e:
                    unsent = f"\nThe lead of all the Macs hasn't been told ({e}). Tell them yourself."
            if due:
                state["told"] = now
                say.append(text + "\nAgents here may see no free tasks, or take one another Mac has. Back the list up before resolving conflicts." + unsent)
    if fleet_lead:
        say += other_macs(beads, state, mac, now)
    return say


def other_macs(beads, state, mac, now):
    """The other Macs' open reports and questions, each once an hour."""
    try:
        repo = tracker_repo(beads)
        issues = [i for i in open_issues(repo, (TITLE, QUESTION)) if i["title"] != TITLE + mac]
        state["fleet_ok"] = now
    except (Failed, OSError, ValueError, KeyError) as e:
        if now - state.setdefault("fleet_ok", now) <= LIMIT or now - state.get("fleet_told", 0) < REPEAT:
            return []
        state["fleet_told"] = now
        return [f"Couldn't read the other Macs' reports for over {LIMIT // 60} min: {e}"]
    told = state.get("others", {})
    due = [i for i in issues if now - told.get(str(i["number"]), 0) >= REPEAT]
    state["others"] = {str(i["number"]): now if i in due else told[str(i["number"])] for i in issues}
    return [i["body"] + (f"\nAnswer with: gh issue close {i['number']} -R {repo} --comment 'YOUR ANSWER'\n"
                         "Their next check brings it to them. Until then this repeats hourly."
                         if i["title"].startswith(QUESTION) else "") for i in due]


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--fleet-lead", action="store_true", help="also pass on the other Macs' reports (on the lead's Mac only)")
    ap.add_argument("--ask", action="store_true", help="send the question on stdin to the lead of all the Macs, and check nothing")
    ap.add_argument("--state", type=Path, default=Path.home() / ".yoke" / "tracker-sync-watch.json")
    args = ap.parse_args()
    beads = Path.cwd() / ".beads"
    if not (beads / "metadata.json").is_file():
        print(f"tracker-sync-watch: {Path.cwd()} has no task list (.beads), so nothing is being watched. "
              "Give the schedule --cwd with the task list's folder.")
        return 2
    # A schedule's PATH can lack Homebrew and the folders gh, bd and dolt sit in.
    os.environ["PATH"] = os.environ.get("PATH", "/usr/bin:/bin") + f":/opt/homebrew/bin:/usr/local/bin:{Path.home()}/.local/bin"
    asked = args.state.with_suffix(".asked")
    if args.ask:
        question = sys.stdin.read().strip()
        if not question:
            print("tracker-sync-watch: nothing was asked: pipe the question into --ask")
            return 2
        try:
            number = ask(beads, mac_name(), question, asked)
        except (Failed, OSError, ValueError, KeyError) as e:
            print(f"NOT SENT, as far as this Mac knows ({e}). Send the same words again: a question that did get through isn't asked twice.")
            return 1
        print(f"SENT as issue {number}. The answer comes as a ticket from the tracker-sync-watch schedule.")
        return 0
    try:
        state = json.loads(args.state.read_text())
    except (OSError, ValueError):
        state = {}
    say = watch(beads, state, mac_name(), args.fleet_lead, time.time()) + answers(beads, asked)
    args.state.parent.mkdir(parents=True, exist_ok=True)
    tmp = args.state.with_suffix(".tmp")
    tmp.write_text(json.dumps(state))
    tmp.replace(args.state)
    print("\n\n".join(say) or "tracker-sync-watch: nothing new to report")
    return 1 if say else 0


if __name__ == "__main__":
    sys.exit(main())
