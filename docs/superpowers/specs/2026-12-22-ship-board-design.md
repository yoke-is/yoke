# Ship board: pull requests, and their tasks, through to delivery

Status: proposed, for review before any code.

Sources: the founder's messages msg-01MAG2D9FAAR7C48XMH7F40F6Z (with the Ship capture, e0ac438f) and msg-01MAG3GQTD303D5EMXXPT9WVRB. The later message wins where they differ. Mockup: [ship-board.png](../../mockups/ship-board.png), drawn from the sketch in the capture.

## 1. What the founder asked for

- "A view of which tasks are in which pull request and a status of which ones are open, merged, and then delivered out to production."
- Pills for the PRs, which expand to show their tasks, and a click through to the PR on GitHub.
- "The tasks can basically flow from the build page through the ship page to show how those tasks are getting out to production."
- "The ship page will probably look different for each project depending on what shipping it means. To the extent that we can learn and understand what shipping means for any given project and then show that, that would be ideal."

The sketch has three columns, PR headings in each, and the Board's own task cards hanging under each PR. So the unit that moves is the PR, and what you read is its tasks.

## 2. The screen

Ship (the `deploy` view today, renamed by the header work) gets a switch: **Board** and **Deploys**. Deploys is today's page, unchanged: preview deploys, access, history, the deployment note, Knightwatch, CI and shipping stats. Ship opens on Board, and then on whichever of the two was picked last; the switch always shows. The row under the header names the repository the board follows: "acme/notes · Read from GitHub 1 minute ago". When the project's folder holds other GitHub repositories it adds "Not shown: acme/site", naming each one, so the board never looks complete when it isn't.

Three columns by default, named as the founder did. A project can add one stage between the last two (§5).

| Column | Holds |
|---|---|
| **Open pull request** | Every open PR, drafts included and marked Draft |
| **Merged pull request** | Merged PRs not known to be delivered |
| **Delivered to production** | Up to 100 of the latest PRs whose code is in what the project last shipped |

- **PR heading:** the existing PR pill (`src/components/prPill.ts`) and the PR's title. The pill opens GitHub. The arrow folds the PR, which then shows its task count.
- **Tasks:** the Board's task pill, title and status under the PR. A click opens the task's panel, as on the Board. Only status is shown, never "done" because a PR merged.
- **Open by default**, so tasks are visible as they move. Collapse all and each fold are remembered per project on the Mac.
- **A task in several PRs** shows under each, and says so: "1 of its 2 PRs is merged". When older merged PRs weren't read, it says only what the board shows: "in 2 PRs here, 1 merged".
- **A PR that names no task** stays on the board and says "No task named in this PR".
- **Closed without merging:** not shown.
- **Merged into a branch other than the default:** not shown once merged. Its work reaches production through the PR that brings that branch in, once that PR is open. Until then, or when a release is cut straight from that branch, its tasks aren't on Ship; the Board still shows them.
- Order: newest change first. A column draws 50 PRs and then Show more, with the count of all it holds in its heading. Nothing here waits on the person, so this hides no action.
- At phone width the columns stack, as the Board's do.
- **Before the first answer:** "Reading pull requests…". If that read fails: "Couldn't read pull requests from GitHub", with Try again. A repository with no pull requests says "No pull requests yet". Deploys is one press away in each case.
- **No repository to follow (`no_repo`):** one message replaces the columns. With repositories in `other_repos`: "This folder has several repositories and Yoke can't tell which to show", then their names. With none: "No GitHub repository in this project's folder". Letting the host pick one is not in this version.
- **One merged pull request Yoke can't check:** when what shipped is known but `delivered` is in its `unknown`, it stays under Merged and its own row says why.

Read-only: no dragging, because a card's column is a fact read from GitHub.

## 3. Which tasks a PR carries

Read from the PR's commit messages, then its branch name and description, keeping only ids that exist in the project's tracker. A done task whose close reason names the PR counts too (`shippedIn` in `src/shipStageLogic.ts`).

Measured on this repository on 2026-12-22, commits are where the link is:

| PRs | Name a real task in a commit | In the description |
|---|---|---|
| 261 open | 238 | 3 |
| Latest 200 merged | 188 | 6 |

42 of the open PRs name more than one task, and 26 tasks are in more than one open PR, so both directions are ordinary.

A commit that only mentions a task links it too. That is the cost of not guessing at intent, and the pill's hover says where the id was found.

## 4. What Delivered means

