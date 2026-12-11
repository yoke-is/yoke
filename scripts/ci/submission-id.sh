#!/usr/bin/env bash
# Print a notarization submission id read from notarytool's JSON on stdin, or nothing.
#   submit    the result of `notarytool submit --output-format json`
#   history   `notarytool history --output-format json`: the newest submission (listed first)
# Input that isn't JSON (a crash, an error message) prints nothing.
set -euo pipefail

case "${1:-}" in
  submit) path='j.id' ;;
  history) path='j.history?.[0]?.id' ;;
  *) echo "usage: scripts/ci/submission-id.sh submit|history < json" >&2; exit 2 ;;
esac
node -e "let j; try { j = JSON.parse(require('fs').readFileSync(0, 'utf8')) } catch { process.exit(0) }
const id = $path; if (typeof id === 'string') console.log(id)"
