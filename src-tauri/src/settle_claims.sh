# Settles claims two Macs made on one task, so this Mac's copy of the tracker pulls again. Called by
# pull-next.sh, in the folder bd runs in, when a pull stops on a conflict; $1 is the name its
# comments go under. $2 starts the name of a file that is there from just before a settling until bd
# has worked out again what is blocked, a file for each settling. pull-next.sh calls this too when a
# pull works while one is there.
#
# Exits 0 only when no conflict is left, whether it settled each one or another agent here did, and
# what is blocked is right again.
# One transaction merges the shared tracker, picks a side for each task it has a rule for, and
# commits. Dolt refuses that commit while any other conflict is left, and the transaction then ends
# with nothing changed.
#
# The rule covers a task nobody had when the copies parted, whose copies now differ in nothing but
# who has it and whether it is closed:
#   one side closed it, the other claimed it: it stays closed;
#   both claimed it: the claim made first is kept, and the shared tracker's on a tie. This Mac's
#   is kept only once it is YOKE_SETTLE_AFTER_S (900) seconds old. A newer one may be another agent's
#   here whose next-task command is still sending it, while the other Mac's agent, whose claim did
#   arrive, has its ticket: keeping this Mac's would put both on the task.
# A claim's time is that of the commit that last gave the task to the one who has it. started_at stays
# at the first claim's when a task is given back and claimed again, and the claimed event's time is in
# the Mac's own zone.
as=${1:?name} mark=${2:?file}
age=${YOKE_SETTLE_AFTER_S:-900}; case $age in '' | *[!0-9]*) age=900 ;; esac
here=$PWD
command -v dolt >/dev/null 2>&1 || exit 1
b=$(bd where 2>/dev/null | head -n 1)
cd "$b/embeddeddolt/$(jq -r '.dolt_database // empty' "$b/metadata.json" 2>/dev/null)/" 2>/dev/null && [ -d .dolt ] || exit 1
value() { dolt sql -r csv -q "$1" 2>/dev/null | sed -n 2p; }
# Rows another process hasn't committed yet would go into this commit.
[ "$(value 'SELECT COUNT(*) FROM dolt_status')" = 0 ] || exit 1
tables() { dolt sql -r csv -q "SELECT \`table\` FROM dolt_preview_merge_conflicts_summary('main', 'origin/main')" 2>/dev/null; }
# bd ready goes by a flag that bd's own pull works out again after a merge, and a merge here isn't its.
finish() {
  cd "$here" || exit 1
  # Only the files here now: a settling that starts meanwhile isn't covered.
  set -- "$mark".*
  n=1
  until bd recompute-blocked >/dev/null 2>&1 </dev/null; do
    [ $n -lt 5 ] || { echo "No claims are in conflict now, but bd recompute-blocked failed, so bd ready may show a blocked task as free." >&2; exit 1; }
    n=$((n + 1)); sleep 2
  done
  rm -f "$@"
  exit 0
}
in=$(tables) || exit 1
case $in in
  table) finish ;; # Settled since that pull, or before it with the flag left to do.
  "table
issues") ;;
  *) exit 1 ;;
esac

# Every other column must read the same on both sides, whichever columns this bd has.
same=$(dolt sql -r csv -q "SELECT column_name FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'issues' AND column_name NOT IN ('assignee', 'status', 'started_at', 'updated_at', 'closed_at', 'close_reason', 'closed_by_session')" 2>/dev/null | awk 'NR > 1 { printf "%sour_%s <=> their_%s", (NR > 2 ? " AND " : ""), $1, $1 }')
[ -n "$same" ] || exit 1
claimed() { printf "(%s_status = 'in_progress' AND %s_assignee <> '')" "$1" "$1"; }
# Who was given each task in conflict, by which side and when: the task before and after each update
# commit the other side lacks. dolt_diff_issues says the same, but reads the whole history: 5 seconds
# or more on a large tracker. The date is read as it is: Dolt turns it into the Mac's own zone once a
# text function touches it.
claims="SELECT 'none' AS side, '' AS id, '' AS who, CAST(NULL AS DATETIME(6)) AS at"
for side in our their; do
  if [ $side = our ]; then range=origin/main..main; else range=main..origin/main; fi
  list=$(dolt sql -r csv -q "SELECT commit_hash, date, SUBSTRING_INDEX(TRIM(TRAILING ']' FROM message), '[', -1) AS task FROM dolt_log('$range') WHERE message LIKE 'bd: update%]' HAVING task IN (SELECT our_id FROM dolt_preview_merge_conflicts('main', 'origin/main', 'issues'))" 2>/dev/null) || exit 1
  claims=$claims$(printf '%s\n' "$list" | awk -F, -v side=$side -v q="'" 'NR > 1 && $3 ~ /^[A-Za-z0-9._-]+$/ {
    printf " UNION ALL SELECT %s, n.id, n.assignee, CAST(%s AS DATETIME(6)) FROM issues AS OF %s n LEFT JOIN issues AS OF %s o ON o.id = n.id WHERE n.id = %s AND n.assignee <> %s AND NOT (n.assignee <=> o.assignee)", q side q, q $2 q, q $1 q, q $1 "~1" q, q $3 q, q q }')