Merged is not delivered. A PR is delivered only when its merge commit is in what the project last shipped.

**Which shipment.** Yoke answers this itself only where GitHub's records point one way:

1. The host's choice for the project, once made.
2. An environment named `production` (in any capitals) with at least one deployment, in a repository without a published release that isn't a prerelease: its newest successful one. With such a release too, the host picks (rule 4): a site and an app can ship apart, and following the site would show the app's PRs as delivered before its release. If the releases can't be read, what shipped is unknown.
3. A repository with releases and no deployments at all: its latest published release that isn't a prerelease.
4. Anything else with an environment or a release to pick from: the host picks once.
5. Nothing to pick from: unknown, and the Delivered column says why: "GitHub has no record of a deployment or release here".

Rules 2 and 3 are today's (`shipped_point` in `src-tauri/src/pull_requests.rs`), with two repairs, except that `shipped_point` still follows production beside a release until step 5. Yoke asks for the `production` environment's own deployments, so a run of staging deployments can't push it out of view. And it walks back past failed and unfinished ones to the newest that succeeded, of the latest 30, because a failed deploy leaves the earlier one live. If none succeeded, or the read fails, what shipped is unknown: it never falls through to a release.

**Picking.** This repository needs rule 4: it records staging deployments and ships releases, so today no PR here can ever read as delivered. Until the host picks, merged PRs stay under Merged and the Delivered column holds one question, "What counts as in production?", with a button for each environment and for Releases, and the recommended one first. The recommendation is the environment GitHub marks as production when there is exactly one, else Releases when there are any, else none. GitHub keeps that mark on deployments, so Yoke reads it from each environment's own newest one. It only orders the buttons: nothing reads as delivered because of it.

Once settled, the column's second line says what was read, "In release v0.1.33" or "In the production deployment of Dec 22", with **Change** beside it, which offers the same list and None. After None the line says "Not following a deployment or release", with Change still beside it, and Delivered stays empty. The choice is saved on the Mac in `ship-target.json`, each change a line in `ship-target.jsonl` with who, when, before and after, and Undo.

**The check.** One comparison, `compare/<shipped>...<default branch>`, lists the commits not shipped yet. A merged PR whose merge commit is in that list isn't delivered; one that isn't in the list is. One that GitHub gives no merge commit for can't be looked up, so it stays under Merged as unknown. The default branch is resolved to its newest commit first and the comparison uses that commit, so pages can't shift under it. GitHub dates that answer once it is ready, so the branch may have been read up to 30 seconds before, the longest Yoke waits for one. A PR that merged from then on stays under Merged until the next read, or one that merged between the two reads would look delivered. The commit's date can't decide it: a merge queue makes the commit minutes before the PR merges. Tried here against v0.1.33: it found 14 PRs not in the release, agreed with a separate comparison for each of 12 PRs, and caught 2 that merged before the release was published but aren't in it, which comparing dates would have got wrong.

**Unknown is said, not guessed.** Each of these leaves a merged PR under Merged, with the reason in the column's second line or on the PR:

- What the column follows has nothing Yoke can use (no successful deployment, no published release that isn't a prerelease, or a tag Yoke won't put in a request, such as `release/1.0`), or GitHub couldn't be read: "Can't tell what's in production", with Change still beside it.
- The comparison is cut short (GitHub lists commits in pages; Yoke reads up to 1,000). Then a PR in the part that was read is "not delivered", and every other merged PR is unknown, so Delivered is empty and says why.

A rollback that records a deployment of the older commit moves PRs back to Merged.

**Limit.** One repository can ship several things: this one has an app, a server and a web app. The last column follows one of them, and its second line names which. Following several to production at once is left out until someone needs it (§8).

Three cases can show a PR as delivered when it isn't, and GitHub doesn't tell Yoke about any of them:

- A rollback that GitHub has no record of, or one recorded against the newest commit.
- A default branch rewritten by a force-push that drops a merged PR's commit.
- A site deployed with no record on GitHub in a repository that also cuts releases (rule 3). The second line names the release, and Change corrects it.

## 5. Learning what shipping means

Yoke works it out where the evidence is clear, and otherwise asks once with a recommendation (§4). Deploys already lists the same evidence and lets the Concierge write `.yoke/deploy.md`. That note is prose, so the board doesn't parse it.

What differs between projects:

