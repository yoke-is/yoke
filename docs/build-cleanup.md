# Clearing finished build output

A Mac that runs many agents fills its disk with the build output of worktrees nobody works in any
more. Once a day Yoke clears it on each Mac a project's agents run on. Settings → Disk space says
whether it is on and what the last run on each Mac did.

## When it runs

Deleting counts as a high-risk action, so it runs only while Autonomy lets those go without asking:
at Senior and YOLO, unless **Ask before other actions at** is set to High or lower, and at any other level
where that is set to Very high. It never runs from a Mac that hosts no project, and never for a project that
Mac joined as a guest: a Mac that hosts projects and has joined others clears up for its own. Nor does it run
in a checkout that holds the folder of a project whose tasks aren't in bd, which Settings says.
Several projects can work in one checkout. So on each Mac every swarm that is open there counts,
whichever project it is of. A suspended swarm can't be asked, so the checkout its folder is in waits
until it is open again or removed with `kitchen close`. For all of these a folder around the checkout, such
as `~/projects`, counts as one in it.
Two projects can have one folder saved in two ways: with a slash at the end, through a link, or on one
Mac under two names. So before a run Yoke asks each Mac which of the saved folders are the same one
there, and counts those as one. If a Mac doesn't answer, a checkout that one of its projects may be in
(one with a folder at the same path, say) is left alone and tried again later; so is one that projects
under two logins of a Mac use. If that Mac is gone for good, remove its project from Yoke. Such a folder
that the login doing the cleanup isn't allowed to open could be a link to anywhere, so nothing on that Mac
goes until it can be opened; `build-cleanups.jsonl` in Yoke's folder names it. The same goes for the folder
of any project, swarm or agent on that Mac in a repo whose worktrees git can't list, since one of them may
use a build folder there.
The app must be open; other Macs are reached over the connection the app already uses for them. A Mac
that was asleep, or where something couldn't be checked, is tried again after six hours, and Settings
says it couldn't check everything. Apart from the two cases above, and a tracker a swarm
claims from that can't be read or told (see What goes), one folder or checkout that can't be checked
doesn't hold up the project's others.

Stop ends it, and so does an Autonomy level that asks. A look under way ends at once on this Mac; on
another Mac it may finish. A look removes nothing; the only thing it can change is to undo a cut-off
removal, as below. A removal under way is told to end, on another Mac too. If it is still checking, the
folder is put back whole. If files were already going, it stops there: what is left is put back, and
Settings names the worktree. The next run after Resume checks that folder again like any other. A Mac
that can't be reached can't be told, so the removal there goes on until it can: Yoke keeps trying for up
to an hour. When Yoke loses touch with a removal, it tells it to end whether or not Stop was pressed.
It does the same at launch for one that was going when Yoke quit or crashed within the last day.
However long ago that was, Settings names its worktree from that launch until a later run of the
same folder.

## What goes

Only `src-tauri/target` and `node_modules`, only when Cargo or npm left its own marker file in it, and
only when all of this holds:

- the worktree is inside the checkout an agent works in, or inside the project's folder, and git has it
  under the name macOS itself uses (`/Users/...`, not `/System/Volumes/Data/Users/...`), since processes are
  found by that name;
- its folder is still that worktree, not one another clone has put in its place since, and no rebase is
  under way in it;
