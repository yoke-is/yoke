# Watching that a Mac's task list syncs

Several Macs share one task list (`bd`), and each works from its own copy. When a copy stops syncing,
agents there see no free tasks or take ones another Mac has, and nothing says so.
`scripts/tracker-sync-watch.py` makes each Mac check its own copy. It runs nothing on another Mac.

It is for the project's maintainers and needs `dolt`, `bd` and a signed-in `gh`.

## What a run does

1. It fetches the shared list and compares. The list is overdue when a change on either side has
   waited 30 minutes, or 100 changes here are unsent. When other processes hold the store and the
   fetch can't run, it compares with the shared list as the last sync left it.
2. An overdue list gets one pull and one push. If nothing is overdue after them, nothing is reported.
   A list shared through Git is pushed with `dolt`, told to keep the shared history. `bd` starts that
   history over every 64 commits, and every Mac then downloads the whole list again, so with a `dolt`
   too old to keep it nothing is sent, and the report says to update it. A list shared another way is
   pushed with `bd`. With no `dolt` at all the run can't compare, sends nothing, and reports that.
   The limit is 0, which means none. One push from any Mac with a limit the history has reached still
   starts it over for all of them, so every tool that pushes the list needs the same setting.
3. After a second failed run in a row, it reports the counts, the last check that found nothing
   overdue, and the error's last line. A list that can't be compared is reported once that has lasted
   30 minutes: no network, or a held store whose copy of the shared list has no change from the last
   30 minutes.

## Who hears

- **This Mac's lead:** the run exits 1 and prints the report, so the schedule tickets the lead. It
  repeats hourly; runs in between exit 0.
- **The lead of all the Macs:** the run opens one GitHub issue, "Task list not syncing: MAC", in the
  private repository the list syncs through, and closes it once the list syncs. It never writes to
  or reads from a public repository. `--fleet-lead`, on that lead's Mac, tickets them each open issue hourly. If the
  issue can't be opened, this Mac's lead is told to pass it on.

A Mac that is off or runs no schedule reports nothing.

## Asking the lead of all the Macs

A Mac's lead sends a question from the folder that holds `.beads`:

```
python3 -I /path/to/yoke/scripts/tracker-sync-watch.py --ask <<'EOF'
May I give back the task that both Macs claimed?
EOF
```

`SENT` means it is an open issue, "Question from the lead on: MAC", in the same private repository.
The lead of all the Macs gets it as a ticket from their next `--fleet-lead` run, and again hourly
until they close the issue with their answer as its comment; the ticket has the command. This Mac's
next run then tickets its lead with the answer. Both leads need the schedule below. It works while
the task list itself is stuck. After `NOT SENT`, send the same words again: a question that did get
through isn't asked twice.

## Setup

On each Mac there are two paths to fill in: the folder that holds the task list's `.beads`, and a
stable checkout of this repository, which has the script.

```
kitchen schedule add tracker-sync-watch --every 5m --to sous --cwd /path/to/task-list-folder --run "python3 -I /path/to/yoke/scripts/tracker-sync-watch.py"
```

`--cwd` picks the list that is watched. Without it the schedule runs in the kitchen's own folder,
whatever folder you add it from. `kitchen schedule ls` shows the folder it was given. In a folder
with no task list, the script stops at once and says so.

Add `--fleet-lead` after the script's path on the Mac whose lead coordinates the others.