done
since() { printf "(SELECT MAX(at) FROM claims WHERE side = '%s' AND id = our_id AND who = %s_assignee)" "$1" "$1"; }
ours=$(since our) theirs=$(since their)
kept="(CASE WHEN NOT ($same AND base_status = 'open' AND COALESCE(base_assignee, '') = '') THEN NULL
WHEN our_status = 'closed' AND $(claimed their) THEN 'our'
WHEN their_status = 'closed' AND $(claimed our) THEN 'their'
WHEN $(claimed our) AND $(claimed their) THEN IF($ours < $theirs, IF($ours <= UTC_TIMESTAMP() - INTERVAL $age SECOND, 'our', NULL), IF($theirs <= $ours, 'their', NULL)) END)"
set_theirs=$(for c in assignee status started_at updated_at closed_at close_reason closed_by_session; do printf ', i.%s = c.their_%s' "$c" "$c"; done)
sql="SET @@autocommit = 0; SET @@dolt_allow_commit_conflicts = 1;
CREATE TEMPORARY TABLE claims AS $claims;
CALL DOLT_MERGE('origin/main', '--no-commit');
CREATE TEMPORARY TABLE settled AS SELECT our_id AS id, $kept AS kept, our_assignee, their_assignee, our_status, their_status FROM dolt_conflicts_issues;
UPDATE issues i JOIN dolt_conflicts_issues c ON i.id = c.our_id JOIN settled s ON s.id = c.our_id SET ${set_theirs#, } WHERE s.kept = 'their';
SELECT CONCAT_WS('|', 'settled', id, IF(kept = 'our', their_assignee, our_assignee), IF('closed' IN (our_status, their_status), '', IF(kept = 'our', our_assignee, their_assignee)), 'end') AS line FROM settled;
DELETE FROM dolt_conflicts_issues WHERE our_id IN (SELECT id FROM settled WHERE kept IS NOT NULL);
CALL DOLT_COMMIT('-A', '-m', 'Merge origin/main: claims on one task settled');
COMMIT;"
mine=$(mktemp "$mark.XXXXXX") || exit 1
n=1
until out=$(dolt sql -r csv -q "$sql" 2>&1); do
  # Another process has the tracker for a moment; anything else won't change.
  case $out in *'is read only'* | *'is locked'*) [ $n -lt 5 ] || { rm -f "$mine"; exit 1; } ;; *) [ "$(tables)" = table ] && finish; rm -f "$mine"; exit 1 ;; esac
  n=$((n + 1)); sleep 2
done
cd "$here" || exit 1
printf '%s\n' "$out" | tr -d '"' | grep '^settled|' | while IFS='|' read -r _ id lost holder _; do
  # Two agents of one name: nobody can be told apart to stop.
  [ "$holder" != "$lost" ] || continue
  if [ -n "$holder" ]; then said="$holder and $lost claimed this on two Macs. $holder was first and keeps it"; else said="This was closed on one Mac while $lost claimed it on another. It stays closed"; fi
  echo "$id: $said." >&2
  n=1
  until bd --actor "$as" comment "$id" "Log: $said. $lost: stop work on it." >/dev/null 2>&1 </dev/null; do
    [ $n -lt 5 ] || { echo "Couldn't write that on $id. Tell $lost to stop work on it." >&2; break; }
    n=$((n + 1)); sleep 2
  done
done
finish
