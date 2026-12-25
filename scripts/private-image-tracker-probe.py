#!/usr/bin/env python3
"""Probe tracker relocation in disposable repositories; never mounts an image.

The output directory must be new for all/prepare. It contains synthetic data and is retained so
the command log, copied bytes and Git hooks can be inspected after a failure.
"""

import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess


def manifest(root):
    """Compare every regular file, refusing links rather than following them."""
    found = {}
    for path in sorted(root.rglob("*")):
        kind = path.lstat().st_mode
        if stat.S_ISDIR(kind):
            continue
        if not stat.S_ISREG(kind):
            raise RuntimeError(f"unsupported tracker entry: {path.relative_to(root)}")
        found[str(path.relative_to(root))] = hashlib.sha256(path.read_bytes()).hexdigest()
    return found


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--bd", type=Path, required=True)
    parser.add_argument("--phase", choices=("all", "prepare", "closed", "reopened"), default="all")
    parser.add_argument("--image-root", type=Path)
    args = parser.parse_args()
    root = args.output.resolve()
    image = args.image_root.resolve() if args.image_root else root / "image-contents"
    for path in (root, image / "tracker"):
        if any(os.path.lexists(parent / ".beads") for parent in path.parents):
            parser.error(f"unsupported path below an ancestor .beads: {path}")
    bd = Path(shutil.which(str(args.bd)) or args.bd).resolve(strict=True)
    if args.image_root and args.phase == "all":
        parser.error("an externally managed image requires separate phases")
    if args.phase in ("all", "prepare"):
        root.mkdir(parents=True, exist_ok=False)
    home = root / "home"
    home.mkdir(exist_ok=args.phase not in ("all", "prepare"))
    env = {
        "PATH": f"{bd.parent}:/opt/homebrew/bin:{os.defpath}",
        "HOME": str(home), "XDG_CONFIG_HOME": str(home / ".config"),
        "XDG_DATA_HOME": str(home / ".local/share"), "XDG_CACHE_HOME": str(home / ".cache"),
        "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_AUTHOR_NAME": "Tracker probe", "GIT_AUTHOR_EMAIL": "probe@example.invalid",
        "GIT_COMMITTER_NAME": "Tracker probe", "GIT_COMMITTER_EMAIL": "probe@example.invalid",
        "BD_NON_INTERACTIVE": "1", "CI": "true", "TERM": "dumb",
        "PROBE_HOOK_LOG": str(root / "hook-calls"),
    }
    log = root / "commands.jsonl"
    state_file = root / "report.json"
    results = []
    observations = {}

    def run(cwd, command, ok=True, extra=None):
        proc = subprocess.run(command, cwd=cwd, env=env | (extra or {}), text=True,
                              stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=120)
        with log.open("a") as out:
            out.write(json.dumps({"cwd": str(cwd), "command": list(map(str, command)),
                                  "code": proc.returncode, "output": proc.stdout}) + "\n")
        if ok and proc.returncode:
            raise RuntimeError(f"{command} failed: {proc.stdout}")
        return proc

    def tracker(cwd, *command, ok=True, extra=None):
        return run(cwd, [str(bd), *command], ok, extra)

    def check(name, condition):
        if not condition:
            tail = "\n".join(log.read_text().splitlines()[-3:]) if log.exists() else "no commands ran"
            raise RuntimeError(f"failed: {name}; last commands:\n{tail}\nfull log: {log}")
        results.append(name)
        print(f"PASS {name}", flush=True)

    def ids(cwd, extra=None):
        # Set the role locally so warnings cannot prefix the JSON output.
        return {row["id"] for row in json.loads(tracker(cwd, "list", "--json", extra=extra).stdout)}

    def closed(cwd, extra=None):
        proc = tracker(cwd, "list", "--json", ok=False, extra=extra)
        return proc.returncode != 0 and "no beads database found" in proc.stdout.lower()

    repo, peer, outside = root / "project", root / "worktree", root / "outside-project"
    target, backup = image / "tracker", repo / "original-tracker"
    external = {"BEADS_DIR": str(target)}

    def finish_closed():
        for cwd, extra in ((repo, None), (peer, None), (outside, external), (outside, None)):
            check(f"{cwd.name} {bool(extra)} refuses an unavailable image", closed(cwd, extra))
        calls = (root / "hook-calls").read_text().count("image-called\n")
        proc = run(repo, ["git", "commit", "--allow-empty", "-m", "Synthetic closed-image hook probe"], ok=False)
        observations["closed_image_hooks"] = {
            "commit_code": proc.returncode,
            "hook_ran": (root / "hook-calls").read_text().count("image-called\n") != calls,
        }

    def finish_reopened(state):
        check("image tracker bytes survive closing and reopening", manifest(target) == state["before_close"])
        check("reopening shows both issues", ids(repo) == set(state["issue_ids"]))
        check("original backup remains byte for byte", manifest(backup) == state["original"])

    def save(state):
        state["passed"].extend(results)
        state["observations"].update(observations)
        state_file.write_text(json.dumps(state, indent=2) + "\n")
        print(json.dumps(state, indent=2))

    if args.phase in ("closed", "reopened"):
        state = json.loads(state_file.read_text())
        if args.phase == "closed":
            finish_closed()
        else:
            finish_reopened(state)
        save(state)
        return

    tracker(root, "metrics", "off")
    version = tracker(root, "version").stdout.strip()
    repo.mkdir()
    run(repo, ["git", "init", "-b", "main"])
    tracker(repo, "init", "--prefix", "probe", "--skip-hooks", "--skip-agents", "--non-interactive")
    metadata = json.loads((repo / ".beads" / "metadata.json").read_text())
    check("the isolated tracker uses embedded Dolt", metadata.get("dolt_mode") == "embedded")
    first = json.loads(tracker(repo, "create", "Synthetic marker", "--type", "task", "--json").stdout)["id"]
    run(repo, ["git", "worktree", "add", "-b", "peer", str(peer)])
    check("worktree finds the original shared tracker", ids(peer) == {first})

    if not args.image_root:
        image.mkdir()
    source, target = repo / ".beads", image / "tracker"
    before = manifest(source)
    shutil.copytree(source, target)
    check("every copied file matches byte for byte", bool(before) and before == manifest(target))
    (root / "copy-manifest.json").write_text(json.dumps(before, indent=2) + "\n")
    source.rename(backup)
    source.symlink_to(target, target_is_directory=True)
    for cwd in (repo, peer):
        where = json.loads(tracker(cwd, "where", "--json").stdout)
        check(f"{cwd.name} resolves the image tracker", Path(where["path"]).resolve() == target.resolve())
        check(f"{cwd.name} reads the copied issue", ids(cwd) == {first})
    second = json.loads(tracker(peer, "create", "Worktree marker", "--type", "task", "--json").stdout)["id"]
    check("worktree writes reach the same tracker", ids(repo) == {first, second})

    hooks = repo / ".git" / "hooks"
    hook = hooks / "pre-commit"
    hook.write_text('#!/bin/sh\nprintf "git-called\\n" >> "$PROBE_HOOK_LOG"\n')
    hook.chmod(0o755)
    tracker(repo, "hooks", "install", "--chain")
    tracker(repo, "hooks", "list")
    for cwd in (repo, peer):
        run(cwd, ["git", "commit", "--allow-empty", "-m", "Synthetic hook probe"])
    check("installed hooks run from main and worktree", (root / "hook-calls").read_text() == "git-called\ngit-called\n")

    # Hooks kept with the tracker have different path semantics from .git/hooks.
    image_hooks = source / "hooks"
    image_hooks.mkdir(exist_ok=True)
    (image_hooks / "pre-commit").write_text('#!/bin/sh\nprintf "image-called\\n" >> "$PROBE_HOOK_LOG"\n')
    (image_hooks / "pre-commit").chmod(0o755)
    tracker(repo, "hooks", "install", "--beads", "--chain")
    observations["image_hooks_path"] = run(repo, ["git", "config", "--get", "core.hooksPath"]).stdout.strip()
    check("Git resolves image hooks inside the copied tracker",
          (repo / observations["image_hooks_path"]).resolve() == (target / "hooks").resolve())
    for cwd in (repo, peer):
        calls = (root / "hook-calls").read_text().count("image-called\n")
        proc = run(cwd, ["git", "commit", "--allow-empty", "-m", "Synthetic image hook probe"], ok=False)
        observations[f"image_hooks_{cwd.name}"] = {
            "commit_code": proc.returncode,
            "hook_ran": (root / "hook-calls").read_text().count("image-called\n") == calls + 1,
        }
    check("image hooks run from main and worktree while available", all(
        observations[f"image_hooks_{cwd.name}"] == {"commit_code": 0, "hook_ran": True}
        for cwd in (repo, peer)))

    outside.mkdir()
    run(outside, ["git", "init", "-b", "main"])
    run(outside, ["git", "config", "beads.role", "maintainer"])
    check("external BEADS_DIR reads the copied tracker", ids(outside, external) == {first, second})
    redirect = outside / ".beads"
    redirect.mkdir()
    (redirect / "redirect").write_text(str(target) + "\n")
    check("external redirect reads the copied tracker", ids(outside) == {first, second})

    state = {"version": version, "copied_files": len(before), "passed": [], "observations": {},
             "original": before, "before_close": manifest(target), "issue_ids": [first, second],
             "image": "external image" if args.image_root else "directory stand-in; real mount not tested"}
    if args.phase == "all":
        # Renaming simulates the unavailable mount path; it does not test hdiutil.
        hidden = root / "unavailable-image"
        image.rename(hidden)
        try:
            finish_closed()
        finally:
            hidden.rename(image)
        finish_reopened(state)
    save(state)


if __name__ == "__main__":
    main()
