# Project menu, Project settings and Settings

Status: proposed. Nothing here is built yet. Pictures of each surface are in the pull request that adds this file.

## 1. Goal

The project menu stays short however many projects there are, and every setting has one home that says what it affects: one project, you, or this Mac. "You" covers your accounts, your preferences and what you share. No setting changes value because of the move.

## 2. Project menu

Rows, top to bottom:

1. The current project, with a check mark.
2. The two other projects this person opened last.
3. Every other project that needs the person (its light is red), however long ago it was opened. Nothing a person must act on is hidden behind Browse all.
4. **Browse all**, with the combined unread and mention counts of the projects not listed above it.
5. **New project**.
6. A line, then **Project settings** with a gear, for the current project. It is absent when no project is open.

A project row is its icon, name, counts and subtitle. Name and subtitle take one line each and end in "…". Without a subtitle the row is one line. Where the project is hosted is no longer in the menu; it is in Project settings.

- **Recent** means last opened by this person in this app. Opening a project puts its id first in `yoke.recentProjects` (local storage, like `yoke.view`). Projects never opened here follow in list order. Ids of removed projects are skipped.
- **The order holds while the menu is open.** The list is taken when the menu opens. Counts and lights still update in place. A project that starts to need the person meanwhile turns the Browse all icon red, with a tooltip naming it (`hiddenText`), and gets its row the next time the menu opens.
- **⌘1–⌘9 keep today's meaning**: the project's place in the full list, not in the menu, so a number never changes because of what was opened last.
- **Keyboard:** ↑ and ↓ move through all rows, Home and End jump, Return opens, Escape closes and returns focus to the trigger.
- **Collapsed sidebar:** the same projects as icons, including those that need the person, then a Browse all icon. Its dot is black for unread and blue for a mention, as on a project; red is kept for needing the person, and its label says so. The sidebar is always on screen, so here a project that starts to need the person gets its icon at once, after the others. Project settings is reached from ⌘K or by expanding the sidebar.
- People, Library and Memory stay under the project.

The label is "Browse all" because "Browse all projects" and two counts don't fit the 211 px menu on one line. Its accessible name is "Browse all projects".

### Browse window

A search box, focused on opening, over every project in the full list's order. Search matches name and subtitle, ignoring case and accents. ↑ and ↓ move the highlight while typing continues, Return opens it, Escape closes. Each row has the same counts, and on hover or focus the actions the menu has today: rename and remove, or leave for a guest. F2 also renames. Rename is today's form: name, subtitle, and Project folder when the folder is missing or the swarm couldn't be checked, because saving that form is how a person retries. When nothing matches, the window says so and offers New project.

## 3. Where each setting goes

Two pages. **Project settings** opens from the gear and is about the current project. **Settings** opens from the avatar menu and ⌘, and has two groups, **You** and **This Mac**.

| Today's section | New place |
|---|---|
| (new) name, subtitle, where it is hosted | Project, page header |
| Autonomy | Project |
| Risk levels | Project, inside Autonomy |
| Keep improving | Project |
| Automatic staffing | Project |
| Agents | Project |
| Idle agents (with "Review blocked tasks and assign ready work") | Project |
| Memory: whether this project is sent | Project |
| Knightwatch reviews | Project, one choice |
| (new) Profile, today's Edit profile window | You |
| Accounts | You |
| Usage limits | You |
| Credits | You; AI Enabled inside it is labelled "On this Mac" |
| Guidelines | You |
| (new) New projects: the staffing, instructions, idle agents and backlog review a new project starts with | You |
| Your phone | You |
| Read aloud | You |
| Your voice | You |
| Push to talk | You |
| Text replacements | You |
| Blogs | You |
| 1Password | You |
| Integrations | You; its switch already says "this Mac's token use" |
| Memory: Sparkle key, noise and other memory tools, titled "Memory tools" | You |
| Shared projects | You |
| Your Macs, and Macs | This Mac, one section titled "Macs" |
| Tool paths on this Mac | This Mac |
| Stop everything | This Mac |
| Updates | This Mac |
| Plow | This Mac |
| Try a bot | This Mac, inside Plow |
| What leaves the Mac | This Mac |
| Previews from removed projects | This Mac |
| Shipped chart | This Mac |
| Help | Avatar menu, "Report a problem" |

