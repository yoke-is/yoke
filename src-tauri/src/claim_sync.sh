#!/bin/sh
# Resolve only modified issue rows on a private branch. Other conflicts leave main untouched.
# A close wins; otherwise keep a claim over its release, and the earlier competing claim.
set -eu
b=$(bd where | head -n 1)
database=$(jq -er '.dolt_database' "$b/metadata.json")
db=$b/embeddeddolt/$database
[ -d "$db/.dolt" ] || { echo "claim sync: no Dolt store at $db" >&2; exit 2; }
branch=yoke-claim-sync-$$
deadline=$(( $(date +%s) + 120 ))
dq() {
  while :; do
    if answer=$(cd "$db" && dolt "$@" 2>&1); then printf '%s\n' "$answer"; return 0; fi
    case $answer in
      *'read only'*|*'locked by another'*|*'database is locked'*)
        [ "$(date +%s)" -lt "$deadline" ] && sleep 1 && continue ;;
    esac
    printf 'claim sync: %s\n' "$answer" >&2; return 1
  done
}
sql() { dq --branch "$branch" sql -r csv -q "$1"; }
val() { result=$(sql "$1") || return 1; printf '%s\n' "$result" | sed -n 2p | tr -d '"\r'; }
refuse() { echo "claim sync: refusing: $*; main was not changed" >&2; exit 2; }
dq fetch origin >/dev/null
before=$(dq sql -r csv -q "select hashof('main')" | sed -n 2p | tr -d '"\r')
theirs=$(dq sql -r csv -q "select hashof('origin/main')" | sed -n 2p | tr -d '"\r')
base=$(dq sql -r csv -q "select dolt_merge_base('main','origin/main')" | sed -n 2p | tr -d '"\r')
[ -n "$before" ] && [ -n "$theirs" ] && [ -n "$base" ] || refuse 'could not read merge parents'
dq branch "$branch" "$before" >/dev/null
scratch=$(mktemp -d)
cleanup() {
  dq branch -D "$branch" >/dev/null || echo "claim sync: could not remove temporary branch $branch" >&2
  rm -rf "${scratch:?}"
}
trap cleanup EXIT
trap 'exit 1' INT TERM
[ "$(val 'select count(*) from dolt_status')" = 0 ] || refuse 'uncommitted tables'
sql "set @@dolt_allow_commit_conflicts = 1; call dolt_merge('$theirs')" >/dev/null
others=$(val 'select group_concat(`table`) from dolt_conflicts where `table` <> '\''issues'\''')
schema=$(val 'select count(*) from dolt_schema_conflicts')
violations=$(val 'select count(*) from dolt_constraint_violations')
[ -z "$others" ] && [ "$schema" = 0 ] && [ "$violations" = 0 ] || refuse "conflicts outside issues [$others], schema $schema, constraints $violations"
[ "$(val "select count(*) from dolt_conflicts_issues where our_diff_type <> 'modified' or their_diff_type <> 'modified'")" = 0 ] || refuse 'conflicting issue added or deleted'
count=$(val 'select count(*) from dolt_conflicts_issues')
[ "$count" != 0 ] || { echo 'claim sync: no issue conflict remains; pull again' >&2; exit 0; }
claim_cols='status assignee closed_at close_reason closed_by_session started_at'
our_claim=false; their_claim=false
for col in $claim_cols; do
  if [ "$col" = assignee ]; then
    our="nullif(c.our_assignee, '')"; their="nullif(c.their_assignee, '')"; old="nullif(c.base_assignee, '')"
  else our=c.our_$col; their=c.their_$col; old=c.base_$col; fi
  our_claim="$our_claim or not ($our <=> $old)"
  their_claim="$their_claim or not ($their <=> $old)"
done
[ "$(val "select count(*) from dolt_conflicts_issues c where ($our_claim) and ($their_claim) and not (our_status <=> their_status) and coalesce(our_status, '') <> 'closed' and coalesce(their_status, '') <> 'closed' and (coalesce(our_status, '') not in ('open','in_progress') or coalesce(their_status, '') not in ('open','in_progress'))")" = 0 ] || refuse 'conflicting issue status would discard a hold'
closed="((c.our_status = 'closed') <> (c.their_status = 'closed'))"
raced="(coalesce(c.base_assignee, '') = '' and coalesce(c.our_assignee, '') <> '' and coalesce(c.their_assignee, '') <> '' and c.our_assignee <> c.their_assignee and c.our_status <> 'closed' and c.their_status <> 'closed')"
claim_theirs="case when $closed then c.their_status = 'closed' when not ($our_claim) then true when not ($their_claim) then false when (coalesce(c.our_assignee, '') <> '') <> (coalesce(c.their_assignee, '') <> '') then coalesce(c.their_assignee, '') <> '' when $raced then coalesce(c.their_started_at <= c.our_started_at, true) else c.their_updated_at > c.our_updated_at end"
other_theirs="case when $closed then c.their_status = 'closed' else c.their_updated_at > c.our_updated_at end"
raw_cols=$(sql "select column_name from information_schema.columns where table_schema = database() and table_name = 'issues' and column_name not in ('id','updated_at') order by ordinal_position")
cols=$(printf '%s\n' "$raw_cols" | sed 1d | tr -d '"\r')
[ -n "$cols" ] || refuse 'could not read issue columns'
sets='i.updated_at = greatest(c.our_updated_at, c.their_updated_at)'
for col in $cols; do
  case " $claim_cols " in
    *" $col "*) expression="case when $claim_theirs then c.their_$col else c.our_$col end" ;;
    *) expression="case when c.our_$col <=> c.base_$col then c.their_$col when c.their_$col <=> c.base_$col then c.our_$col when $other_theirs then c.their_$col else c.our_$col end" ;;
  esac
  sets="$sets, i.\`$col\` = $expression"
