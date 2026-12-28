#!/usr/bin/env python3
"""Claude Code PreToolUse hook (.claude/settings.json): refuse a `git push` to a branch whose open PR
has auto-merge on or is in the merge queue. Auto-merge stays on through a push, so commits nobody
reviewed could land. It also refuses one to a PR in a review loop (scripts/review_loop.py), until the
lead settles it.

It asks GitHub once per branch, read-only, through gh, for at most YOKE_PUSH_CHECK_SECONDS (8) in all.
When it can't tell (gh missing, signed out, offline or slow, or a branch the text doesn't give) the
push goes ahead and the agent is told it wasn't checked. Best-effort reading of the command, not a
sandbox: a push inside `bash -c`, a script or a git alias isn't seen.
"""
import json
import os
import re
import shlex
import signal
import subprocess
import sys
import time

sys.dont_write_bytecode = True
import review_loop

QUOTED = r"'[^']*'|\"(?:\\.|[^\"\\])*\""
HEREDOC = re.compile(r"(?<!<)<<-?[ \t]*(['\"]?)(\w+)\1(.*)\n(?:.*\n)*?[ \t]*\2[ \t]*(?=\n|$)")
# Quoted text is matched first and kept, so a # or > inside it is neither a comment nor a redirect.
NOISE = re.compile(
    rf"({QUOTED}|\\.)|(?<![^\s;&|(])#.*"
    rf"|(?:(?<!\S)\d+|&)?[<>]+(?:&[\d-]+|\|?[ \t]*(?:{QUOTED}|[^\s;&|()])*)"
)
SEPARATORS = ";&|()\n"
PREFIXES = {"exec", "nohup", "time", "timeout", "command", "env", "sudo", "caffeinate",
            "if", "elif", "while", "until", "then", "do", "else", "!", "{"}
QUERY = """query($owner:String!,$name:String!,$ref:String!){repository(owner:$owner,name:$name){
ref(qualifiedName:$ref){associatedPullRequests(states:OPEN,first:20){nodes{
number id isInMergeQueue autoMergeRequest{enabledAt} repository{nameWithOwner}
comments(last:100){nodes{authorAssociation body}}}}}}}"""


class Unknown(Exception):
    """Why the check couldn't be made, as the agent reads it."""


def dynamic(word):
    return "$" in word or "`" in word


def pushes(cmd, cwd):
    """(folder or None, whether the command changed branch first, arguments) of each git push."""
    cmd = HEREDOC.sub(r" \3", cmd.replace("\\\n", ""))
    cmd = NOISE.sub(lambda m: m[1] or " ", cmd)
    lexer = shlex.shlex(cmd, posix=True, punctuation_chars=SEPARATORS)
    lexer.whitespace, lexer.whitespace_split, lexer.commenters = " \t\r", True, ""
    folder, moved, outer, words = cwd, False, [], []

    def under(path):
        if dynamic(path) or path == "-":
            return None
        path = os.path.expanduser(path)
        return path if os.path.isabs(path) else folder and os.path.join(folder, path)

    for token in [*lexer, "\n"]:
        if token.strip(SEPARATORS):
            words.append(token)
            continue
        while words and (words[0] in PREFIXES or re.match(r"\w+=", words[0])):
            if words.pop(0) in PREFIXES:
                while words and re.match(r"-|\d+[smh]?$", words[0]):
                    words.pop(0)
        if words[:1] == ["cd"]:
            folder = under(next((w for w in words[1:] if w == "-" or w[0:1] != "-"), "~"))
        elif words[:3] == ["gh", "pr", "checkout"]:
            moved = True
        elif words and os.path.basename(words[0]) == "git":
            at, rest = folder, words[1:]
            while rest and rest[0].startswith("-"):
                option = rest.pop(0)
                if option in ("-C", "-c") and rest:
                    value = rest.pop(0)
                    at = under(value) if option == "-C" else at
            if rest[:1] == ["push"]:
                yield at, moved, rest[1:]
            elif rest[:1] in (["checkout"], ["switch"]) and "--" not in rest:
                moved = True
        words = []
        for char in token:
            if char == "(":
                outer.append(folder)
            elif char == ")" and outer:
                folder = outer.pop()


def git(folder, *args):
    done = subprocess.run(["git", "-C", folder, *args], capture_output=True, text=True, timeout=5)
    return done.stdout.strip() if done.returncode == 0 else ""


