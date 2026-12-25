# What a task may cost before its agent stops and says why: a number of tries, and dollars.
#   budget.sh ID "what this try does"  count a try, or refuse it (exit 3) once either has run out
#   budget.sh ID --check               count no try; exit 3 once the money has run out
#   budget.sh ID --gave-up "why"       tell the lead, hold the task in Blocked and let go of it
#   budget.sh --ticket ID              the lines a ticket for the task carries
# The task's own metadata sets its limits (budget_tries, budget_usd) and keeps what it has used
# (used_tries, used_usd), so the count goes on when another agent or Mac takes the task over.
if [ "${1-}" = --ticket ]; then
  [ -n "${2-}" ] || exit 2
  b="sh \"\$HOME/.yoke/keep-busy/budget.sh\" $2"
  printf '\nThis task has a budget of tries and money. Before each try, the first one too, run:\n%s "WHAT THIS TRY DOES"\nA new try is a new approach after one failed. In a long try, run it with --check about once an hour instead. When it says the budget is out, stop and follow what it prints.\n' "$b"
  exit 0
fi
id=${1-}; act=${2-}
case $id in ''|-*) act=;; esac
[ -n "$act" ] || { echo 'usage: budget.sh ID "what this try does" | ID --check | ID --gave-up "why"' >&2; exit 2; }
[ "$act" != --gave-up ] || [ -n "${3-}" ] || { echo 'Say why: what you tried, where it stopped and what would get it moving.' >&2; exit 2; }

