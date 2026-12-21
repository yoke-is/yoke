import { commandPaletteButton } from "../commandPalette";
// The symbol with the word to its right, one line, so the header stays short.
import logoUrl from "../assets/yoke-lockup-line.svg";
import { loadProjects, removeProject, render, renameProject, select, selectedProject, setMode, setView, state } from "../app";
import { controlContext, projectContext, withContext } from "../context";
import { button, focusKeyed, h, img } from "../dom";
import { isRemoteAgent, kitchenLabel, type Project } from "../logic";
import { ensureLights, lightOf } from "../statusLights";
import { environments } from "../registryLogic";
import { openRegistry } from "./projectRegistry";
import { Bell, ChevronDown, FolderGit2, Inbox, Library, MessageCircle, PanelLeftClose, PanelLeftOpen, Plus, UserPlus, Users } from "lucide";
import { hiddenAttention, hiddenText, type MenuProject } from "../projectMenuLogic";
import { inboxBadge, inboxUnreadCount, mentionCounts, unreadCount } from "./inboxView";
import { dmLists, openDm } from "../dm";
import { guestDmPick } from "../dmLogic";
import { allocationBadge, shareLabel, syncAllocation } from "./allocation";
import { cachedForm } from "./forms";
import { icon, iconButton, MemoryIcon } from "./icons";
import { trashDialogButton } from "./trash";
import { accountMenu } from "./accountMenu";
import { withShortcut } from "../shortcuts";
import { featuresIn, isGuestIn, onServer } from "../role";
import { guestLeaveButton, openBrowserRoom } from "../guest";
import { browserGuest } from "../platform";
import { setSideCollapsed, sideCollapsed } from "./panes";
import { openDialog } from "./dialogs";
import { inviteOffer } from "./inviteOffer";
import { CLOSED_TITLE, closedUnsent, closedWhy } from "../closedProjectLogic";

type Navigate = (go: () => void) => void;

/** Whether the project dropdown is open; it closes on a pick, a click elsewhere or Escape. */
let menuOpen = false;
let menuListening = false;
/** The project and page the menu opened on: moving to another (a pick, a shortcut) closes it. */
let openedOn = "";
const where = () => `${state.selected}|${state.mode.kind}`;

export function setProjectMenu(open: boolean): void {
  if (menuOpen === open) return;
  menuOpen = open;
  openedOn = where();
  render();
}

function listenForMenuClose(): void {
  if (menuListening) return;
  menuListening = true;
  const inMenu = (t: EventTarget | null) => t instanceof Node && !!document.querySelector(".project-switcher")?.contains(t);
  // A dialog the menu opened (Forget) answers over it and gives focus back to its row.
  const kept = (t: EventTarget | null) => inMenu(t) || (t instanceof Element && !!t.closest("dialog"));
  // A press elsewhere closes the menu once its click is done, and what the click does by default
  // (a submit button sends its form): closing sooner draws the page again and loses that click.
  const close = () => setTimeout(() => {
    if (state.mode.kind !== "rename") setProjectMenu(false);
  });
  let pressedOutside = false;
  let pressing = false;
  document.addEventListener("pointerdown", (ev) => {
    pressing = true;
    pressedOutside = menuOpen && !kept(ev.target);
  }, true);
  const released = () => (pressing = false);
  document.addEventListener("pointerup", released, true);
  document.addEventListener("pointercancel", () => (pressing = pressedOutside = false), true);
  // A press that ended without a click (a drag) doesn't close the menu on a later key's click;
  // a key held during a press (Shift-click) leaves it be.
  document.addEventListener("keydown", () => {
    if (!pressing) pressedOutside = false;
  }, true);
  // A press ends in a click (the main button), an auxclick (another) or a context menu (a
  // right-click, or Ctrl-click on the Mac); whichever it is closes the menu.
  const ended = () => {
    if (!pressedOutside) return;
    pressedOutside = false;
    close();
  };
  for (const type of ["click", "auxclick", "contextmenu"] as const) document.addEventListener(type, ended, true);
  // Tabbing out of the menu closes it too; a press is left to the click above.
  document.addEventListener("focusout", (ev) => {
    if (menuOpen && !pressing && inMenu(ev.target) && ev.relatedTarget instanceof Element && !kept(ev.relatedTarget)) close();
  });
  // Escape closes it from inside the menu, not when it answers a dialog or a field elsewhere.
  document.addEventListener("keydown", (ev) => {
    if (!menuOpen || ev.defaultPrevented || ev.key !== "Escape" || state.mode.kind === "rename") return;
    if (!inMenu(ev.target) && ev.target !== document.body) return;
    setProjectMenu(false);
    document.querySelector<HTMLElement>("nav.side .project-switch")?.focus();
  });
}

