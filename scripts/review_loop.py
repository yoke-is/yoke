#!/usr/bin/env python3
"""Tell whether a PR is in a review loop: hand reviews keep failing it and its author keeps trying.

    python3 scripts/review_loop.py PR [--repo OWNER/REPO]

Exits 0 when it isn't, 2 when it is, saying why, and 1 when it can't tell. scripts/no-armed-push.py asks
the same of each push. It reads the verdicts REVIEW.md has reviewers post on the PR. A loop is either:
- the same finding on two heads: a FAIL that calls an earlier finding not addressed, or that cites a place
  within NEAR lines of one an earlier FAIL cited. Findings are matched by place, since reviewers word the
  same one differently each time;
- a FAIL on ROUNDS different heads, whatever the findings.
A PASS starts the count again (a stacked one clears nothing), and so does the lead's comment (see SETTLED).
"""
import argparse
import json
import re
import subprocess
import sys

NEAR = 10
ROUNDS = 3
# The repo is public: anyone can comment, but only these can write to it.
WRITERS = {"OWNER", "MEMBER", "COLLABORATOR"}
# A PASS counts only as REVIEW.md words it. A FAIL also counts with a shorter repo name or in bold.
VERDICT = re.compile(r"Review by (.+?) of (\S*)#(\d+) at ([0-9a-f]{40}): (?:\**(FAIL)\b.*|PASS)")
SETTLED = re.compile(r"Review loop on (\S+)#(\d+) settled by \S.*")
NUMBERS = r"\d+(?:[-–]L?\d+)?"
PLACE = re.compile(rf"([\w./+-]*\w\.[A-Za-z]\w*):L?({NUMBERS}(?:, ?{NUMBERS})*)")
STANDS = re.compile(r"\b(?:not|partly|partially)(?: yet)? addressed\b", re.I)


def places(text):
    """The (file, first line, last line) of each place a review cites, but not where it says a finding is addressed."""
    found = []
    for line in text.splitlines():
        if re.search(r"\baddressed\b", line, re.I) and not STANDS.search(line):
            continue
        for file, numbers in PLACE.findall(line):
            for part in numbers.split(","):
                ends = [int(n) for n in re.findall(r"\d+", part)]
                found.append((file, ends[0], ends[-1]))
    return found


def same_place(a, b):
    named = a[0] == b[0] or a[0].endswith("/" + b[0]) or b[0].endswith("/" + a[0])
    return named and a[1] <= b[2] + NEAR and b[1] <= a[2] + NEAR


def loop(repo, number, comments):
    """Why this PR is in a review loop, or None. `comments` are the PR's, oldest first."""
    fails, why = [], None
    for comment in comments:
        if comment["authorAssociation"] not in WRITERS:
            continue
        first = (comment["body"].splitlines() or [""])[0].strip()
        this = (repo.lower(), str(number))
        settled, verdict = SETTLED.fullmatch(first), VERDICT.fullmatch(first)
        if settled and (settled[1].lower(), settled[2]) == this:
            fails, why = [], None
        if not verdict or verdict[3] != str(number):
            continue
        named = verdict[2].lower()
        if named != this[0] and not (verdict[5] and named in ("", this[0].rpartition("/")[2])):
            continue
        name, head = verdict[1].lower(), verdict[4]
        if not verdict[5]:
            # Another reviewer's FAIL at this head stands until they pass it themselves.
            fails = [f for f in fails if f[:2] != (head, name)]
            if not any(f[0] == head for f in fails):
                fails, why = [], None
            continue
        cited = places(comment["body"])
        earlier = [f for f in fails if f[0] != head]
        back = next((new for new in cited for f in earlier for old in f[2] if same_place(new, old)), None)
        if back:
            why = f"a finding at {back[0]}:{back[1]} came back at {head[:9]} after an earlier review failed the same place"
        elif earlier and STANDS.search(comment["body"]):
            why = f"the review at {head[:9]} says an earlier finding is not addressed"
        fails.append((head, name, cited))
        heads = len({f[0] for f in fails})
        if not why and heads >= ROUNDS:
            why = f"reviews failed it at {heads} different heads"
    return why


def advice(repo, number, why):
    return (f"PR #{number} is in a review loop: {why}. Don't try another fix on your own. Hand it to the project's lead"
            " (the Concierge, or whoever gave you the ticket): name the PR, the finding, what each fix tried and what"
            " you recommend. The lead picks a different design, a smaller PR or one more try, and posts that on the PR"
            " as a comment whose first line is exactly:\n"
            f"  Review loop on {repo}#{number} settled by LEAD-NAME\n"
            "Only the lead posts it. The count starts again from there.")


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("pr", type=int)
    parser.add_argument("--repo", default="yoke-is/yoke")
    args = parser.parse_args()
    try:
        done = subprocess.run(["gh", "pr", "view", str(args.pr), "--repo", args.repo, "--json", "comments"],
                              capture_output=True, text=True, timeout=60)
        if done.returncode:
            raise ValueError(done.stderr.strip() or "gh failed")
        why = loop(args.repo, args.pr, json.loads(done.stdout)["comments"])
    except (OSError, ValueError, KeyError, TypeError, subprocess.TimeoutExpired) as error:
        print(f"Could not tell whether PR #{args.pr} is in a review loop: {error}", file=sys.stderr)
        return 1
    if why:
        print(advice(args.repo, args.pr, why), file=sys.stderr)
        return 2
    print(f"PR #{args.pr} is not in a review loop.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
