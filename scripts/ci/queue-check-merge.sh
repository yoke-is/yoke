#!/bin/bash
# Check out current main with pull request PR merged in at HEAD_SHA, for queue-check.yml, and write
# that main's commit to GITHUB_OUTPUT. Exits 1, with the reason, when the two conflict, when the pull
# request has moved off HEAD_SHA, or when its head is on no branch of this repository.
set -euo pipefail

say() { # the reason, as the run's own error and on its summary page
  echo "::error title=Queue check::$1"
  echo "$1" >> "${GITHUB_STEP_SUMMARY:-/dev/null}"
  exit 1
}

# All in one function: the checkout below can replace or remove this file while bash reads it.
main() {
  local now main files
  [[ ${PR:-} =~ ^[0-9]+$ ]] || say "pr must be a pull request's number."
  [[ ${HEAD_SHA:-} =~ ^[0-9a-f]{40}$ ]] || say "head must be a full commit SHA, 40 characters."
  git fetch --quiet --no-tags origin +refs/heads/main:refs/remotes/origin/main "+refs/pull/$PR/head:refs/queue-check/head"
  now=$(git rev-parse refs/queue-check/head)
  [ "$now" = "$HEAD_SHA" ] || say "#$PR is now at $now, not $HEAD_SHA."
  # A run started by hand has main's caches within reach, so it takes only code that someone who
  # can push here has pushed. A fork's pull request still runs its own CI.
  if [ "${GITHUB_EVENT_NAME:-}" != pull_request ]; then
    git ls-remote --heads origin > "${RUNNER_TEMP:-/tmp}/queue-check-heads"
    grep -q "^$HEAD_SHA"$'\t' "${RUNNER_TEMP:-/tmp}/queue-check-heads" ||
      say "#$PR's head is on no branch of this repository, so it comes from a fork. This check doesn't run a fork's code."
  fi
  main=$(git rev-parse refs/remotes/origin/main)
  git checkout --quiet --detach "$main"
  if ! git -c user.name=queue-check -c user.email=queue-check@localhost merge --quiet --no-edit "$HEAD_SHA"; then
    files=$(git diff --name-only --diff-filter=U | paste -sd ' ' -)
    [ -n "$files" ] || say "Git couldn't merge #$PR with main $main."
    say "#$PR conflicts with main $main in: $files"
  fi
  echo "main=$main" >> "${GITHUB_OUTPUT:-/dev/null}"
  echo "::notice title=Queue check::Testing #$PR at $HEAD_SHA merged with main $main."
  echo "#$PR at $HEAD_SHA, merged with main $main." >> "${GITHUB_STEP_SUMMARY:-/dev/null}"
  exit 0
}
main
