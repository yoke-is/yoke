#!/usr/bin/env python3
"""Ticket the weekly instructions scan to an agent, and publish what it proposes for review only."""
import argparse
from contextlib import contextmanager
import datetime as dt
import fcntl
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import sys
import tempfile

QUERY = ("Latest useful best practices for AGENTS.md and CLAUDE.md agent instruction "
         "files, official OpenAI Codex and Claude Code documentation, agents.md "
         "specification, and practitioner research from the last six months")


class ScanError(Exception):
    """A safe error without subprocess output."""


def atomic(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    descriptor, name = tempfile.mkstemp(prefix=".scan-", dir=path.parent)
    try:
        with os.fdopen(descriptor, "w") as file:
            file.write(text)
            file.flush()
            os.fsync(file.fileno())
        os.replace(name, path)
    finally:
        Path(name).unlink(missing_ok=True)


@contextmanager
def publication_lock(support):
    support.mkdir(parents=True, exist_ok=True)
    # Keep one inode: unlinking a lock can let a later publisher lock a different
    # file while an earlier publisher still holds the old one. flock releases on exit.
    with (support / "instruction-scan-publish.lock").open("a") as held:
        try:
            fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise ScanError("Another scan publication holds the lock; keep its files intact.") from None
        try:
            yield
        finally:
            fcntl.flock(held, fcntl.LOCK_UN)


def publish(support, outbox, research_path, proposals_path):
    try:
        evidence = json.loads(research_path.read_text())
        updates = json.loads(proposals_path.read_text())["updates"]
        stamp = evidence["date"]
        if not isinstance(stamp, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", stamp):
            raise ValueError()
        dt.date.fromisoformat(stamp)
        expected = support.resolve() / "instruction-research" / (stamp + ".json")
        if research_path.resolve(strict=True) != expected:
            raise ValueError()
        sources = {r["url"] for r in evidence["results"]}
        roots = []
        if any(u.get("target") != "default" for u in updates):
            try:
                projects_path = support / "projects.json"
                projects = json.loads(projects_path.read_text())["projects"]
                if not isinstance(projects, list):
                    raise ValueError()
                roots = [Path(p["folder"]).resolve() for p in projects
                         if isinstance(p, dict) and isinstance(p.get("folder"), str)
                         and isinstance(p.get("kitchen"), dict)
                         and p["kitchen"].get("host") == "local"]
            except (OSError, ValueError, KeyError, TypeError):
                raise ScanError("Could not read Yoke's registered projects. Reopen Yoke and try again.") from None
        if not isinstance(updates, list) or len(updates) > 7:
            raise ValueError()
        for u in updates:
            if not all(isinstance(u.get(k), str) and u[k].strip()
                       for k in ("target", "text", "why", "source")):
                raise ValueError()
            target = Path(u["target"])
            if u["target"] != "default":
                resolved = target.resolve(strict=True)
                if not (target.is_absolute() and resolved.name in {"AGENTS.md", "CLAUDE.md"}
                        and any(resolved.is_relative_to(root) for root in roots)):
                    raise ValueError()
                u["target"] = str(resolved)
            if u.get("replace") is not None and not isinstance(u["replace"], str):
                raise ValueError()
            for field, limit in {"target": 4096, "text": 16000, "why": 2000,
                                 "source": 2048, "replace": 32000}.items():
                if u.get(field) is not None and len(u[field]) > limit:
                    raise ValueError()
            if u["source"] not in sources or not u["source"].startswith("https://"):
                raise ValueError()
            if u.get("replace") is not None and not isinstance(u["replace"], str):
                raise ValueError()
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        raise ScanError("Invalid proposals: use at most seven sourced instructions-file updates.") from None
    if not updates:
        return {"state": "no-updates", "count": 0}
    updates = [{k: u.get(k) for k in ("target", "replace", "text", "why", "source")} for u in updates]
    with publication_lock(support):
        scan = support / "instruction-updates" / (stamp + ".json")
        post = outbox / ("instructions-scan-" + stamp + ".md")
        text = json.dumps({"updates": updates}, sort_keys=True)
        body = [f"{len(updates)} recommended updates to your agents.md files", ""]
        for i, u in enumerate(updates, 1):
            body.extend([f"{i}. {u['target']}", "", "Replace: " + u["replace"] if u.get("replace") else "Add:",
                         u["text"], "", "Why: " + u["why"], "Source: " + u["source"], ""])
        body.append("Nothing changes until you accept. Will you accept or skip each update in Settings → Agents?")
        # A failed outbox write is retryable only with the identical review payload.
        if scan.exists() and scan.read_text() != text:
            raise ScanError("This scan already has different proposals; preserve its review decisions.")
        if post.exists() or (outbox / "sent" / post.name).exists() or (outbox / "claimed" / post.name).exists():
            raise ScanError("This scan was already announced.")
        if not scan.exists():
            atomic(scan, text)
        atomic(post, "\n".join(body) + "\n")
        return {"state": "published", "count": len(updates), "post": str(post)}


def scheduled(support, outbox, template, ticket=subprocess.run, today=None):
    stamp = today or dt.date.today().isoformat()
    research = support / "instruction-research" / (stamp + ".json")
    runner = Path(__file__).resolve()
    publish_command = shlex.join(["python3", str(runner), "publish", "--support", str(support),
                                 "--research", str(research), "--outbox", str(outbox)])
    body = (template.read_text() + "\nSearch query: " + QUERY
            + "\nResearch date: " + stamp + "\nResearch file: " + shlex.quote(str(research))
            + "\nPublish with: " + publish_command + " --proposals YOUR_QUOTED_PROPOSALS_FILE\n")
    try:
        ticket(["kitchen", "ticket", "--", "sous", body], check=True,
               capture_output=True, text=True, timeout=30)
    except (OSError, subprocess.SubprocessError):
        raise ScanError("The weekly review could not be queued. Check the swarm connection.") from None
    return {"state": "queued", "research": str(research)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=["publish", "scheduled"])
    parser.add_argument("--support", type=Path, default=Path.home() / "Library/Application Support/is.yoke.app")
    parser.add_argument("--outbox", type=Path)
    parser.add_argument("--research", type=Path)
    parser.add_argument("--proposals", type=Path)
    parser.add_argument("--template", type=Path, default=Path(__file__).with_name("instructions-scan-ticket.md"))
    args = parser.parse_args()
    try:
        if args.mode == "scheduled":
            if not args.outbox:
                parser.error("scheduled requires --outbox")
            result = scheduled(args.support, args.outbox, args.template)
        else:
            if not all((args.outbox, args.research, args.proposals)):
                parser.error("publish requires --outbox, --research and --proposals")
            result = publish(args.support, args.outbox, args.research, args.proposals)
        print(json.dumps(result))
        return 0
    except ScanError as error:
        print(json.dumps({"state": "error", "message": str(error)}))
        return 1
    except OSError:
        print(json.dumps({"state": "error", "message": "Could not finish the weekly scan. Check its local files and connection."}))
        return 1


if __name__ == "__main__":
    sys.exit(main())