/** The sidebar, or folded to only its icons, each with its count; the labels stay for screen readers.
 *  A `drawer` (a narrow guest window's) never folds. */
export function sidebar(navigate: Navigate = (go) => go(), beforeCommand?: () => void, drawer = false): HTMLElement {
  const rail = !drawer && sideCollapsed();
  if (rail || (menuOpen && state.mode.kind !== "rename" && where() !== openedOn)) menuOpen = false;
  ensureLights();
  syncAllocation();
  const list = h("ul", { class: "projects" });
  const mentions = mentionCounts();
  const rows: MenuProject[] = [];
  // Other Macs' agents are listed under each of the person's Macs in the agents panel instead.
  for (const [i, p] of state.projects.filter((x) => !isRemoteAgent(x)).entries()) {
    rows.push({ id: p.id, name: p.name, light: lightOf(p), unread: unreadCount(p.id, "chat"), mentions: mentions.get(p.id) ?? 0 });
    const current = p.id === state.selected;
    const li = withContext(h("li", {}), projectContext(p, current));
    if (!rail && state.mode.kind === "rename" && state.mode.id === p.id) {
      li.append(cachedForm(`rename:${p.id}`, () => renameForm(p)));
    } else {
      const light = lightOf(p);
      // The initial's square carries the status colour.
      const mono = h("span", { class: `mono ${light?.color ?? ""}` }, initial(p.name));
      if (light) {
        mono.setAttribute("title", light.why);
        mono.setAttribute("aria-label", `Status ${light.color}: ${light.why}`);
      }
      const unread = unreadCount(p.id, "chat");
      const mentioned = mentions.get(p.id) ?? 0;
      // Folded to icons, the initial carries a dot for what's new or mentions you; the counts are in its tooltip.
      const dot = unread || mentioned ? h("span", { class: mentioned ? "rail-dot mentioned" : "rail-dot", "aria-hidden": "true" }) : null;
      const row = button([mono, dot, h("span", { class: "name" }, h("span", { class: "name-text" }, p.name), unreadBadge(unread, "new in its chat"), mentionBadge(mentioned)), h("span", { class: "sub" }, subtitle(p))], () => navigate(() => openProject(p.id)), mentioned ? "proj mentioned" : "proj");
      if (i < 9) withShortcut(row, `project-${i + 1}`);
      if (current) row.setAttribute("aria-current", "true");
      li.append(row);
      const badge = allocationBadge(p.id);
      if (badge) li.append(badge);
      // A guest's project is the host's: renaming and forgetting it are the host's (D9).
      // A name cut short, and the share a narrow sidebar hides, are in the row's tooltip.
      const counts = rail ? [unread ? `${unread} new` : "", mentioned ? `${mentioned} mentioning you` : ""].filter(Boolean).join(", ") : "";
      row.setAttribute("title", [p.name, counts, shareLabel(p.id)].filter(Boolean).join(". "));
      if (!rail && !isGuestIn(p.id)) {
        row.setAttribute("title", [p.name, shareLabel(p.id), "Double-click (or F2) to rename"].filter(Boolean).join(". "));
        row.addEventListener("dblclick", () => setMode({ kind: "rename", id: p.id }));
        row.addEventListener("keydown", (ev) => {
          if (ev.key === "F2") setMode({ kind: "rename", id: p.id });
        });
        const preview = p.kitchen.host === "local" ? " Yoke takes down any previews with the account that deployed them. It retries on launch or sign-in." : "";
        li.append(trashDialogButton(`remove:${p.id}`, `Remove ${p.name}`, `Forget ${p.name}?`, `Its folder stays and its Library is deleted. Links you shared from it stop working.${preview}`, "Forget", () => removeProject(p)));
      } else if (!rail) {
        // Leaving is the guest's own, from any of the project's views.
        const leave = guestLeaveButton(p);
        if (leave) li.append(leave);
      }
    }
    list.append(li);
  }
  const sections = [peopleRow(navigate, rail), libraryRow(navigate), memoryRow()].filter((x): x is HTMLElement => !!x);
  const switcher = rail ? null : projectSwitcher(navigate, list, rows);
  const nav = h(
    "nav",
    { class: rail ? "side collapsed" : "side", "aria-label": "Projects" },
    h("div", { class: "side-top" }, rail ? null : img(logoUrl, "lockup lockup-line", "Yoke"), h("div", { class: "side-tools" }, browserGuest ? null : commandPaletteButton(beforeCommand), drawer ? null : sideToggle(rail))),
    // What waits on you comes first, above the projects.
    inboxRow(navigate, rail),
    guestDmRow(navigate),
    // Folded to icons, every project stays listed by its initial; open, they sit in a dropdown.
    rail
      ? h(
          "div",
          { class: "side-head" },
          h("h2", {}, "Projects"),
          // A guest's goes to setting up this Mac to host, which leaves the joined project as it is.
          withContext(withShortcut(iconButton(Plus, "Add project", () => navigate(() => setMode({ kind: "add" })), "add-proj"), "new-project"), controlContext("Add a project to Yoke")),
        )
      : null,
    state.loadError ? h("p", { class: "error" }, state.loadError.message) : null,
    switcher?.el ?? h("div", { class: "side-lists" }, list),
    // Open, the current project's own pages sit indented under its name, and follow it when it changes;
    // other projects that need the person come after them.
    rail ? null : projectSections(sections),
    switcher?.needs ?? null,
    h("div", { class: "grow" }),
    selectedProject() && !onServer(state.selected) ? button([icon(FolderGit2), label("Project registry")], () => {
      const project = selectedProject();
      if (project) navigate(() => openRegistry(project));
    }, "add") : null,
    ...(rail ? sections : []),
    accountMenu(),
  );
  // Folded, each row's hidden label is its tooltip.
  if (rail) for (const b of nav.querySelectorAll<HTMLElement>("button")) {
    const label = b.querySelector(".label")?.textContent;
    if (label && !b.title) b.title = label;
  }
  return nav;
}

