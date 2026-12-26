#!/usr/bin/env bash
# Claude Code PreToolUse hook (.claude/settings.json): refuse a git commit, or a gh pr, issue or
# release command, whose text names an issue or pull request outside yoke-is (owner/repo#12, or its
# github.com address). GitHub shows each one on the other project's page as a mention from here,
# and it stays there after the text is changed. A project a post goes to (-R) may be named.
# Best-effort text matching, not a sandbox: the whole command is read once it posts anything, with
# the message files it names (-F, --file, --body-file, --notes-file). It doesn't see a post made by
# a script, `bash -c`, `gh api` or an editor, or a file that isn't written yet.
set -uo pipefail
command -v python3 >/dev/null || { echo "no-outside-refs: python3 not found, so text is not checked" >&2; exit 0; }
IFS= read -r -d '' prog <<'PY'
import json, os, re, sys

OUTSIDE = re.compile(
    r"(?<![\w./-])(?!yoke-is/)([a-z\d][\w-]*/[\w.-]+)#\d+(?!\w)"
    r"|(?<![\w.-])(?:www\.)?github\.com/(?!yoke-is/)([\w-]+/[\w.-]+)/(?:pull|issues|discussions)/\d+", re.I)
HEREDOC = re.compile(r"(?<!<)<<-?[ \t]*(['\"]?)(\w+)\1(.*)\n(?:.*\n)*?[ \t]*\2[ \t]*(?=\n|\Z)")
QUOTED = r"'[^']*'|\"(?:\\.|[^\"\\])*\""
TOKEN = re.compile(rf"(?<![^\s;&|()])#.*|((?:{QUOTED}|\\.|[^\s;&|()'\"\\])+)|([;&|()\n])", re.S)
POSTS = {"pr": "create edit comment review merge close reopen", "issue": "create edit comment close reopen", "release": "create edit"}


def plain(word):
    word = re.sub(rf"({QUOTED})|\\(.)", lambda m: m[1][1:-1] if m[1] else m[2], word, flags=re.S)
    return re.sub(r"\$(?:\{(\w+)\}|(\w+))", lambda m: names.get(m[1] or m[2], m[0]), word)


def commands(text):
    words = []
    for m in TOKEN.finditer(text + "\n"):
        if m[1]:
            words.append(m[1])
            if m[1].find("$(") > 0:
                yield from commands(m[1].split("$(", 1)[1])
        elif m[2]:
            yield words
            words = []


def reads(words):
    """Whether these words post text, then the files it comes from."""
    words = [plain(w) for w in words]
    at = next((i for i, w in enumerate(words) if os.path.basename(w) in ("git", "gh")), None)
    if at is None:
        for w in words:
            name, eq, value = w.partition("=")
            if not eq or not name.isidentifier():
                break
            names[name] = value
        if words[:1] == ["cd"] and len(words) > 1:
            folders.append(os.path.join(folders[-1], os.path.expanduser(words[1])))
        return False, []
    tool, rest, verbs, skip = os.path.basename(words[at]), words[at + 1:], [], False
    for i, w in enumerate(rest):
        if skip:
            skip = False
        elif w in ("-C", "-c", "-R", "--repo") and len(verbs) < 2:
            skip = True
            if w == "-C" and tool == "git" and i + 1 < len(rest):
                folders.append(os.path.join(folders[-1], rest[i + 1]))
        elif not w.startswith("-"):
            verbs.append(w)
    if not (verbs[:1] == ["commit"] if tool == "git" else len(verbs) > 1 and verbs[1] in POSTS.get(verbs[0], "").split()):
        return False, []
    files = []
    if tool == "gh":
        targets.update(m[1].lower() for m in re.finditer(r"(?:^|\n)(?:-R|--repo)[=\n]?([^\n]+)", "\n".join(rest)))
    for w, after in zip(rest, rest[1:] + [""]):
        m = re.fullmatch(r"(?:-[a-zA-Z]*F|--(?:file|body-file|notes-file)(?:=|$))(.*)", w, re.S)
        if m:
            files.append(m[1] or after)
    return True, files


try:
    call = json.load(sys.stdin)
    command = call["tool_input"]["command"].replace("\\\n", " ")
except (ValueError, KeyError, TypeError, AttributeError):
    sys.exit(0)
names, folders = dict(os.environ), [call.get("cwd") or os.getcwd()]
posts, files, targets = False, [], set()
for words in commands(HEREDOC.sub(r" \3", command)):
    does, named = reads(words)
    posts = posts or does
    files += named
if not posts:
    sys.exit(0)
texts = [command]
for path in files:
    for folder in folders:
        try:
            with open(os.path.join(folder, os.path.expanduser(path)), encoding="utf-8", errors="replace") as f:
                texts.append(f.read(1_000_000))
        except OSError:
            pass
found = list(dict.fromkeys(m[0] for text in texts for m in OUTSIDE.finditer(text)
                           if (m[1] or m[2]).lower() not in targets))
if found:
    print(f"Refused: this names {', '.join(found[:5])}, outside yoke-is. GitHub would show a mention from here on that "
          "project's page, and changing the text later doesn't take it back. Write it in words instead, such as "
          "\"upstream PR 12\". If only another part of this command names it, run that part on its own.", file=sys.stderr)
    sys.exit(2)
PY
python3 -I -c "$prog"
[ $? -eq 2 ] && exit 2
exit 0