- its latest commit is exactly the head of a merged GitHub PR, and when it is the head of several, from
  whatever branch, the next point holds for each of them; when the worktree has a branch checked out, at
  least one of them is of that branch (Yoke reads the repo's 1,000 newest merged PRs);
- the commits it adds to that PR's base branch cite at least one task, and every task they cite is
  closed, in the project's tracker or one in a folder beside it (if one of those can't be read, nothing
  goes; a word that looks like a task they don't have keeps the worktree, unless it is an everyday one
  such as `feature-flag` or `bug-free`, from the list `WORDS` in the script; a task from any other tracker
  isn't recognised);
- it has no uncommitted or untracked files and isn't locked;
- no process of yours works in it or has a file in it open, no swarm open on that Mac has an agent or a
  scheduled command with its folder in it, and none of their waiting tickets or schedules names it, its branch
  or its tasks (when its name or its branch's has an accent or another letter beyond a-z in it, or no letter
  or digit, they have no waiting ticket or schedule at all: it can't be told which of them name it);
- no message from a project joined on that Mac is waiting for your Approve there, or still under way, for an
  agent with its folder in it: one that has ended starts there again once you approve (if the files that say
  so can't be read, nothing goes);
- in every other worktree, of any repo that a project in Yoke or a swarm on that Mac has its folder in, or
  that the agents of an open swarm work in: no link leads into this one from the top of that worktree, a
  folder there or right inside its `node_modules`, as `npm link` leaves;
- no other worktree of those, and no folder of a project or an open swarm, is inside this one, and no
  checkout or mounted disk inside the build folder;
- for `node_modules`, neither it nor the checkout changed in the last two days.

A tracker that a swarm on that Mac is set to claim its tasks from, on the second line of
`~/.yoke/claims/SWARM`, counts like one beside the project, wherever it is. If that file or that tracker
can't be read, or the path there is relative, starts with `~` or holds `..`, nothing goes on that Mac, for
any project. Nor does anything while a swarm there has a `/` in its name, which `kitchen` gives none.

Anything that can't be checked is kept. A run first looks and removes nothing, then takes one worktree
at a time, checking all of it again right before each removal and once more after setting the folder
aside; if anything in it changed meanwhile, it goes back. One run takes at most 20
folders. Source files, branches and the worktrees themselves stay.

## Known limits

- **A folder goes whole, with anything a person put in it.** Cargo's or npm's marker shows that the
  tool made the folder, not that it made every file there. A file you saved in `src-tauri/target` or
  `node_modules` is deleted with the rest, and building again doesn't bring it back. Keep your own
  files elsewhere.
- An agent that starts in a worktree in the instant after the last check can find its build output
  gone; the next build makes it again.
- An agent that Yoke's node runs is in no swarm's list, so it is seen only while its process runs. Between its
  runs its worktree can lose its build output like any other.
- A task whose tracker isn't in the project's folder or beside it, and that no swarm on the Mac is set to
  claim from, isn't recognised.
  Neither is one written another way than Yoke or bd writes it, such as `app_a1`.
- A link deeper in another worktree than the places above, deeper in its own build folders or in its `.git`
  included, or in one that was moved by hand and that git no longer lists, isn't seen. If it leads to a build folder that goes, building that one again fixes it. Nor
  is any link looked for in a checkout that holds your whole home folder, beyond those fixed places.
- Another worktree that uses a build folder by a setting, such as Cargo's `target-dir`, isn't seen either,
  nor is a link from outside every worktree, such as one in `~/.local/bin`.
- A schedule that sends a ticket shows its name, not its words, until the ticket is sent. Until then only
  its name can keep a worktree.
- A suspended swarm doesn't say where its agents work. Only the checkout its own folder is in waits; if one
  of its agents used a worktree of another checkout, that one's build output can go while it is suspended,
  and the next build makes it again.

## The record

`build-cleanups.jsonl` in Yoke's folder has a line before each removal that names the folders it may
take, which are the only ones it does take, with the command that brings each
back (`npm ci` or `cargo build`), and one for each run, with the disk's own free space
before and after. The difference is what the disk gained, other programs' writes included; it can be less than
the folders' sizes, since copies on a Mac share their blocks. One more line marks a removal, by its id, as
over or told to end; one whose Mac couldn't be reached in time has none. A run that Yoke quit during gets its line at the next
launch. If that log can't be written, nothing is
removed. The Mac it ran on keeps its own list in `~/.yoke/build-cleanup.jsonl`. If a removal is cut off there, by a crash say, the next run
gives the folder that list names its own name back, notes that there, and checks it again like any other.

The code is `src-tauri/src/build_cleanup.rs` and `scripts/worktree-cleanup.py`, which the app carries
and sends to the Mac. It needs `python3`, `git`, `gh`, `bd`, `kitchen`, `ps` and `lsof` there.
