# What a task may cost before its agent stops and says why: a number of tries, and dollars.
#   budget.sh ID "what this try does"  count a try, or refuse it (exit 3) once either has run out
#   budget.sh ID --check               count no try; exit 3 once the money has run out
#   budget.sh ID --gave-up "why"       tell the lead, hold the task in Blocked and let go of it
#   budget.sh --ticket ID              the lines a ticket for the task carries
# The task's metadata holds its limit of tries (budget_tries) and the count (used_tries), so the count
# goes on when another agent or Mac takes the task over. Dollars never go to the tracker: they stay
# in ~/.yoke/budgets on this Mac, ID holding what was spent here and ID.usd another limit than $25.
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

# Reads the task and stops unless this agent holds it: an old ticket can name a task someone else has now.
held() {
  j=$(bd show "$id" --json) && row=$(printf '%s' "$j" | jq -er --arg as "$as" '[.] | flatten[0] | select(.id != null) | (.metadata // {}) as $m |
    def num($k; $or): ($m[$k] | tonumber? // null) // $or | if . >= 0 then . else $or end;
    (if ((.labels // []) | index("blocked")) or .status == "blocked" then "blocked" elif .status == "in_progress" and .assignee == $as then "mine" else "other" end) + " \(num("budget_tries"; 3)) \(num("used_tries"; 0))"') ||
    { echo "Couldn't read the budget of $id, so nothing was counted. Run this again before the next try." >&2; exit 2; }
  case $row in
    blocked*) echo "$id is held in Blocked, so nothing was changed. Do no more on it until the lead takes that off." >&2; exit 4;;
    other*) echo "$as hasn't claimed $id, so nothing was changed. If your ticket gives it to you and nobody has it, claim it first (bd --actor $as update $id --claim). If someone has it, do no more on it." >&2; exit 4;;
  esac
}
held; row=${row#* }; max=${row% *}; tries=${row#* }
[ "$act" != --check ] || [ "$tries" != 0 ] || { echo 'No try is counted yet: run this with what the first one does.' >&2; exit 2; }

dir="$HOME/.yoke/budgets"; mark="$dir/session-${CODEX_THREAD_ID:-${CLAUDE_CODE_SESSION_ID-}}"; mkdir -p "$dir"
cap=; read -r cap 2>/dev/null <"$dir/$id.usd"; case $cap in ''|*[!0-9.]*) cap=25;; esac
cost=$(session_cost); blind=0; seen=
[ -z "$cost" ] || { seen=1; blind=${cost#* }; cost=${cost% *}; }
# What a task has used, and 1 once some of its use couldn't be measured.
used_by() { used=0; gap=0; read -r used gap 2>/dev/null <"$dir/$1"; }
# What this session spent since its last run goes to the task that run was for.
last=; at=; read -r last at 2>/dev/null <"$mark"
if [ -n "$seen" ] && [ -n "$last" ]; then
  used_by "$last"
  awk -v u="$used" -v g="$gap" -v c="$cost" -v a="$at" 'BEGIN { d = c - a; printf "%.4f %d\n", u + (d > 0 ? d : 0), g }' >"$dir/$last"
fi
used_by "$id"
# No try yet is a new budget: whatever this Mac kept is from an earlier one. A session that joins a
# budget under way can't know all that was spent before it.
if [ "$tries" = 0 ]; then used=0; gap=0; [ -n "$seen" ] || { gap=1; : >"$mark"; }
elif [ "$last" != "$id" ]; then gap=1; fi
echo "$used $gap" >"$dir/$id"
[ -z "$seen" ] || echo "$id $cost" >"$mark"

money=$(awk -v u="$used" 'BEGIN { printf "%.2f", u }')
if [ "$gap$blind" = 00 ]; then spent="about \$$money"; elif [ "$money" = 0.00 ]; then spent="an unknown amount"; else spent="at least \$$money"; fi
notes() {
  [ -n "$seen" ] || echo "This agent's cost can't be read here, so only its tries count."
  [ "$blind" = 0 ] || echo "Not in that amount: model calls in this session with no known price here ($blind)."
}
save() { bd --actor "$as" update "$id" "$@" >/dev/null || { echo "Couldn't write to $id. Run this again." >&2; exit 2; }; }
out=$(awk -v t="$tries" -v m="$max" -v u="$used" -v c="$cap" -v act="$act" 'BEGIN { if (t > 0 && u >= c) print "money"; else if (act != "--check" && t >= m) print "tries" }')

if [ "$act" = --gave-up ]; then
  why="Gave up after $tries $([ "$tries" = 1 ] && echo try || echo tries)"
  [ "$out" != money ] || why="$why: it ran out of its spending budget"
  bd --actor "$as" comment "$id" "Unblock: $why. $3" >/dev/null ||
    { echo "Couldn't comment on $id, so it is still yours. Run this again." >&2; exit 2; }
  held
  # The next agent starts on a fresh budget once the lead takes the label off.
  save --add-label blocked --status open --assignee '' --set-metadata used_tries=0
  : >"$mark"
  echo "$id is held in Blocked with your summary, and no longer yours. Put the same summary in your report to the lead and do nothing more on it. Once the lead has changed the plan, taking the blocked label off gives it a fresh budget."
  exit 0
fi
if [ -n "$out" ]; then
  echo "The budget for $id is out of $out: $tries of $max tries, $spent of \$$cap at API list prices."
  notes
  echo 'Stop now: start no new try. Commit what you have on its branch, then run:'
  echo "sh \"\$HOME/.yoke/keep-busy/budget.sh\" $id --gave-up \"WHAT YOU TRIED, WHERE IT STOPPED, AND WHAT WOULD GET IT MOVING\""
  echo 'Write that for a person: plain sentences, no internal ids and no dollar amounts, which stay on this Mac.'
  exit 3
fi
if [ "$act" = --check ]; then
  echo "$id: $tries of $max tries, $spent of \$$cap at API list prices."
else
  tries=$((tries + 1))
  save --set-metadata "used_tries=$tries"
  bd --actor "$as" comment "$id" "Log: Try $tries of $max: $act" >/dev/null || echo "The try is counted, but its note didn't reach the task." >&2
  echo "$id: try $tries of $max, $spent of \$$cap at API list prices so far."
fi
notes