/** Opens a project picked in the sidebar, from its row or its needs-you line, and closes the menu. */
function openProject(id: string): void {
  setProjectMenu(false);
  if (browserGuest) void openBrowserRoom(id);
  else {
    // People follows the picked project, as Library and Memory do.
    const people = state.mode.kind === "people";
    select(id);
    if (people) setMode({ kind: "people" });
  }
}

/** The current project as a button that opens every project in a menu, with New project under them;
 *  and, while it is closed, what the other projects hold that needs the person (`needs`). */
function projectSwitcher(navigate: Navigate, list: HTMLElement, rows: MenuProject[]): { el: HTMLElement; needs: HTMLElement | null } {
  listenForMenuClose();
  // A rename happens in its row, so the menu stays open through it.
  const open = menuOpen || state.mode.kind === "rename";
  const p = state.projects.find((x) => x.id === state.selected && !isRemoteAgent(x));
  const light = p ? lightOf(p) : null;
  const hidden = hiddenAttention(rows, p?.id ?? null);
  // Which projects need you is listed under the button; its tooltip adds only the counts.
  const hiddenWhy = hiddenText({ ...hidden, needYou: [] });
  const marks = h(
    "span",
    { class: "switch-marks" },
    mentionBadge(hidden.mentions),
    unreadBadge(hidden.unread, "new in other projects' chats"),
  );
  const trigger = button(
    [
      h("span", { class: `mono ${light?.color ?? ""}` }, p ? initial(p.name) : "?"),
      h("span", { class: "name" }, h("span", { class: "name-text" }, p?.name ?? (rows.length ? "Choose a project" : "No projects yet"))),
      p ? h("span", { class: "sub" }, subtitle(p)) : null,
      marks,
      icon(ChevronDown),
    ],
    () => {
      setProjectMenu(!open);
      const menu = document.querySelector("nav.side .project-menu");
      const to = menu ? (menu.querySelector('.proj[aria-current="true"]') ?? menu.querySelector(".proj, .new-project")) : document.querySelector("nav.side .project-switch");
      (to as HTMLElement | null)?.focus();
    },
    "project-switch",
  );
  trigger.setAttribute("aria-haspopup", "true");
  trigger.setAttribute("aria-expanded", String(open));
  trigger.setAttribute("title", [p ? `${p.name}: switch project or make a new one` : "Switch project or make a new one", hiddenWhy].filter(Boolean).join(". "));
  if (light) trigger.querySelector(".mono")!.setAttribute("aria-label", `Status ${light.color}: ${light.why}`);
  // A project closed to whoever is signed in: listed so it doesn't seem lost, never by name.
  for (const c of state.closedProjects ?? []) {
    const unsent = closedUnsent(c);
    list.append(h("li", { class: "closed-project" }, h("div", { class: "proj closed", role: "note", "aria-label": [CLOSED_TITLE, closedWhy(c), unsent].filter(Boolean).join(". ") },
      h("span", { class: "mono", "aria-hidden": "true" }, "?"),
      h("span", { class: "name" }, h("span", { class: "name-text" }, CLOSED_TITLE)),
      h("span", { class: "sub" }, closedWhy(c)),
      unsent ? h("span", { class: "sub" }, unsent) : null)));
  }
  const make = withContext(
    withShortcut(button([icon(Plus), h("span", {}, "New project")], () => navigate(() => {
      setProjectMenu(false);
      // A guest's goes to setting up this Mac to host, which leaves the joined project as it is.
      setMode({ kind: "add" });
    }), "new-project"), "new-project"),
    controlContext("Add a project to Yoke"),
  );
  const menu = open
    ? h("div", { class: "project-menu", role: "group", "aria-label": "Projects" }, h("span", { class: "menu-label" }, "Projects"), list, h("hr", {}), make)
    : null;
  // Another project that needs the person stays in sight, with why, while the menu is closed.
  const needYou = open || !hidden.needYou.length
    ? null
    : h("ul", { class: "switch-needs" }, ...hidden.needYou.map((x) => h("li", {}, button([h("span", { class: "mono red", "aria-hidden": "true" }, initial(x.name)), h("span", {}, `${x.name} needs you: ${x.why}`)], () => navigate(() => openProject(x.id)), "switch-need"))));
  return { el: h("div", { class: "project-switcher" }, trigger, menu), needs: needYou };
}

