#!/usr/bin/env bash
# Tells someone when Changelog health is red: `red` opens one issue on the repo (or, while it is
# still open, adds the new failed run to it), and `green` closes that issue once the check passes
# again. The issue is found by its exact title, so a day's run never opens a second one.
# Needs gh with a token that may write issues (GH_TOKEN), and RUN_URL, the run to point at.
# Usage: changelog-health-notice.sh red|green
set -euo pipefail

title="Changelog health: yoke.is/changelog has stopped updating"
case "${1:-}" in red|green) ;; *) echo "usage: $0 red|green" >&2; exit 2 ;; esac
: "${RUN_URL:?set RUN_URL to the run this is about}"

open=$(gh issue list --state open --limit 100 --json number,title \
  --jq "map(select(.title == \"$title\")) | .[0].number // empty")

if [ "$1" = green ]; then
  [ -z "$open" ] || gh issue close "$open" --comment "Changelog health passes again: $RUN_URL"
  exit 0
fi

if [ -n "$open" ]; then
  gh issue comment "$open" --body "Still red today: $RUN_URL"
else
  gh issue create --title "$title" --body "Changelog health found commits on main, more than 2 hours old, that aren't on yoke.is/changelog or its skip list: $RUN_URL

That usually means Changelog sync has stopped. Its run says why: often the Claude token it runs on reached its weekly limit or expired, or yoke.is didn't answer. Once sync catches up, the next daily check passes and closes this issue."
fi