Memory is the only section that splits, so the two halves have different titles.

A guest in someone else's project sees the Project settings header, read-only, and Leave project. They see no section they can't change. The server-side checks on who may change a setting stay as they are; hiding a control is not the check.

## 4. Links and search

One table in `settingsLink.ts` maps every section title to `project`, `you` or `mac`. Navigation, links, ⌘K and the inventory test all read it.

- "Settings → Autonomy" in a message still becomes a link, and opens the page that holds the section. Old names keep working through aliases: "Your Macs" opens Macs, "Risk levels" opens Autonomy at that heading, "Try a bot" opens Plow, "Help" opens the report window. "Keyboard shortcuts" has no section on either page; it opens the shortcut sheet.
- A link to a project section opens the current project's page. With no project open it opens Browse all, and the page opens at that section once a project is chosen.
- Searching on one page lists its own matches first, then matches from the other page under that page's name. Choosing one goes there.

## 5. Values that become per project

Keep improving, Memory sending and Knightwatch are already stored per project; only their controls move. These are stored once today:

| Setting | Today | Per project |
|---|---|---|
| Autonomy, Risk levels | `autonomy-instructions.json`, `risk-levels.json` | The per-project policy being built separately. This work only calls it. |
| Automatic staffing | `enabled` in `autoscaler.json` | On or off for each project |
| Instructions for new agents | The one default text | Text for each project |
| Idle agents | `yoke.autoRetire` in local storage | On and delay for each project |
| Review blocked tasks | `backlog_sweep` in the config | On or off for each project |

The new values go in places no older version writes: `project-settings.json` in Yoke's data folder, and `yoke.autoRetire.projects` in local storage. An older version rewrites `autoscaler.json`, the config and `yoke.autoRetire` without fields it doesn't know, so a map kept inside them would be lost by a downgrade, and a project turned off could turn back on. While an older version runs it knows only the old values, so a project turned off after the update follows the old value again until Yoke is updated.

One rule for all of them: **a project that existed at the update and has no value of its own uses the old value.** The first start after the update saves the ids of those projects. If that save fails, every project counts as existing, and Yoke tries again before it adds or joins a project; the project is not added until the ids are saved, so a newer one can't be mistaken for an old one. Their values are not copied or deleted, so every project behaves the day after the update as it did the day before, and an older version still finds its value. Saving on a project's page writes that project only. No screen writes the old values any more, so they cannot shift under a project later.

- **New projects start from the New projects section.** It shows the old values until the person changes them, so a choice made before the update stays picked. Creating or joining a project copies the section's values to that project, with the decisions on its instructions. Changing the section never changes a project that has its values.
- A project with no value that isn't among the saved ids, such as a new one whose values could not be saved or one added by an older version, has staffing, retiring and backlog review off, and its page says they aren't set yet. Its new agents start with the New projects instructions, and follow changes to them, until it has its own.
- **Suggested instruction updates** for the instructions of new agents (`target: "default"`; updates to a file such as AGENTS.md work as they do today): a decision belongs to a text and goes wherever the text goes. There are three kinds of text: the old shared one, the New projects one, and a project's own. The old shared text's decisions stay in `instruction-updates.json`, where older versions read and write them; the other two kinds keep theirs in `project-settings.json`. Each decision keeps the full text from before and after it.
  - A project shows the decisions of the text it uses, its own or the one it falls back to. When a text is copied, its decisions are copied with it. So a suggestion already in a text never shows as open for it. Until New projects has a text of its own it is the old shared text, read with that text's decisions from `instruction-updates.json`; both are copied only when it gets its own.
  - Accept, Skip and Undo, on a project's page or in New projects, first give that place its own copy of the text it uses, then change that copy only. The old text and `instruction-updates.json` stay as they were.
  - Undoing an accepted suggestion writes the full earlier text as the project's own. It is offered only while the current text is still the one the suggestion produced. Undoing a skip only reopens the suggestion, whatever the text is now.