/** People, Library and Memory as the selected project's own pages, grouped under its name. */
function projectSections(rows: HTMLElement[]): HTMLElement | null {
  if (!rows.length) return null;
  const p = selectedProject();
  const names = rows.map((r) => r.querySelector(".label")?.textContent ?? "").filter(Boolean).join(", ");
  return h("div", { class: "project-sections", role: "group", "aria-label": `${p?.name ?? "This project"}: ${names}` }, ...rows);
}

/** Folds the sidebar to its icons, or opens it again; the choice is kept for this window. */
function sideToggle(rail: boolean): HTMLElement {
  return iconButton(rail ? PanelLeftOpen : PanelLeftClose, rail ? "Open the sidebar" : "Collapse the sidebar", () => {
    // A rename in progress has no room in the rail: it ends unsaved, as Escape would.
    if (state.mode.kind === "rename") state.mode = { kind: "view" };
    setSideCollapsed(!rail);
    render();
    document.querySelector<HTMLElement>("nav.side .side-toggle")?.focus();
  }, "side-toggle");
}

/** A row's words, which a sidebar folded to icons keeps only for screen readers and tooltips. */
function label(text: string): HTMLElement {
  return h("span", { class: "label" }, text);
}

/** Opens the selected project's Library. It is kept on the host's Mac; a guest's app asks it over the room. */
function libraryRow(navigate: Navigate): HTMLElement | null {
  const p = selectedProject();
  if (!p || !featuresIn(p.id).library) return null;
  const row = button([icon(Library), label("Library")], () => navigate(() => {
    if (state.mode.kind !== "view") state.mode = { kind: "view" };
    setView("library");
  }), "add");
  if (state.mode.kind === "view" && state.view === "library") row.setAttribute("aria-current", "page");
  return withContext(row, controlContext("Show this project's files, pasted text, links and recordings", p));
}