done
sql "set @@dolt_allow_commit_conflicts = 1; update issues i join dolt_conflicts_issues c on i.id = c.our_id set $sets; call dolt_conflicts_resolve('--ours','issues')" >/dev/null
[ "$(val 'select count(*) from dolt_conflicts')" = 0 ] || refuse 'conflicts remain'
sql "call dolt_add('-A'); call dolt_commit('-m', 'Yoke: settle competing task claims', '--author', 'Yoke <yoke@localhost>')" >/dev/null
merged=$(val "select hashof('$branch')")
# An unchanged row in both parents must stay unchanged, in every table carrying task history.
for table in issues comments events dependencies labels; do
  pk=$(val "select group_concat(column_name order by ordinal_position) from information_schema.key_column_usage where table_schema = database() and table_name = '$table' and constraint_name = 'PRIMARY'")
  [ -n "$pk" ] || refuse "no primary key for $table"
  dk=$(printf '%s' "$pk" | awk -F, '{for(i=1;i<=NF;i++) printf "%scoalesce(d.to_%s,d.from_%s)",(i>1?",char(0),":""),$i,$i}')
  ek=$(printf '%s' "$pk" | awk -F, '{for(i=1;i<=NF;i++) printf "%scoalesce(e.to_%s,e.from_%s)",(i>1?",char(0),":""),$i,$i}')
  for pair in "$before:$theirs" "$theirs:$before"; do
    parent=${pair%%:*}; other=${pair#*:}
    # Separate diff reads avoid joining two Dolt table functions in one query.
    sql "select hex(concat($ek)) from dolt_diff('$base','$other','$table') e" >"$scratch/other.csv"
    sql "select hex(concat($dk)) from dolt_diff('$parent','$merged','$table') d" >"$scratch/merged.csv"
    sed 1d "$scratch/other.csv" | LC_ALL=C sort -u >"$scratch/other"
    sed 1d "$scratch/merged.csv" | LC_ALL=C sort -u >"$scratch/merged"
    [ -z "$(LC_ALL=C comm -23 "$scratch/merged" "$scratch/other")" ] || refuse "$table lost an unchanged row"
  done
done
bd --actor Yoke vc merge "$branch" >/dev/null
echo 'claim sync: settled issue rows; pulling the tracker again' >&2