- **What the last column follows.** A site deploy ("In the production deployment of Dec 22"), a release ("In release v0.1.33"), or an app build that the repository records as an environment, such as `ios-release`. Its name stays Delivered to production.
- **A stage before it.** A project may pass through staging first. Yoke lists every other environment that has a successful deployment under **Add a stage**, beside Change. Adding one puts a column before Delivered, named for it: "On web-staging". It holds the merged PRs in that environment's newest successful deployment that aren't delivered yet. [Mockup](../../mockups/ship-board-stages.png).

Yoke finds the stages; the host turns one on. None is added by itself, because the three columns are the default and this repository alone would gain several.

A PR shows once, in the furthest column that it is known to have reached. One stage at most, so there is no order to get wrong. It costs one more comparison, checked as in §4. If it can't be read, its column says so and its PRs stay under Merged. The Merged column's second line says "Not on web-staging" only when that is known for every PR in it. The stage is removed from its own heading. Making its environment the one that counts as production removes the stage in the same change, and the same Undo brings both back. Adding and removing go in the same file and log as the host's choice, with Undo.

A project with no GitHub repository has no columns in this version, and its Board says so (§2). Its tasks have no pull request to follow, so any column would be a guess.

## 6. Reading GitHub

- One new command, `ship_board`, read through the `gh` sign-in and repository lookup that PR pills use (`repo_for`), which also finds the repository cloned inside a project folder: the folder's own, else the clone named like the folder, else the only one. The answer names the other GitHub repositories found there, and says so when none can be chosen. Deploy discovery reads only the folder's own origin, so it finds none for such a project.
- One GraphQL query a page, 50 PRs each, for number, title, description, state, draft, branch, base, times, merge commit and the id, author time and message of each of its first 100 commits. A PR with more has the rest read once per head; until then, or if that fails, it says "Not all of its commits were read", never "No task named". Measured here: 261 open PRs is 6 pages at 1 point each, from an allowance of 5,000 an hour.
- Merged PRs are read by last update, newest first. A PR's last update is never before its merge, so once a page is older than the oldest unshipped commit (undelivered ones, so an added stage is covered too), no unshipped PR is left to find; with nothing unshipped, that is so from the start. Reading stops there once 100 delivered PRs are found that merged no earlier than that page's last update, so no newer one is left out, and after 500 (10 pages) either way. One updated between two pages is in both; it counts twice toward that and shows once. When what shipped is unknown, only 100 merged PRs are read. Commits pushed without a PR don't affect this. A window in days wouldn't do: this repository merged 2,276 PRs in its last 30.
- Whenever a limit cuts the read off, the headings say so: "from the latest 500 merged PRs", or 100. A Delivered column that holds the most an answer brings says "The latest 100 delivered PRs" instead. Delivered can then be short or empty, which is honest: what was read is all still waiting to ship.
- Read when Ship's Board opens, then every 2 minutes while it is on screen, and on Refresh. Never while everything is stopped. The last answer stays up with its age; a failed read says so and keeps it.
- The Mac keeps the last answer in memory only.
- Apart from the board, once an hour while the host has Match commits to agent sessions on, the open pull requests and those merged in the last 30 days are read the same way for their commits ([commit sessions](2026-12-25-commit-sessions-design.md), sections 3 and 4).
- The host's window only, as Deploy is today. An invited person's Ship is a separate piece of work, because it decides what of the repository they see.
- The build updates "GitHub PR state" under What leaves the Mac in `AGENTS.md`: what goes with these reads is the repository's name, PR numbers, environment names, the default branch's name and newest commit, the shipped tag or commit, the added stage's deployed commit, deployment ids and, for the done-task line, merge commits.

The done-task line on the Board (`pull_request_stage`) uses the same shipment, including the host's choice. It still checks one PR at a time, so it can say In production where Ship, with a comparison cut short, says it can't tell.

## 7. Verification