def destination(folder, moved, args):
    """(owner, repository, branches) a push goes to; no branches when it can't touch a GitHub PR."""
    named, every, tags = [], False, False
    args = iter(args)
    for arg in args:
        if arg in ("-n", "--dry-run"):
            return "", "", []
        if arg in ("-o", "--push-option", "--receive-pack", "--exec"):
            next(args, None)
        elif arg == "--repo":
            named.insert(0, next(args, "origin"))
        elif arg.startswith("--repo="):
            named.insert(0, arg[len("--repo="):])
        elif arg in ("--all", "--branches", "--mirror"):
            every = True
        elif arg == "--tags":
            tags = True
        elif not arg.startswith("-"):
            named.append(arg)
    if not folder or not git(folder, "rev-parse", "--git-dir"):
        raise Unknown("the command doesn't show which checkout it pushes from")
    if any(dynamic(word) for word in named):
        raise Unknown("the remote or branch comes from a variable or another command")

    branch = git(folder, "symbolic-ref", "--short", "-q", "HEAD")
    remote = named[0] if named else git(
        folder, "for-each-ref", "--format=%(push:remotename)", f"refs/heads/{branch}") or "origin"
    url = git(folder, "remote", "get-url", "--push", remote) or remote
    repo = re.search(r"github[^/:]*[:/](?:\d+/)?([^/]+)/([^/]+?)(?:\.git)?/?$", url)
    if not repo or (tags and not named[1:]):
        return "", "", []
    if every:
        raise Unknown("it pushes every branch")

    branches = []
    for spec in named[1:] or [""]:
        target = spec.lstrip("+").rpartition(":")[2]
        if target in ("", "HEAD", "@"):
            if moved:
                raise Unknown("the command changes branch before it pushes")
            if not branch:
                raise Unknown("no branch is checked out")
            upstream = "" if spec else git(folder, "rev-parse", "--abbrev-ref", "@{push}")
            target = upstream[len(remote) + 1:] if upstream.startswith(f"{remote}/") else branch
        if not target.startswith("refs/tags/"):
            branches.append(re.sub("^refs/heads/", "", target))
    return repo[1], repo[2], branches


def open_prs(owner, name, branch, deadline):
    try:
        gh = subprocess.Popen(
            ["gh", "api", "graphql", "-f", f"query={QUERY}", "-f", f"owner={owner}", "-f", f"name={name}",
             "-f", f"ref=refs/heads/{branch}"],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
            env={**os.environ, "GH_PROMPT_DISABLED": "1"}, start_new_session=True)
    except OSError:
        raise Unknown("gh isn't installed or can't run")
    try:
        out, err = gh.communicate(timeout=max(deadline - time.monotonic(), 0.1))
    except subprocess.TimeoutExpired:
        # The whole group: a child of gh left holding the pipe would keep this waiting.
        os.killpg(gh.pid, signal.SIGKILL)
        gh.communicate()
        raise Unknown("GitHub didn't answer in time")
    if gh.returncode:
        why = "gh is signed out" if gh.returncode == 4 else (err.strip().splitlines() or ["no reason given"])[0][:200]
        raise Unknown(f"gh failed: {why}")
    try:
        ref = json.loads(out)["data"]["repository"]["ref"]
        return ref["associatedPullRequests"]["nodes"] if ref else []
    except (ValueError, KeyError, TypeError):
        raise Unknown("gh's answer couldn't be read")


def refusal(branch, pr):
    number, repo = pr["number"], pr["repository"]["nameWithOwner"]
    if pr["isInMergeQueue"]:
        return (f"Refused: {branch} is the branch of PR #{number}, which is in the merge queue at the head that was"
                " reviewed. Put this work on a new branch off main. If it has to go in this PR, take the PR out of the"
                " queue first, in a command of its own, and tell whoever queued it:\n"
                f"  gh api graphql -f query='mutation{{dequeuePullRequest(input:{{id:\"{pr['id']}\"}}){{clientMutationId}}}}'")
    return (f"Refused: {branch} is the branch of PR #{number}, which has auto-merge on, so commits nobody reviewed"
            " could land. Turn it off first, in a command of its own, then push:\n"
            f"  gh pr merge {number} --repo {repo} --disable-auto\n"
            "Auto-merge goes back on only for the new head, once a reviewer names it.")


def main():
    try:
        call = json.load(sys.stdin)
        cmd, cwd = call["tool_input"]["command"], call.get("cwd") or os.getcwd()
    except (ValueError, KeyError, TypeError, AttributeError):
        return 0
    if not re.search(r"\bgit\b[\s\S]*\bpush\b", cmd):
        return 0
    deadline = time.monotonic() + float(os.environ.get("YOKE_PUSH_CHECK_SECONDS") or 8)
    unchecked = []
    try:
        found = list(pushes(cmd, cwd))
    except ValueError:
        found, unchecked = [], ["the command's quotes couldn't be read"]
    for push in found:
        try:
            owner, name, branches = destination(*push)
            for branch in branches:
                for pr in open_prs(owner, name, branch, deadline):
                    if pr["isInMergeQueue"] or pr["autoMergeRequest"]:
                        print(refusal(branch, pr), file=sys.stderr)
                        return 2
                    repo, number = pr["repository"]["nameWithOwner"], pr["number"]
                    why = review_loop.loop(repo, number, pr["comments"]["nodes"])
                    if why:
                        print(f"Refused: {branch}'s {review_loop.advice(repo, number, why)}", file=sys.stderr)
                        return 2
        except Unknown as why:
            unchecked.append(str(why))
        except (OSError, subprocess.TimeoutExpired):
            unchecked.append("git couldn't be run")
    if unchecked:
        note = (f"no-armed-push: could not check this push ({'; '.join(dict.fromkeys(unchecked))}). It was not"
                " stopped, but its PR may have auto-merge on, be in the merge queue or be in a review loop: check"
                " before relying on it.")
        # Claude Code shows an allowed call's stderr to nobody; these two fields reach person and agent.
        print(json.dumps({"systemMessage": note, "hookSpecificOutput": {
            "hookEventName": "PreToolUse", "additionalContext": note}}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
