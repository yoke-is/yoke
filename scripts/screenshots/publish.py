#!/usr/bin/env python3
"""Publish generated images on a separate branch without writing to main."""
import argparse
import json
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import uuid

BRANCH = "app-screenshots"
MARKER = ".generated-screenshots"


def git(repo, *args, **kwargs):
    return subprocess.run(["git", "-C", str(repo), *args], check=True,
                          text=True, capture_output=True, timeout=60, **kwargs).stdout.strip()


def manifest(folder):
    data = json.loads((folder / "manifest.json").read_text())
    if not re.fullmatch(r"[a-f0-9]{40}", data["source"]):
        raise ValueError("Expected an app commit SHA")
    files = [item["file"] for item in data["images"]]
    if not files or len(files) != len(set(files)) or any(
        not re.fullmatch(r"[a-z0-9-]+\.png", name) for name in files
    ):
        raise ValueError("Expected unique flat PNG names")
    for name in ["manifest.json", *files]:
        if (folder / name).is_symlink() or not (folder / name).is_file():
            raise ValueError("Expected regular generated files")
    return data, files


def publish(repo, images, remote="origin"):
    data, files = manifest(images)
    if data.get("dirty", True) or git(repo, "status", "--porcelain"):
        raise ValueError("Publish only a clean app checkout and clean capture")
    if git(repo, "rev-parse", "HEAD") != data["source"]:
        raise ValueError("Images must come from the checked-out app commit")
    for _ in range(3):
        ref = git(repo, "ls-remote", remote, f"refs/heads/{BRANCH}")
        old = ref.split()[0] if ref else None
        if old:
            git(repo, "fetch", remote, f"refs/heads/{BRANCH}")
            if git(repo, "show", f"{old}:{MARKER}") != "Generated app images; see scripts/screenshots/README.md on main.":
                raise ValueError("Refusing to overwrite a branch not owned by the image publisher")
            previous = json.loads(git(repo, "show", f"{old}:manifest.json"))
            # A slower run must not replace images from a newer merge. Unrelated histories fail closed.
            if previous["source"] == data["source"]:
                return "already published"
            if not re.fullmatch(r"[a-f0-9]{40}", previous["source"]):
                raise ValueError("Published manifest has an invalid app source")
            known = subprocess.run(["git", "-C", str(repo), "cat-file", "-e", previous["source"]],
                                   capture_output=True, timeout=60)
            if known.returncode:
                git(repo, "fetch", remote, "main")
            newer = subprocess.run(["git", "-C", str(repo), "merge-base", "--is-ancestor",
                                    data["source"], previous["source"]], timeout=60)
            if newer.returncode == 0:
                return "superseded by a newer app commit"
            ancestor = subprocess.run(["git", "-C", str(repo), "merge-base", "--is-ancestor",
                                       previous["source"], data["source"]], capture_output=True, timeout=60)
            if ancestor.returncode:
                raise ValueError("Published and captured app sources have unrelated or unavailable history; refusing replacement")
        with tempfile.TemporaryDirectory(prefix="yoke-images-") as tmp:
            tree = Path(tmp) / "publish"
            local = "snapshot-" + uuid.uuid4().hex
            git(repo, "worktree", "add", "--detach", str(tree), old or data["source"])
            try:
                if not old:
                    git(tree, "switch", "--orphan", local)
                else:
                    # Only files from this publisher's previous manifest can be retired.
                    for item in previous["images"]:
                        name = item["file"]
                        if not re.fullmatch(r"[a-z0-9-]+\.png", name):
                            raise ValueError("Unsafe previous image name")
                        (tree / name).unlink(missing_ok=True)
                for name in ["manifest.json", *files]:
                    shutil.copyfile(images / name, tree / name)
                (tree / MARKER).write_text("Generated app images; see scripts/screenshots/README.md on main.\n")
                git(tree, "add", "--", MARKER, "manifest.json", *files)
                if old:
                    git(tree, "add", "-u", "--", *[item["file"] for item in previous["images"]])
                git(tree, "-c", "user.name=github-actions[bot]", "-c",
                    "user.email=41898282+github-actions[bot]@users.noreply.github.com",
                    "commit", "-m", f"Refresh app images from {data['source'][:12]}")
                try:
                    git(tree, "push", remote, f"HEAD:refs/heads/{BRANCH}")
                    return "published"
                except subprocess.CalledProcessError:
                    # Retry only a confirmed concurrent update, never an unchanged credential failure.
                    current = git(repo, "ls-remote", remote, f"refs/heads/{BRANCH}")
                    if (current.split()[0] if current else None) == old:
                        raise
            finally:
                git(repo, "worktree", "remove", "--force", str(tree))
                if not old:
                    git(repo, "branch", "-D", local)
    raise RuntimeError("Image branch kept changing; retry the workflow")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("images", type=Path)
    args = parser.parse_args()
    print(publish(Path.cwd(), args.images.resolve()))