- **Rust:** each rule in §4 with recorded GitHub answers, including staging-only deployments with releases (asks, and nothing is delivered until picked), a production environment under another name (asks), the recommendation with one marked environment (that one, ahead of Releases), with two (Releases), with none marked as in this repository (Releases), and with none marked and no releases (none), an empty `production` environment beside a release, nothing to pick from (says GitHub has no record, doesn't ask), only prereleases, Releases picked and then all deleted, a tag Yoke won't use, None picked, a `ship-target.json` that can't be read (and isn't written over), a failed deployment after a good one, production deployments that all failed beside a release, a production deployment behind 30 newer staging ones, a cut-short comparison, a PR merged into another branch (not shown), a PR merged between the two reads, or in the same second as the first (Merged, never Delivered), the newest PR with a merge time later than its commit's date (Delivered once shipped) and a rollback. An added stage: a PR in staging only, one in staging and production (Delivered), a stage that can't be read, and one whose environment becomes production. The stop rule in §6, with nothing unshipped, with nothing known shipped, and with commits that have no PR. A PR with more commits than one page.
- **TypeScript:** ids that aren't in the tracker are dropped; one task written both ways in a PR, or named in a commit and by its own close reason, shows once; a task in two PRs; a PR with none; one whose commits weren't all read; the heading's notice at the 100 and 500 limits, and none when everything was read; counts match the cards. Both sides test against the JSON in §8, kept as one fixture file.
- **Headless check in the mock:** the three columns, folding, the task panel, the question, Change and Add a stage with Undo, Change still there in `failed`, `unread` and `none`, Stop, a failed read, and 300 open PRs.
- **Column overflow:** The founder reported that some Board columns scroll sideways. `.lane-cards` sets only `overflow-y`, which lets the browser scroll the other way too. The check asserts that no column on Board or Ship is wider inside than out, with a long unbroken title, at 1280, 900 and 700 px, in Chromium and WebKit.
- **On this repository:** the numbers on the board against `gh` for the same minute.

## 8. Build order

1. The Board's sideways column scroll. Small, first.
2. What shipped: the repairs to rules 2 and 3 in §4, which the done-task line gets too.
3. `ship_board`: PRs, their tasks and their column. If it grows, open and merged PRs with their tasks go first and the Delivered check second.
4. The Board screen in Ship, with the switch.
5. The host's choice: the question, Change, its log and Undo.
6. The added stage.

**Order:** 1 needs nothing. 3 needs 2. 4 needs 3 and the header work that renames Deploy. 5 needs 3 and 4, since its question sits in 4's column. 6 needs 5.

**Between steps 4 and 5**, a project that needs the host's choice has no question to answer yet. Its Delivered column is empty and says "Can't tell what's in production".

### What `ship_board` answers

Made in step 3, read by 4, 5 and 6, and kept as `test-fixtures/ship-board.json`, which both sides test against. Every field is always there; one that doesn't apply is `null`, or `[]` for a list. Times are milliseconds since 1970. This is the second mockup's project, with one PR from each column:

```json
{
  "repo": "acme/notes",
  "other_repos": ["acme/notes-site"],
  "read_at": 1797984000000,
  "shipped": {
    "state": "known",
    "target": { "kind": "releases", "name": null },
    "chosen": true,
    "tag": "v1.8.0",
    "sha": "1f0c5b7e9a3d2c4b6e8f0a1b3c5d7e9f1a2b3c4d",
    "at": 1797974100000,
    "compared": "all"
  },
  "stage": {
    "state": "known",
    "name": "web-staging",
    "sha": "9b8a7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a0b",
    "at": 1797980000000,
    "compared": "all"
  },
  "choices": [
    { "kind": "releases", "name": null, "at": 1797974100000, "recommended": true },
    { "kind": "environment", "name": "web-staging", "at": 1797980000000, "recommended": false }
  ],
  "merged_limit": null,
  "prs": [
    {
      "number": 412,
      "title": "Settings remembers the last tab",
      "url": "https://github.com/acme/notes/pull/412",
      "draft": false,
      "changed_at": 1797983000000,
      "merged_at": null,
      "column": "open",
      "unknown": [],
      "tasks": [
        { "id": "task-a1b2", "from": "commit" },
        { "id": "notes-a1b2.3", "from": "branch" }
      ],
      "commits_all_read": true
    },
    {
      "number": 398,
      "title": "Fix a typo in the welcome screen",
      "url": "https://github.com/acme/notes/pull/398",
      "draft": false,
      "changed_at": 1797982000000,
      "merged_at": 1797982000000,
      "column": "merged",
      "unknown": [],
      "tasks": [],
      "commits_all_read": true
    },
    {
      "number": 395,
      "title": "Print a project",
      "url": "https://github.com/acme/notes/pull/395",
      "draft": false,
      "changed_at": 1797979000000,
      "merged_at": 1797979000000,
      "column": "stage",
      "unknown": [],
      "tasks": [{ "id": "task-p9rt", "from": "description" }],
      "commits_all_read": true
    },
    {
      "number": 390,
      "title": "Dark mode",
      "url": "https://github.com/acme/notes/pull/390",
      "draft": false,
      "changed_at": 1797970000000,
      "merged_at": 1797970000000,
      "column": "delivered",
      "unknown": [],
      "tasks": [{ "id": "task-d4rk", "from": "commit" }],
      "commits_all_read": true
    }
  ]
}
```