- An unreadable file, or an unreadable `yoke.autoRetire.projects`, is an error the page shows. It never falls back to a value that acts more: staffing, retiring and the backlog review stay off until it reads. Adding an agent reports the error and adds nothing, rather than starting it with the shared text, which could lack a limit the project's own text sets.
- Removing a project removes its entries from the new places.
- **Undo last staffing change** shows only on the page of the project the change was made in. It turns staffing off for that project by saving its own value, and never touches the old value or another project, so Yoke doesn't add that builder or reviewer again and nobody else's staffing stops. An undone researcher can come back when the others are busy, as today, because researchers don't depend on the switch.
- **A change with an unknown outcome** is cleared only in the project it was made in: by turning staffing off there, as today, or with a **Mark as checked** button beside the note, which clears it and changes no switch. The button is needed because researchers come and go with staffing off, when there is nothing left to turn off. It is recorded in the staffing log with who pressed it and when. It has no undo: it says only that a person looked, and starts or stops no agent. Neither works while the change is still running. Until it is cleared staffing waits in every project, as today; the other projects' pages say which project to open. Removing that project also clears it.
- **Who retires an agent** is decided by its own project: staffing keeps the clock of an agent it added while staffing is on in that project, and idle retiring does otherwise. Researchers stay with staffing either way, as today.
- Turning staffing off in one project leaves the others staffed. The number of agents a Mac can run stays one limit for the Mac.
- Until the per-project policy ships, Autonomy on this page says "Applies to all your projects", because it does.

## 6. Order of work

Each step ships alone and leaves nothing half moved.

1. **Menu and Browse window.** Project settings is not in the menu yet. Hosting stays in the row's tooltip until step 2.
2. **Two pages**, with the table, links, search, header, profile and Help move. The Moment noise warning, which today says to turn Memory off and on "for that project above", says to do it in that project's settings. A section whose value is still shared says "Applies to all your projects".
3. **Per-project values** for staffing, instructions, idle agents and backlog review, removing that line from each.

The host and owner rename changes words in these same sections, so step 2 starts after it merges. Moving Project details and the audit log into Project settings follows step 2.

## 7. Tests

- Six projects: the open menu shows three when none needs the person, and also each one that does; at those sizes it doesn't scroll, and no row is taller than two lines. Long names, no subtitle, two-digit counts. With twenty projects that all need the person, the menu keeps today's height limit and scrolls, and Browse all, New project and Project settings stay in view below the list.
- A project becoming more recent, or getting a message, while the menu is open doesn't move a row.
- Rename in the Browse window offers Project folder when the folder is missing.
- Counts on Browse all are exactly those of the unlisted projects.
- Arrows, Return and Escape in the menu, the window and the collapsed sidebar.
- Inventory: every title rendered on either page is in the table once, every title in the table is rendered on its page once, and every section title that exists before the change is in the table or its aliases.
- Every existing "Settings → X" link lands on its section; search on each page finds a section on the other.
- For each value in section 5: with only the old value saved, two projects both read it; saving in one leaves the other and the old value unchanged; an unreadable file turns nothing on; a project added after the update starts with the New projects values, including idle retiring turned off before the update; a project with no value and no saved id has all three off; an older version saving its own files leaves the new values as they were.
- The same suggested instruction update can be accepted in one project, skipped in a second and undone in the first, each without touching the other. One accepted before the update stays accepted in a project added later, and undoing it in one project changes that project's text and no other's. The same holds for one accepted on the New projects text, in a project created from it and in one that falls back to it. Accepting or undoing a suggestion in an older version, then updating again, shows the right decision in a project, in New projects and in a project that falls back to it. A skip can be undone after the text has changed.
- Projects A and B existed at the update, A with its own staffing value and B on the old one, both on. Undo after a change in A turns A off; B stays on and the old value doesn't change. B's page offers no Undo.
- A change in A with an unknown outcome: turning staffing off in B leaves it waiting, turning it off in A clears it, and so does removing A. A researcher change with an unknown outcome in a project whose staffing is already off is cleared by Mark as checked, the switch stays off, and the log says who cleared it. While a change is still running, Mark as checked leaves it pending and no other change starts.
- With staffing on in A and off in B, an idle agent staffing added is on staffing's clock in A and on idle retiring's in B.
- With `project-settings.json` unreadable, adding an agent fails with the error.
- With the first save of existing ids failing, projects behave as before the update, and adding a project saves the ids first or fails.
- Both pages at 760 px wide have no sideways scroll.

The app has one light appearance, so there are no dark pictures to compare.
