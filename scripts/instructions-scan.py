#!/usr/bin/env python3
"""Exa research and review-only publishing for the weekly instructions scan."""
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
import urllib.request

KEY_TITLE = "Exa API key (Yoke)"
MISSING_KEY = "The weekly scan needs an Exa API key in your Yoke vault."
QUERY = ("Latest useful best practices for AGENTS.md and CLAUDE.md agent instruction "
         "files, official OpenAI Codex and Claude Code documentation, agents.md "
         "specification, and practitioner research from the last six months")


class ScanError(Exception):
    """A safe error without subprocess or HTTP response bodies."""


def vault(args):
    helper = Path.home() / ".local/bin/yoke-op"
    if not helper.is_file():
        raise ScanError("The Yoke vault helper is unavailable.")
    try:
        result = subprocess.run([str(helper), *args], capture_output=True,
                                text=True, timeout=30, check=True)
        return json.loads(result.stdout)
    except (OSError, subprocess.SubprocessError, ValueError):
        raise ScanError("Could not read the Yoke vault. Check its connection.") from None


def has_key(run=vault):
    items = run(["item", "list", "--vault", "Yoke", "--format", "json"])
    if not isinstance(items, list):
        raise ScanError("Could not read the Yoke vault. Check its connection.")
    return any(i.get("title") == KEY_TITLE for i in items if isinstance(i, dict))


def read_key(run=vault):
    item = run(["item", "get", KEY_TITLE, "--vault", "Yoke", "--format", "json"])
    fields = item.get("fields", []) if isinstance(item, dict) else []
    if not isinstance(fields, list):
        raise ScanError("The Exa vault item has no API key field.")
    for field in fields:
        if not isinstance(field, dict):
            continue
        names = {str(field.get(k, "")).lower() for k in ("id", "label")}
        if names & {"credential", "password", "api key", "api_key", "apikey"}:
            value = field.get("value", "")
            if isinstance(value, str) and value.strip() and not re.search(r"[\r\n]", value):
                return value.strip()
    raise ScanError("The Exa vault item has no API key field.")


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise ScanError("Exa redirected the request; the scan was stopped.")


def open_search(request):
    return urllib.request.build_opener(NoRedirect()).open(request, timeout=30)


def search(key):
    request = urllib.request.Request(
        "https://api.exa.ai/search",
        data=json.dumps({"query": QUERY, "numResults": 10,
                         "contents": {"text": {"maxCharacters": 4000}}}).encode(),
        headers={"x-api-key": key, "Content-Type": "application/json"}, method="POST")
    try:
        with open_search(request) as response:
            raw = response.read(1_000_001)
        if len(raw) > 1_000_000:
            raise ValueError()
        results = json.loads(raw)["results"]
        if not isinstance(results, list):
            raise ValueError()
        return [{k: r[k] if isinstance(r.get(k), str) else ""
                 for k in ("title", "url", "publishedDate", "text")}
                for r in results[:10] if isinstance(r, dict)
                and isinstance(r.get("url"), str) and r["url"].startswith("https://")]
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        raise ScanError("Exa search failed; the scan did not run. Check the API key and connection.") from None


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


def research(support, run=vault, find=search, today=None):
    if not has_key(run):
        return {"state": "missing-key", "message": MISSING_KEY}
    # One secret read per scan; the agent sees only public search results.
    key = read_key(run)
    results = find(key)
    stamp = today or dt.date.today().isoformat()
    path = support / "instruction-research" / (stamp + ".json")
    atomic(path, json.dumps({"date": stamp, "query": QUERY, "results": results}))
    return {"state": "researched", "research": str(path), "sources": len(results)}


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
        body.append("Review each update in Settings → Agents: Accept or Skip. Nothing changes until you accept.")
        # A failed outbox write is retryable only with the identical review payload.
        if scan.exists() and scan.read_text() != text:
            raise ScanError("This scan already has different proposals; preserve its review decisions.")
        if post.exists() or (outbox / "sent" / post.name).exists() or (outbox / "claimed" / post.name).exists():
            raise ScanError("This scan was already announced.")
        if not scan.exists():
            atomic(scan, text)
        atomic(post, "\n".join(body) + "\n")
        return {"state": "published", "count": len(updates), "post": str(post)}


def scheduled(support, outbox, template, prepare=research, ticket=subprocess.run):
    result = prepare(support)
    if result["state"] != "researched" or result["sources"] == 0:
        return result
    runner = Path(__file__).resolve()
    publish_command = shlex.join(["python3", str(runner), "publish", "--support", str(support),
                                 "--research", result["research"], "--outbox", str(outbox)])
    body = ("Weekly instructions review: Exa research is complete. Do not read the key or search again. "
            "Use research JSON " + shlex.quote(result["research"]) + ".\n" + template.read_text()
            + "\nPublish with " + publish_command + " --proposals YOUR_QUOTED_PROPOSALS_FILE\n")
    try:
        ticket(["kitchen", "ticket", "--", "sous", body], check=True,
               capture_output=True, text=True, timeout=30)
    except (OSError, subprocess.SubprocessError):
        raise ScanError("The research could not be queued for review. Check the swarm connection.") from None
    return {"state": "queued", "sources": result["sources"]}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=["status", "research", "publish", "scheduled"])
    parser.add_argument("--support", type=Path, default=Path.home() / "Library/Application Support/is.yoke.app")
    parser.add_argument("--outbox", type=Path)
    parser.add_argument("--research", type=Path)
    parser.add_argument("--proposals", type=Path)
    parser.add_argument("--template", type=Path, default=Path(__file__).with_name("instructions-scan-ticket.md"))
    args = parser.parse_args()
    try:
        if args.mode == "status":
            present = has_key()
            result = {"state": "key-present" if present else "missing-key",
                      "message": "Exa API key is available." if present else MISSING_KEY}
        elif args.mode == "research":
            result = research(args.support)
        elif args.mode == "scheduled":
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
