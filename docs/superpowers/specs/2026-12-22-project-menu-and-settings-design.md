# Project menu, Project settings and Settings

Status: proposed. Nothing here is built yet. Pictures of each surface are in the pull request that adds this file.

## 1. Goal

The project menu stays short however many projects there are, and every setting has one home that says what it affects: one project, you, or this Mac. No setting changes value because of the move.

## 2. Project menu

Rows, top to bottom:

1. The current project, with a check mark.
2. The two other projects this person opened last.
3. **Browse all**, with the combined unread and mention counts of the projects not listed above it. It carries the red light when one of those projects needs the person, and its tooltip names them (`hiddenText`).
4. **New project**.
5. A line, then **Project settings** with a gear, for the current project. It is absent when no project is open.

A project row is its icon, name, counts and subtitle. Name and subtitle take one line each and end in "…". Without a subtitle the row is one line. Where the project is hosted is no longer in the menu; it is in Project settings.

- **Recent** means last opened by this person in this app. Opening a project puts its id first in `yoke.recentProjects` (local storage, like `yoke.view`). Projects never opened here follow in list order. Ids of removed projects are skipped.
- **The order holds while the menu is open.** The list is taken when the menu opens. Counts and lights still update in place.
- **⌘1–⌘9 keep today's meaning**: the project's place in the full list, not in the menu, so a number never changes because of what was opened last.
- **Keyboard:** ↑ and ↓ move through all rows, Home and End jump, Return opens, Escape closes and returns focus to the trigger.
- **Collapsed sidebar:** the same three projects as icons, then a Browse all icon with a dot for the rest. Project settings is reached from ⌘K or by expanding the sidebar.
- People, Library and Memory stay under the project.

The label is "Browse all" because "Browse all projects" and two counts don't fit the 211 px menu on one line. Its accessible name is "Browse all projects".

### Browse window

A search box, focused on opening, over every project in the full list's order. Search matches name and subtitle, ignoring case and accents. ↑ and ↓ move the highlight while typing continues, Return opens it, Escape closes. Each row has the same counts, and on hover or focus the actions the menu has today: rename (name and subtitle) and remove, or leave for a guest. F2 also renames. When nothing matches, the window says so and offers New project.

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
| Credits | You |
| Guidelines | You |
| Your phone | You |
| Read aloud | You |
| Your voice | You |
| Push to talk | You |
| Text replacements | You |
| Blogs | You |
| 1Password | You |
| Integrations | You |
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

- "Settings → Autonomy" in a message still becomes a link, and opens the page that holds the section. Old names keep working through aliases: "Your Macs" opens Macs, "Risk levels" opens Autonomy at that heading, "Try a bot" opens Plow, "Help" opens the report window.
- A link to a project section opens the current project's page. With no project open it opens Browse all, and the page opens at that section once a project is chosen.
- Searching on one page lists its own matches first, then matches from the other page under that page's name. Choosing one goes there.

## 5. Values that become per project

Keep improving, Memory sending and Knightwatch are already stored per project; only their controls move. These are stored once today:

| Setting | Today | Per project |
|---|---|---|
| Autonomy, Risk levels | `autonomy-instructions.json`, `risk-levels.json` | The per-project policy being built separately. This work only calls it. |
| Automatic staffing | `enabled` in `autoscaler.json` | A map of project id to on or off beside it |
| Instructions for new agents | The one default text | A map of project id to text |
| Idle agents | `yoke.autoRetire` in local storage | A map of project id to on and delay inside it |
| Review blocked tasks | `backlog_sweep` in the config | A map of project id to on or off beside it |

One rule for all of them: **a project with no saved value of its own uses the old value.** Nothing is copied or deleted at update time, so every project behaves the day after the update as it did the day before, an older version still finds its value, and there is no migration to fail halfway. Saving on a project's page writes that project only. No screen writes the old value any more, so it cannot shift under a project later.

- An unreadable map is an error the page shows. It never falls back to a value that acts more: staffing, retiring and the backlog review stay off until it reads.
- Removing a project removes its entries.
- Turning staffing off in one project leaves the others staffed. The number of agents a Mac can run stays one limit for the Mac.
- Until the per-project policy ships, Autonomy on this page says "Applies to all your projects", because it does.

## 6. Order of work

Each step ships alone and leaves nothing half moved.

1. **Menu and Browse window.** Project settings is not in the menu yet. Hosting stays in the row's tooltip until step 2.
2. **Two pages**, with the table, links, search, header, profile and Help move. A section whose value is still shared says "Applies to all your projects".
3. **Per-project values** for staffing, instructions, idle agents and backlog review, removing that line from each.

The host and owner rename changes words in these same sections, so step 2 starts after it merges. Moving Project details and the audit log into Project settings follows step 2.

## 7. Tests

- Six projects: the open menu shows three, doesn't scroll, and no row is taller than two lines. Long names, no subtitle, two-digit counts.
- A project becoming more recent, or getting a message, while the menu is open doesn't move a row.
- Counts on Browse all are exactly those of the unlisted projects.
- Arrows, Return and Escape in the menu, the window and the collapsed sidebar.
- Inventory: every title rendered on either page is in the table once, every title in the table is rendered on its page once, and every section title that exists before the change is in the table or its aliases.
- Every existing "Settings → X" link lands on its section; search on each page finds a section on the other.
- For each value in section 5: with only the old value saved, two projects both read it; saving in one leaves the other and the old value unchanged; an unreadable map turns nothing on.
- Both pages at 760 px wide have no sideways scroll.

The app has one light appearance, so there are no dark pictures to compare.