/** Opens the selected project's Memory. Memory sends the chat to Sparkle, which only the host can turn on. */
function memoryRow(): HTMLElement | null {
  const p = selectedProject();
  if (!p || !featuresIn(p.id).memory) return null;
  const row = button([icon(MemoryIcon), label("Memory")], () => {
    if (state.mode.kind !== "view") state.mode = { kind: "view" };
    setView("memory");
  }, "add");
  if (state.mode.kind === "view" && state.view === "memory") row.setAttribute("aria-current", "page");
  return withContext(withShortcut(row, "memory"), controlContext("Show what this project's chat decided, remembered and assigned", p));
}

/** Opens your inbox across every project, with how many items wait there: a red pill while any of
 *  them is unread, white once all have been seen. The host's: a guest's one room is its chat. */
function inboxRow(navigate: Navigate, rail: boolean): HTMLElement | null {
  if (state.role === "guest") return null;
  const n = inboxBadge();
  const unread = n ? inboxUnreadCount() : 0;
  const badge = n
    ? h("span", { class: unread ? "inbox-badge unread" : "inbox-badge", "aria-label": `${n} waiting, ${unread ? `${unread} unread` : "all seen"}` }, String(n))
    : null;
  // Folded to icons, the Inbox is a bell with its count on it.
  const row = button([icon(rail ? Bell : Inbox), label("Inbox"), badge], () => navigate(() => setMode({ kind: "inbox" })), "add");
  if (state.mode.kind === "inbox") row.setAttribute("aria-current", "page");
  return withContext(row, controlContext("Show what waits on you across every project: questions, mentions and replies"));
}

/** For a window that only joined someone's project, which has no Inbox: its direct messages,
 *  with how many conversations wait unread. It opens the newest unread one, or the newest. */
function guestDmRow(navigate: Navigate): HTMLElement | null {
  if (state.role !== "guest") return null;
  const pick = guestDmPick(dmLists);
  if (!pick) return null;
  const n = pick.unread;
  const row = button([icon(MessageCircle), label("Direct messages"), n ? h("span", { class: "inbox-badge", "aria-label": `${n} unread` }, String(n)) : null], () => navigate(() => {
    setMode({ kind: "view" });
    select(pick.project);
    openDm(pick.project, pick.with);
  }), "add");
  return withContext(row, controlContext("Open your direct messages with people in this project"));
}

/** Opens who's who: each person in the project, what they can do, and their agents. A Mac that only
 *  joined has it where its role there includes People. */