# This session's cost so far in dollars at API list prices, then how many calls had no known price.
# Prints nothing for a CLI whose use can't be read. A Codex agent's own subagents aren't counted.
session_cost() {
  if [ -n "${CODEX_THREAD_ID-}" ]; then
    find "${CODEX_HOME:-$HOME/.codex}/sessions" -name "rollout-*$CODEX_THREAD_ID.jsonl" -exec cat {} + 2>/dev/null |
      grep -E '"(turn_context|token_count)"' | jq -Rrn '
      # Dollars per million tokens: input, cached input, output.
      {"gpt-6.3-astra": [8, 0.4, 40], "gpt-6.2-astra": [8, 0.4, 40]} as $price |
      reduce (inputs | fromjson?) as $l ({usd: 0, blind: 0, n: 0};
        if $l.type == "turn_context" then .model = ($l.payload.model // .model)
        elif $l.payload.type == "token_count" and $l.payload.info.last_token_usage != null and $l.payload.info.total_token_usage != .total then
          .total = $l.payload.info.total_token_usage | .n += 1 | $l.payload.info.last_token_usage as $u | $price[.model // ""] as $p |
          if $p == null then .blind += 1
          else ($u.cached_input_tokens // 0) as $c | .usd += ((($u.input_tokens // 0) - $c) * $p[0] + $c * $p[1] + ($u.output_tokens // 0) * $p[2]) / 1e6 end
        else . end) | select(.n > 0) | "\(.usd) \(.blind)"'
  elif [ -n "${CLAUDE_CODE_SESSION_ID-}" ]; then
    find "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects" \( -name "$CLAUDE_CODE_SESSION_ID.jsonl" -o -path "*/$CLAUDE_CODE_SESSION_ID/*.jsonl" \) -exec cat {} + 2>/dev/null |
      grep '"usage"' | jq -Rrn '
      # Dollars per million tokens: input, cache read, output. A 5-minute cache write costs 1.25
      # times input and a 1-hour one twice.
      def price($long):
        if test("^claude-(fable|mythos)-5-2") then [8, 0.2, 40]
        elif test("^claude-(fable|mythos)-5-1") then [10, 0.25, 50]
        elif test("^claude-(fable|mythos)-5(-2[0-9]{7})?$") then [10, 1, 50]
        elif test("^claude-opus-5-[56]") then [4, 0.2, 20]
        elif test("^claude-opus-(5(-2[0-9]{7})?$|4-[5-8])") then [5, 0.5, 25]
        elif test("^claude-sonnet-5-[56]") then [2, 0.1, 10]
        elif test("^claude-sonnet-5(-2[0-9]{7})?$") then [2, 0.2, 10]
        elif test("^claude-sonnet-4-6") then [3, 0.3, 15]
        elif test("^claude-haiku-5-5") then (if $long then [0.5, 0.05, 2.5] else [0.1, 0.01, 0.5] end)
        elif test("^claude-haiku-4-5") then [1, 0.1, 5]
        else null end;
      # A message is written again as it streams: the last line of each has its whole count.
      reduce (inputs | fromjson? | select(.type == "assistant" and .message.id != null and .message.model != "<synthetic>")) as $l ({};
        .["\($l.message.id):\($l.requestId)"] = $l.message) |
      [.[] | .usage as $u | ($u.input_tokens // 0) as $in | ($u.cache_read_input_tokens // 0) as $read |
        ($u.cache_creation_input_tokens // 0) as $write | ($u.cache_creation.ephemeral_1h_input_tokens // 0) as $hour |
        ((.model // "") | price($in + $read + $write > 100000)) as $p |
        if $p == null then null
        else ($in * $p[0] + $read * $p[1] + ($write - $hour) * $p[0] * 1.25 + $hour * $p[0] * 2 + ($u.output_tokens // 0) * $p[2]) / 1e6
          * (if $u.speed == "fast" then 2 else 1 end) end] |
      select(length > 0) | "\(map(. // 0) | add) \(map(select(. == null)) | length)"'
  fi
}

j=$(bd show "$id" --json) && row=$(printf '%s' "$j" | jq -er '[.] | flatten[0] | select(.id != null) | (.metadata // {}) as $m |
  def num($k; $or): ($m[$k] | tonumber? // null) // $or | if . >= 0 then . else $or end;
  "\(num("budget_tries"; 3)) \(num("budget_usd"; 25)) \(num("used_tries"; 0)) \(num("used_usd"; 0))"') ||
  { echo "Couldn't read the budget of $id, so nothing was counted. Run this again before the next try." >&2; exit 2; }
# shellcheck disable=SC2086
set -- "$id" "$act" "${3-}" $row
max=$4; cap=$5; tries=$6; used=$7

# What this session spent since it last ran this for the same task goes on the task. A session's
# first run for a task only marks where it starts, so work before it never counts here.
cost=$(session_cost); blind=0; seen=
if [ -n "$cost" ]; then
  blind=${cost#* }; cost=${cost% *}
  mark="$HOME/.yoke/budgets/${CODEX_THREAD_ID:-$CLAUDE_CODE_SESSION_ID}"
  mkdir -p "$HOME/.yoke/budgets"
  read -r last at 2>/dev/null <"$mark" || { last=; at=; }
  [ "$last" != "$id" ] || used=$(awk -v u="$used" -v c="$cost" -v a="$at" 'BEGIN { d = c - a; printf "%.4f", u + (d > 0 ? d : 0) }')
  seen=1
fi
# Marked only once the task has the new total, so a failed write counts that money next time.
save() {
  bd --actor "$as" update "$id" "$@" >/dev/null || { echo "Couldn't write to $id, so nothing was counted. Run this again." >&2; exit 2; }
  [ -z "$seen" ] || printf '%s %s\n' "$id" "$cost" >"$mark"
}
money=$(awk -v u="$used" 'BEGIN { printf "%.2f", u }')
if [ "$money" = 0.00 ] && { [ -z "$seen" ] || [ "$blind" != 0 ]; }; then spent="an unknown amount"; else spent="about \$$money"; fi
notes() {
  [ -n "$seen" ] || echo "This agent's cost can't be read here, so only its tries count."
  [ "$blind" = 0 ] || echo "Not in that amount: model calls in this session with no known price here ($blind)."
}

if [ "$act" = --gave-up ]; then
  bd --actor "$as" comment "$id" "Unblock: Gave up after $tries $([ "$tries" = 1 ] && echo try || echo tries) and $spent. $3" >/dev/null ||
    { echo "Couldn't comment on $id, so it is still yours. Run this again." >&2; exit 2; }
  # The next agent starts on a fresh budget once the lead takes the label off.
  save --add-label blocked --status open --assignee '' --set-metadata used_tries=0 --set-metadata used_usd=0
  echo "$id is held in Blocked with your summary, and no longer yours. Put the same summary in your report to the lead and do nothing more on it. Once the lead has changed the plan, taking the blocked label off gives it a fresh budget."
  exit 0
fi

out=$(awk -v t="$tries" -v m="$max" -v u="$used" -v c="$cap" -v check="$act" 'BEGIN { if (u >= c) print "money"; else if (check != "--check" && t >= m) print "tries" }')
if [ -n "$out" ]; then
  save --set-metadata "used_usd=$used"
  echo "The budget for $id is out of $out: $tries of $max tries, $spent of \$$cap at API list prices."
  notes
  echo 'Stop now: start no new try. Commit what you have on its branch, then run:'
  echo "sh \"\$HOME/.yoke/keep-busy/budget.sh\" $id --gave-up \"WHAT YOU TRIED, WHERE IT STOPPED, AND WHAT WOULD GET IT MOVING\""
  echo 'Write that for a person: plain sentences, no internal ids.'
  exit 3
fi
if [ "$act" = --check ]; then
  save --set-metadata "used_usd=$used"
  echo "$id: $tries of $max tries, $spent of \$$cap at API list prices."
else
  tries=$((tries + 1))
  save --set-metadata "used_tries=$tries" --set-metadata "used_usd=$used"
  bd --actor "$as" comment "$id" "Log: Try $tries of $max: $act" >/dev/null || echo "The try is counted, but its note didn't reach the task." >&2
  echo "$id: try $tries of $max, $spent of \$$cap at API list prices so far."
fi
notes
