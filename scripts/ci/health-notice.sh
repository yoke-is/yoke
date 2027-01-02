#!/usr/bin/env bash
# Tells someone when a daily check is red: `red` opens one issue on the repo (or, while it is
# still open, adds the new failed run to it), and `green` closes that issue once the check passes
# again. The issue is found by its exact title, so a day's run never opens a second one.
# Needs gh with a token that may write issues (GH_TOKEN), RUN_URL, the run to point at, TITLE, the
# issue's title, and for red BODY, what the failure means and what to do. TODAY, when set, is what
# this run found: it goes in the comment on an issue that is already open.
# Usage: health-notice.sh red|green
set -euo pipefail

case "${1:-}" in red|green) ;; *) echo "usage: $0 red|green" >&2; exit 2 ;; esac
: "${RUN_URL:?set RUN_URL to the run this is about}"
: "${TITLE:?set TITLE to the title of the issue}"

open=$(gh issue list --state open --limit 100 --json number,title | TITLE="$TITLE" \
  jq -r 'map(select(.title == env.TITLE)) | .[0].number // empty')

if [ "$1" = green ]; then
  [ -z "$open" ] || gh issue close "$open" --comment "This check passes again: $RUN_URL"
  exit 0
fi

if [ -n "$open" ]; then
  gh issue comment "$open" --body "Still red today: $RUN_URL${TODAY:+

$TODAY}"
else
  gh issue create --title "$TITLE" --body "${BODY:?set BODY to what the failure means}

Failed run: $RUN_URL"
fi