function peopleRow(navigate: Navigate, rail: boolean): HTMLElement | null {
  if (state.role === "guest" && !featuresIn(state.selected).people) return null;
  const row = button([icon(Users), label("People")], () => navigate(() => setMode({ kind: "people" })), "add");
  if (state.mode.kind === "people") row.setAttribute("aria-current", "page");
  withContext(row, controlContext("Show who's in this project, what they can do, and whose agents are whose", selectedProject()));
  const p = selectedProject();
  const offer = p && !rail ? inviteOffer(p) : null;
  if (!p || !offer) return row;
  // Folded to icons, the rail keeps People alone; the invite is beside it when open.
  const invite = focusKeyed(iconButton(UserPlus, "Invite people", () => navigate(() => openDialog("invite", p.id)), "people-invite"), "people-invite");
  if (offer.unavailable) {
    invite.disabled = true;
    invite.title = offer.unavailable;
    invite.setAttribute("aria-description", offer.unavailable);
  } else withShortcut(invite, "invite");
  return h("div", { class: "people-row" }, row, withContext(invite, controlContext(`Invite someone to ${p.name}'s chat`, p)));
}

/** A blue mark for messages here that @-mention the viewer and aren't opened yet, or nothing at none. */
function mentionBadge(n: number): HTMLElement | null {
  if (!n) return null;
  const what = `${n} ${n === 1 ? "message mentions" : "messages mention"} you, not opened yet`;
  return h("span", { class: "mention-badge", "aria-label": what, title: what }, n > 1 ? `@${n > 99 ? "99+" : n}` : "@");
}

/** A small count of what's unread, or nothing at none. */
function unreadBadge(n: number, what: string): HTMLElement | null {
  if (!n) return null;
  return h("span", { class: "unread-badge", "aria-label": `${n} ${what}`, title: `${n} ${what}` }, n > 99 ? "99+" : String(n));
}

function initial(name: string): string {
  return (name.trim()[0] ?? "?").toUpperCase();
}

function subtitle(p: Project): string {
  const host = isGuestIn(p.id) && state.joined?.host?.name;
  const detail = p.subtitle?.trim() || (host ? `Shared by ${host}` : kitchenLabel(p));
  return !isGuestIn(p.id) && p.storage ? environments[p.storage.environment ?? "local"] + " · " + detail : detail;
}

/** Name and subtitle in place of the row, in its own type; Enter or clicking away saves,
 *  Escape leaves both as they were. With `withSubtitle` false (a row that shows no subtitle),
 *  only the name is offered and the subtitle is kept. */
export function renameForm(p: Project, withSubtitle = true): HTMLElement {
  const input = h("input", { value: p.name, "aria-label": "Project name", maxlength: "60" });
  const sub = h("input", { value: p.subtitle ?? "", placeholder: kitchenLabel(p), "aria-label": "Project subtitle", maxlength: "80" });
  const recoverFolder = !p.folder || state.swarmFailures?.has(p.id);
  const folder = h("input", {value:p.folder, "aria-label":"Project folder", placeholder:"Choose the project's folder"});
  const mono = withSubtitle ? h("span", { class: `mono ${lightOf(p)?.color ?? ""}` }, initial(p.name)) : null;
  const form = h("form", { class: "proj rename" }, mono, input, withSubtitle ? sub : null, withSubtitle && recoverFolder ? folder : null, h("button", { type: "submit", hidden: "" }));
  let done = false;
  const finish = (save: boolean) => {
    if (done) return;
    done = true;
    const name = input.value.trim();
    if (save && name) {
      if (withSubtitle && recoverFolder) renameProject(p.id, name, sub.value.trim(), folder.value.trim());
      else renameProject(p.id, name, sub.value.trim());
    } else {
      setMode({ kind: "view" });
      loadProjects();
    }
  };
  form.addEventListener("submit", (ev) => {
    ev.preventDefault();
    finish(true);
  });
  form.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") {
      ev.stopPropagation();
      finish(false);
    }
  });
  // Leaving both fields saves; moving between them doesn't.
  form.addEventListener("focusout", (ev) => {
    if (!(ev.relatedTarget instanceof Node && form.contains(ev.relatedTarget))) setTimeout(() => form.isConnected && !form.contains(document.activeElement) && finish(true));
  });
  queueMicrotask(() => (input.focus(), input.select()));
  return form;
}