| Field | Values |
|---|---|
| `repo` | The repository the board follows, or `null` in `no_repo`. |
| `other_repos` | The other GitHub repositories in the project's folder, as `owner/name`, or `[]`. In `no_repo`, every one found. |
| `shipped.state` | `known`; `ask`: the host has to pick (rule 4); `nothing`: nothing to pick from (rule 5); `failed`: the target has nothing Yoke can use (no successful deployment among its latest 30, no published release that isn't a prerelease, or a tag Yoke won't put in a request); `unread`: GitHub couldn't be read; `no_repo`: no repository could be chosen in the project's folder, so `prs` and `choices` are `[]` (an answer, not an error, since an error keeps the last one up); `choice_unread`: `ship-target.json` couldn't be read; `none`: the host picked None. Except in `known`, `tag`, `sha`, `at` and `compared` are `null`. |
| `shipped.target` | What the column follows: `kind` is `releases` or `environment`, and only an environment has a `name`. `null` in `ask`, `nothing`, `no_repo`, `none`, `choice_unread`, and in `unread` when the failed read left it undecided. |
| `shipped.chosen` | Whether the host picked it. `true` for `none`, `null` for `choice_unread`. |
| `shipped.tag` | The release's tag; `null` for an environment. |
| `compared` | `all`; `cut`: the comparison was cut short; `unread`: it couldn't be read. |
| `stage` | `null` with no added stage, so always `null` before step 6, and in `choice_unread`. Its `state` is `known`, `failed` (none of its latest 30 deployments succeeded) or `unread`; in the last two, `sha`, `at` and `compared` are `null`. |
| `choices` | What Change and the question list, recommended first. `at` is the newest successful deployment or release, `null` when there is none. Add a stage lists the environments that have an `at`, less the one followed. |
| `merged_limit` | `500` or `100` when that limit cut the read off. |
| `changed_at` | When the PR last changed column on GitHub: opened, or merged. Columns sort by it. |
| `column` | `open`, `merged`, `stage` or `delivered`. |
| `unknown` | Which checks couldn't be made for a merged PR: `delivered`, `stage`, both or neither. It has `delivered` whenever `shipped.state` isn't `known`. |
| `tasks` | Every word shaped like a task id, as written, with the first place it was found: `commit`, `branch` or `description`. Both forms count: the tracker's own (`notes-a1b2.3`) and the one Yoke shows (`task-a1b2`). The window turns them into tracker ids with `beadNamed` (`src/beadReferenceLogic.ts`), which drops any the tracker doesn't have. It adds those whose close reason names the PR (`shippedIn`), then keeps each task once. |
| `commits_all_read` | `false` shows "Not all of its commits were read". |

When the PRs themselves can't be read, the command fails with a message for the window, which keeps its last answer.

### What `ship-target.json` holds

Made in step 5, with `stage` always `null` until step 6. One entry for each project whose host has chosen something, by Yoke's project id:

```json
{
  "notes-4f2a": {
    "target": { "kind": "releases", "name": null },
    "stage": { "name": "web-staging" }
  }
}
```

`target.kind` is `releases`, `environment` or `none`. `target` is `null` when the host has added a stage and left the target to Yoke. A file that can't be read is never taken as no choice. `shipped.state` is `choice_unread`, Delivered says "Couldn't read this project's saved choice on this Mac", with no Change or Add a stage, and nothing is written over the file.

Each change is one line in `ship-target.jsonl`. `before` and `after` are whole entries, `null` for none, and Undo writes `before` back as a change of its own:

```json
{ "at": 1797984000000, "by": "Sam Lee", "project": "notes-4f2a", "before": null, "after": { "target": { "kind": "releases", "name": null }, "stage": null } }
```

Left out: invited people's Ship board, several shipments or more than one added stage in one project, projects without a GitHub repository, and starting a merge or release from the board.

## 9. Choices for review

- **PRs open by default.** The founder showed them open and said they expand. Open shows tasks moving, which is the larger goal.
- **One question instead of a guess** when a repository has deployments but none to `production`. The other way, using the release anyway, would call a site delivered when only its release was cut.
- **Stages are offered, not added.** The other way, a column for every environment found, would crowd out the three that the founder named.
- **Any mention in a commit links a task.** Stricter rules would drop real links for projects that write ids differently.
