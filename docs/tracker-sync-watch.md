# Watching that a Mac's task list syncs

Several Macs share one task list (`bd`), and each works from its own copy. When a copy stops syncing,
agents there see no free tasks or take ones another Mac has, and nothing says so.
`scripts/tracker-sync-watch.py` makes each Mac check its own copy. It runs nothing on another Mac.

It is for the project's maintainers and needs `dolt`, `bd` and a signed-in `gh`.

## What a run does

1. It fetches the shared list and compares. The list is overdue when a change on either side has
   waited 30 minutes, or 100 changes here are unsent.
2. An overdue list gets one `bd dolt pull` and `bd dolt push`. If nothing is overdue after them,
   nothing is reported.
3. After a second failed run in a row, it reports the counts, the last check that found nothing
   overdue, and the error's last line. A list that can't be compared (no network, a locked store) is reported once
   that has lasted 30 minutes.

## Who hears

- **This Mac's lead:** the run exits 1 and prints the report, so the schedule tickets the lead. It
  repeats hourly; runs in between exit 0.
- **The lead of all the Macs:** the run opens one GitHub issue, "Task list not syncing: MAC", in the
  private repository the list syncs through, and closes it once the list syncs. It never writes to
  or reads from a public repository. `--fleet-lead`, on that lead's Mac, tickets them each open issue hourly. If the
  issue can't be opened, this Mac's lead is told to pass it on.

A Mac that is off or runs no schedule reports nothing.

## Setup

On each Mac, in the folder that holds `.beads`, with the path of a stable checkout:

```
kitchen schedule add tracker-sync-watch --every 5m --to sous --run "python3 -I /path/to/yoke/scripts/tracker-sync-watch.py"
```

Add `--fleet-lead` after the script's path on the Mac whose lead coordinates the others.
