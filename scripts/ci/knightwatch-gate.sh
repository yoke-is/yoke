#!/usr/bin/env bash
# Set the `knightwatch-gate` commit status on each named PR's head. It passes once KnightWatch
# approved the head, or once every blocking, high, medium and open finding in its latest review is
# answered in a `KnightWatch round:` comment (.agents/skills/knightwatch-round) from the PR's author
# or a collaborator; when KnightWatch failed the head, only its review of that head counts. It waits
# while a review runs, and passes a PR that KnightWatch has not reached
# within 45 minutes, so a busy reviewer never stalls a merge.
#
# Usage: knightwatch-gate.sh PR...
# Env:   GITHUB_REPOSITORY, GH_TOKEN
#        AT               decide as of this ISO time instead of now (replays a past PR)
#        KNIGHTWATCH_LOGIN the account KnightWatch posts as (default srosro); no one else's
#                         review or status counts
#        DRY_RUN=1        print the decisions without posting them
set -euo pipefail
repo=${GITHUB_REPOSITORY:?}
wait_min=45
kw_login=${KNIGHTWATCH_LOGIN:-srosro}
marker='<!-- knightwatch-reviewer:auto-post -->'

# Posts only a change: GitHub keeps at most 1,000 statuses per commit and context.
post() {
  [ "${DRY_RUN:-}" = 1 ] && return
  [ "$(gh api "repos/$repo/commits/$1/status" --jq '.statuses[] | select(.context == "knightwatch-gate") | "\(.state)\t\(.description)"')" = "$2"$'\t'"$3" ] && return
  gh api "repos/$repo/statuses/$1" -f context=knightwatch-gate -f state="$2" -f description="$3" >/dev/null
}

# Prints "head<TAB>state<TAB>description" for PR $1.
decide() {
  local at head author created kw comments review missing reviewed
  at=${AT:-$(date -u +%Y-%m-%dT%H:%M:%SZ)}
  read -r head author created < <(gh api "repos/$repo/pulls/$1" --jq '"\(.head.sha) \(.user.login) \(.created_at)"')
  kw=$(gh api --paginate "repos/$repo/commits/$head/statuses" \
    --jq ".[] | select(.context == \"knightwatch\" and .creator.login == \"$kw_login\" and .created_at <= \"$at\") | .state" | head -n1)
  if [ "$kw" = success ]; then printf '%s\tsuccess\tKnightWatch approved this head\n' "$head"; return; fi
  if [ "$kw" = pending ]; then printf '%s\tpending\tKnightWatch review in progress\n' "$head"; return; fi

  comments=$(gh api --paginate "repos/$repo/issues/$1/comments" --jq ".[] | select(.created_at <= \"$at\")" | jq -s .)
  review=$(jq --arg m "$marker" --arg kw "$kw_login" '[.[] | select(.user.login == $kw and (.body | contains($m)) and (.body | test("(?m)^> [^\\n]*(First review|Re-review)")))] | last' <<<"$comments")
  if [ "$review" = null ]; then
    # A failure whose review can't be read stays held; only a PR KnightWatch never reached times out.
    if [ -z "$kw" ] && (( $(date -d "$at" +%s) - $(date -d "$created" +%s) >= wait_min * 60 )); then
      printf '%s\tsuccess\tNo KnightWatch review after %s min\n' "$head" "$wait_min"
    else
      printf '%s\tpending\tWaiting for a KnightWatch review\n' "$head"
    fi
    return
  fi

  # KnightWatch failed this head: only its review of this head says what to answer. Answers to an
  # earlier head's review would pass findings they never saw, so wait for that review.
  reviewed=$(jq -r '[.body | capture("reviewed `(?<sha>[0-9a-f]{7,40})`") | .sha] | first // ""' <<<"$review")
  if [ -n "$kw" ] && { [ -z "$reviewed" ] || [[ $head != "$reviewed"* ]]; }; then
    printf '%s\tpending\tWaiting for KnightWatch'"'"'s review of this head\n' "$head"
    return
  fi

  # Finding numbers the review marks blocking, critical, high, medium or open, minus those given a
  # Fixed, Declined or Deferred line in a later `KnightWatch round:` comment.
  missing=$(jq -r --argjson review "$review" --arg m "$marker" --arg author "$author" '
    ([$review.body | scan("(?m)^([0-9]+)\\. \\[(?:blocking|critical|high|medium|open)\\]") | .[0]]) -
    ([.[] | select(.created_at > $review.created_at and (.body | contains($m) | not)
                   and (.user.login == $author or (.author_association | IN("OWNER", "MEMBER", "COLLABORATOR"))))
          | .body | select(startswith("KnightWatch round:"))
          | scan("(?m)^([0-9]+)\\. (?:Fixed in [0-9a-f]{7,}|Declined: *\\S|Deferred: *\\S)") | .[0]])
    | join(", ")' <<<"$comments")
  if [ -z "$missing" ]; then
    printf '%s\tsuccess\tEvery KnightWatch finding above low has an answer\n' "$head"
  else
    printf '%s\tfailure\tAnswer KnightWatch finding(s) %s: see .agents/skills/knightwatch-round\n' "$head" "$missing"
  fi
}

for pr in "$@"; do
  IFS=$'\t' read -r head state description < <(decide "$pr")
  echo "#$pr ${head:0:7} $state: $description"
  post "$head" "$state" "$description"
done
