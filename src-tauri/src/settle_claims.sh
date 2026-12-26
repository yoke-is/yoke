# Settles claims two Macs made on one task, so this Mac's copy of the tracker pulls again. Called by
# pull-next.sh, in the folder bd runs in, when a pull fails; $1 is the name its comments go under.
#
# Exits 0 only when it settled every conflict there was. One transaction merges the shared tracker,
# picks a side for each task it has a rule for, and commits. Dolt refuses that commit while any other
# conflict is left, and the transaction then ends with nothing changed.
#
# The rule covers a task nobody had when the copies parted, whose copies now differ in nothing but
# who has it and whether it is closed:
#   one side closed it, the other claimed it: it stays closed;
#   both claimed it: the claim made first is kept, and the shared tracker's on a tie.
# A claim's time is started_at, or, where an earlier claim had set that already, the time of the
# claimer's first commit on the task. Both are UTC; the claimed event's time is the Mac's own zone.
as=${1:?name}
command -v dolt >/dev/null 2>&1 || exit 1
b=$(bd where 2>/dev/null | head -n 1)
cd "$b/embeddeddolt/$(jq -r '.dolt_database // empty' "$b/metadata.json" 2>/dev/null)/" 2>/dev/null && [ -d .dolt ] || exit 1
value() { dolt sql -r csv -q "$1" 2>/dev/null | sed -n 2p; }
# Rows another process hasn't committed yet would go into this commit.
[ "$(value 'SELECT COUNT(*) FROM dolt_status')" = 0 ] || exit 1
[ "$(value "SELECT GROUP_CONCAT(\`table\`) FROM dolt_preview_merge_conflicts_summary('main', 'origin/main')" | tr -d '"')" = issues ] || exit 1

# Every other column must read the same on both sides, whichever columns this bd has.
same=$(dolt sql -r csv -q "SELECT column_name FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'issues' AND column_name NOT IN ('assignee', 'status', 'started_at', 'updated_at', 'closed_at', 'close_reason', 'closed_by_session')" 2>/dev/null | awk 'NR > 1 { printf "%sour_%s <=> their_%s", (NR > 2 ? " AND " : ""), $1, $1 }')
[ -n "$same" ] || exit 1
claimed() { printf "(%s_status = 'in_progress' AND %s_assignee <> '')" "$1" "$1"; }
since() { printf "(CASE WHEN %s_started_at <=> base_started_at THEN (SELECT MIN(l.date) FROM dolt_log('%s') l WHERE l.message = CONCAT('bd: update (auto-commit) by ', %s_assignee, ' [', our_id, ']')) ELSE %s_started_at END)" "$1" "$2" "$1" "$1"; }
ours=$(since our origin/main..main) theirs=$(since their main..origin/main)
kept="(CASE WHEN NOT ($same AND base_status = 'open' AND COALESCE(base_assignee, '') = '') THEN NULL
WHEN our_status = 'closed' AND $(claimed their) THEN 'our'
WHEN their_status = 'closed' AND $(claimed our) THEN 'their'
WHEN $(claimed our) AND $(claimed their) THEN IF($ours < $theirs, 'our', IF($theirs <= $ours, 'their', NULL)) END)"
set_theirs=$(for c in assignee status started_at updated_at closed_at close_reason closed_by_session; do printf ', i.%s = c.their_%s' "$c" "$c"; done)
sql="SET @@autocommit = 0; SET @@dolt_allow_commit_conflicts = 1;
CALL DOLT_MERGE('origin/main', '--no-commit');
CREATE TEMPORARY TABLE settled AS SELECT our_id AS id, $kept AS kept, our_assignee, their_assignee, our_status, their_status FROM dolt_conflicts_issues;
UPDATE issues i JOIN dolt_conflicts_issues c ON i.id = c.our_id JOIN settled s ON s.id = c.our_id SET ${set_theirs#, } WHERE s.kept = 'their';
SELECT CONCAT_WS('|', 'settled', id, IF(kept = 'our', their_assignee, our_assignee), IF('closed' IN (our_status, their_status), '', IF(kept = 'our', our_assignee, their_assignee)), 'end') AS line FROM settled;
DELETE FROM dolt_conflicts_issues WHERE our_id IN (SELECT id FROM settled WHERE kept IS NOT NULL);
CALL DOLT_COMMIT('-A', '-m', 'Merge origin/main: claims on one task settled');
COMMIT;"
n=1
until out=$(dolt sql -r csv -q "$sql" 2>&1); do
  # Another process has the tracker for a moment; anything else won't change.
  case $out in *'is read only'* | *'is locked'*) [ $n -lt 5 ] || exit 1 ;; *) exit 1 ;; esac
  n=$((n + 1)); sleep 2
done
cd "$OLDPWD" || exit 0
printf '%s\n' "$out" | tr -d '"' | grep '^settled|' | while IFS='|' read -r _ id lost holder _; do
  # Two agents of one name: nobody can be told apart to stop.
  [ "$holder" != "$lost" ] || continue
  if [ -n "$holder" ]; then said="$holder and $lost claimed this on two Macs. $holder was first and keeps it"; else said="This was closed on one Mac while $lost claimed it on another. It stays closed"; fi
  echo "$id: $said." >&2
  bd --actor "$as" comment "$id" "Log: $said. $lost: stop work on it." >/dev/null 2>&1 </dev/null
done
exit 0
