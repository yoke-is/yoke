import { commandPaletteButton } from "../commandPalette";
// The symbol with the word to its right, one line, so the header stays short.
import logoUrl from "../assets/yoke-lockup-line.svg";
import { History } from "lucide";
import { catchUpShown, openCatchUp } from "./catchUpView";
import { loadProjects, removeProject, render, renameProject, select, selectedProject, setMode, setView, state } from "../app";
import { controlContext, projectContext, withContext } from "../context";
import { button, focusKeyed, h, img } from "../dom";
import { hostedOn, isRemoteAgent, kitchenLabel, type Project } from "../logic";
import { ensureLights, lightOf } from "../statusLights";
import { Bell, Check, ChevronDown, Inbox, LayoutGrid, Library, LifeBuoy, MessageCircle, PanelLeftClose, PanelLeftOpen, Pencil, Plus, UserPlus, Users } from "lucide";
import { hiddenAttention, hiddenText, menuProjectIds, unlistedAttention, type MenuProject } from "../projectMenuLogic";
import { noteOpenProject, recentProjects } from "../recentProjects";
import { inboxBadge, inboxUnreadCount, mentionCounts, unreadCount } from "./inboxView";
import { dmLists, openDm } from "../dm";
import { guestDmPick } from "../dmLogic";
import { ChatIcon, icon, iconButton, MemoryIcon } from "./icons";
import { trashDialogButton } from "./trash";
import { accountMenu } from "./accountMenu";
import { openHelp } from "./helpCard";
import { withShortcut } from "../shortcuts";
import { featuresIn, guestWindow, isGuestIn, joinedIn, onServer } from "../role";
import { guestLeaveButton, noneListed, openBrowserRoom, showLater } from "../guest";
import { browserGuest } from "../platform";
import { setSideCollapsed, sideCollapsed } from "./panes";
import { closeOnPressOutside } from "./pressOutside";
import { openDialog } from "./dialogs";
import { closeProjectBrowser, openProjectBrowser, refreshProjectBrowser } from "./projectBrowser";
import { spelled } from "../spelledName";
import { inviteOffer } from "./inviteOffer";
import { noticeLine } from "./status";
import { projectView, showChat } from "./projectView";

type Navigate = (go: () => void) => void;

/** Whether the project dropdown is open; it closes on a pick, a click elsewhere or Escape. */
let menuOpen = false;
let menuListening = false;
/** The project and page the menu opened on: moving to another (a pick, a shortcut) closes it. */
let openedOn = "";
/** The projects the open menu lists, taken when it opened so no row moves under the pointer. */
let listed: string[] | null = null;
const where = () => `${state.selected}|${state.mode.kind}`;

export function setProjectMenu(open: boolean): void {
  if (menuOpen === open) return;
  menuOpen = open;
  listed = null;
  openedOn = where();
  render();
}

function listenForMenuClose(): void {
  if (menuListening) return;
  menuListening = true;
  const inMenu = (t: EventTarget | null) => t instanceof Node && !!document.querySelector(".project-switcher")?.contains(t);
  // A dialog the menu opened (Forget) answers over it and gives focus back to its row.
  const kept = (t: EventTarget | null) => inMenu(t) || (t instanceof Element && !!t.closest("dialog"));
  const shut = () => setProjectMenu(false);
  const press = closeOnPressOutside((t) => !menuOpen || kept(t), shut);
  // Tabbing out of the menu closes it too; a press is left to the rule above.
  document.addEventListener("focusout", (ev) => {
    if (menuOpen && !press.pressing() && inMenu(ev.target) && ev.relatedTarget instanceof Element && !kept(ev.relatedTarget)) setTimeout(shut);
  });
  // Escape closes it from inside the menu, not when it answers a dialog or a field elsewhere.
  document.addEventListener("keydown", (ev) => {
    if (!menuOpen || ev.defaultPrevented || ev.key !== "Escape") return;
    if (!inMenu(ev.target) && ev.target !== document.body) return;
    setProjectMenu(false);
    document.querySelector<HTMLElement>("nav.side .project-switch")?.focus();
  });
}

/** The sidebar, or folded to only its icons, each with its count; the labels stay for screen readers.
 *  A `drawer` (a narrow guest window's) never folds. */
export function sidebar(navigate: Navigate = (go) => go(), beforeCommand?: () => void, drawer = false): HTMLElement {
  const rail = !drawer && sideCollapsed();
  if (rail || (menuOpen && where() !== openedOn)) menuOpen = false;
  noteOpenProject(state.selected);
  ensureLights();
  const mentions = mentionCounts();
  // Other Macs' agents are listed under each of the person's Macs in the agents panel instead.
  const projects = ownListed();
  const rows: MenuProject[] = projects.map((p) => menuProject(p, mentions));
  const current = state.projects.find((x) => x.id === state.selected && !isRemoteAgent(x))?.id ?? null;
  const shown = (menuOpen && listed) || menuProjectIds(rows, current, recentProjects());
  if (menuOpen) listed = shown;
  // Folded to icons they keep the full list's order, so switching never moves an icon.
  const order = rail ? rows.filter((r) => shown.includes(r.id)).map((r) => r.id) : shown;
  const list = h("ul", { class: "projects" });
  for (const id of order) {
    const at = projects.findIndex((p) => p.id === id);
    if (at >= 0) list.append(withContext(h("li", {}, projectRow(projects[at], at, rows[at], rail ? "rail" : "menu", navigate)), projectContext(projects[at], id === state.selected)));
  }
  const browse = projects.length ? browseButton(navigate, unlistedAttention(rows, shown), rail) : null;
  refreshProjectBrowser();
  // With no project open in the web app, there are no pages of one to list.
  const open = selectedProject();
  const sections = (browserGuest && (!open || open.on_mac) ? [] : [chatRow(navigate), catchUpRow(navigate), peopleRow(navigate, rail), libraryRow(navigate), memoryRow()]).filter((x): x is HTMLElement => !!x);
  const switcher = rail ? null : projectSwitcher(navigate, list, rows, browse);
  const nav = h(
    "nav",
    { class: rail ? "side collapsed" : "side", "aria-label": "Projects" },
    h("div", { class: "side-top" }, rail ? null : homeButton(navigate), h("div", { class: "side-tools" }, browserGuest ? null : commandPaletteButton(beforeCommand), drawer ? null : sideToggle(rail))),
    // What waits on you comes first, above the projects.
    inboxRow(navigate, rail),
    guestDmRow(navigate),
    // Folded to icons, the menu's projects stay listed by their initials; open, they sit in a dropdown.
    rail
      ? h(
          "div",
          { class: "side-head" },
          h("h2", {}, "Projects"),
          newProjectButton(true, () => navigate(() => setMode({ kind: "add" }))),
        )
      : null,
    state.loadError ? h("p", { class: "error" }, state.loadError.message) : null,
    switcher ?? h("div", { class: "side-lists" }, list, browse),
    // Open, the current project's own pages sit indented under its name, and follow it when it changes.
    rail ? null : projectSections(sections),
    h("div", { class: "grow" }),
    ...(rail ? sections : []),
    withContext(focusKeyed(button([icon(LifeBuoy), label("Help")], () => navigate(openHelp), "add"), "side-help"), controlContext("Ask how to use Yoke, or report a problem")),
    accountMenu(),
  );
  // Folded, each row's hidden label is its tooltip.
  if (rail) for (const b of nav.querySelectorAll<HTMLElement>("button")) {
    const label = b.querySelector(".label")?.textContent;
    if (label && !b.title) b.title = label;
  }
  return nav;
}

/** Folded, puts the shortcut pill of the control pointed at, and of the one focused, level with it: fixed to the
 *  window so the scrolling list can't cut them off, they don't move with it by themselves. One whose row is scrolled
 *  out of the list goes off screen. Kept on the root, as a style on a row would read as a changed sidebar. */
function levelPills(): void {
  for (const how of ["hover", "focus-visible"]) {
    const el = document.querySelector(`nav.side.collapsed [data-shortcut]:${how}`);
    if (!el) continue;
    const { top, height } = el.getBoundingClientRect();
    const y = top + height / 2;
    const list = el.closest(".side-lists")?.getBoundingClientRect();
    document.documentElement.style.setProperty(`--pill-${how}-y`, list && (y < list.top || y > list.bottom) ? "-99px" : `${y}px`);
  }
}
for (const on of ["pointerover", "focusin", "scroll", "resize"]) window.addEventListener(on, levelPills, true);

/** Opens a project picked in the sidebar and closes the menu. */
function openProject(id: string): void {
  setProjectMenu(false);
  closeProjectBrowser();
  if (browserGuest) {
    if (state.projects.find((p) => p.id === id)?.on_mac) showLater(id);
    else void openBrowserRoom(id);
  }
  else {
    // People follows the picked project, as Library and Memory do.
    const people = state.mode.kind === "people";
    select(id);
    if (people) setMode({ kind: "people" });
  }
}

/** The person's projects in the order they are listed everywhere, which ⌘1 to ⌘9 count along. */
const ownListed = () => state.projects.filter((p) => !isRemoteAgent(p));

const menuProject = (p: Project, mentions: Map<string, number>): MenuProject =>
  ({ id: p.id, name: p.name, light: lightOf(p), unread: unreadCount(p.id, "chat"), mentions: mentions.get(p.id) ?? 0 });

/** One project's row: its initial in its status colour, its name and what's new there, and its own
 *  subtitle when it has one. Where it is hosted is in the tooltip. */
function projectRow(p: Project, at: number, now: MenuProject, place: "menu" | "rail" | "window", navigate: Navigate): HTMLButtonElement {
  const mono = h("span", { class: `mono ${now.light?.color ?? ""}` }, initial(p.name));
  if (now.light) {
    mono.setAttribute("title", now.light.why);
    mono.setAttribute("aria-label", `Status ${now.light.color}: ${now.light.why}`);
  }
  const { unread, mentions } = now;
  // Folded to icons, the initial carries a dot for what's new or mentions you; the counts are in its tooltip.
  const dot = place === "rail" ? railDot(unread, mentions) : null;
  const sub = p.subtitle?.trim();
  const tick = place === "menu" && p.id === state.selected ? h("span", { class: "tick" }, icon(Check, 14)) : null;
  const row = button([
    mono, dot,
    h("span", { class: "name" }, h("span", { class: "name-text" }, p.name), unreadBadge(unread, "new in its chat"), mentionBadge(mentions)),
    tick,
    sub ? h("span", { class: "sub" }, sub) : null,
  ], () => navigate(() => openProject(p.id)), mentions ? "proj mentioned" : "proj");
  focusKeyed(row, `project:${p.id}`, "project-switch");
  // The window is a dialog, which those keys don't reach through.
  if (at < 9 && place !== "window") withShortcut(row, `project-${at + 1}`);
  if (p.id === state.selected) row.setAttribute("aria-current", "true");
  const counts = place === "rail" ? newText(unread, mentions) : "";
  // A name cut short is in the row's tooltip. A guest's project is the host's to rename.
  const renames = place !== "rail" && !isGuestIn(p.id);
  row.setAttribute("title", [p.name, counts, whereHosted(p), renames ? "F2 to rename" : ""].filter(Boolean).join(". "));
  if (renames && place === "menu") row.addEventListener("keydown", (ev) => {
    if (ev.key === "F2") browseProjects(navigate, p.id);
  });
  return row;
}

const newText = (unread: number, mentions: number) => [unread ? `${unread} new` : "", mentions ? `${mentions} mentioning you` : ""].filter(Boolean).join(", ");

const railDot = (unread: number, mentions: number) =>
  unread || mentions ? h("span", { class: mentions ? "rail-dot mentioned" : "rail-dot", "aria-hidden": "true" }) : null;

/** Opens every project in a window, with what's new in the ones not listed here. It turns red when
 *  one of them starts to need the person while the menu is open. */
function browseButton(navigate: Navigate, rest: ReturnType<typeof hiddenAttention>, rail: boolean): HTMLElement {
  const b = button(
    [icon(LayoutGrid), h("span", { class: "label" }, "Browse all"), rail ? railDot(rest.unread, rest.mentions) : null, unreadBadge(rest.unread, "new in projects not listed here"), mentionBadge(rest.mentions)],
    () => browseProjects(navigate),
    rest.needYou.length ? "menu-act browse needs-you" : "menu-act browse",
  );
  const needs = rest.needYou.map((p) => `${p.name} needs you: ${p.why}`).join(". ");
  const says = ["Browse all projects", newText(rest.unread, rest.mentions), needs].filter(Boolean).join(". ");
  b.setAttribute("aria-label", says);
  b.setAttribute("aria-haspopup", "dialog");
  b.title = says;
  return withContext(focusKeyed(b, "browse-projects"), controlContext("Search every project, and rename or remove one"));
}

function browseProjects(navigate: Navigate, renaming: string | null = null): void {
  // The menu closes under the window, so the focus goes back to the button that opened it.
  setProjectMenu(false);
  const from = document.querySelector<HTMLElement>("nav.side.collapsed .browse, nav.side .project-switch");
  openProjectBrowser({
    projects: ownListed,
    rows: () => {
      const at = new Map(ownListed().map((p, i) => [p.id, i]));
      const mentions = mentionCounts();
      return (p) => projectRow(p, at.get(p.id)!, menuProject(p, mentions), "window", navigate);
    },
    remove: removeButton,
    mayRename: (p) => !isGuestIn(p.id),
    rename: (p, end) => renameForm(p, true, end),
    add: () => navigate(() => setMode({ kind: "add" })),
    notice: noticeLine,
    // An agent on another Mac can be what is open, and isn't listed.
    exists: (id) => state.projects.some((p) => p.id === id),
    where: () => ({ project: state.selected, page: state.mode.kind }),
  }, from, renaming);
}

/** Forgets the host's own project, or leaves one the person joined. */
function removeButton(p: Project): HTMLElement | null {
  if (isGuestIn(p.id)) return guestLeaveButton(p);
  const preview = p.kitchen.host === "local" ? " Yoke takes down any previews with the account that deployed them. It retries on launch or sign-in." : "";
  return trashDialogButton(`remove:${p.id}`, `Remove ${p.name}`, `Forget ${p.name}?`, `Its folder stays, and its Library and past sketches are deleted. Links you shared from it stop working.${preview}`, "Forget", () => removeProject(p));
}

/** Adds a project. A guest's goes to setting up this Mac to host, which leaves the joined project
 *  as it is. */
function newProjectButton(rail: boolean, add: () => void): HTMLElement {
  const b = rail ? iconButton(Plus, "New project", add, "add-proj") : button([icon(Plus), h("span", { class: "label" }, "New project")], add, "menu-act add-proj");
  return withContext(withShortcut(focusKeyed(b, "new-project"), "new-project"), controlContext("Add a project to Yoke"));
}

/** Up, Down, Home and End move through the menu's rows, round the ends. */
function menuArrows(e: KeyboardEvent): void {
  const items = [...(e.currentTarget as HTMLElement).querySelectorAll<HTMLElement>(".proj, .menu-act")];
  const at = items.indexOf(document.activeElement as HTMLElement);
  const n = items.length;
  const to = e.key === "ArrowDown" ? (at + 1) % n : e.key === "ArrowUp" ? (at <= 0 ? n : at) - 1 : e.key === "Home" ? 0 : e.key === "End" ? n - 1 : -1;
  if (to < 0) return;
  e.preventDefault();
  items[to]?.focus();
}

/** The current project as a button that opens the recent ones in a menu, with Browse all, Rename and New project. What
 *  needs the person in the others is in the Inbox and the button's tooltip; a window with no Inbox
 *  (`inboxRow`) marks the button red instead. */
function projectSwitcher(navigate: Navigate, list: HTMLElement, rows: MenuProject[], browse: HTMLElement | null): HTMLElement {
  listenForMenuClose();
  const open = menuOpen;
  const p = state.projects.find((x) => x.id === state.selected && !isRemoteAgent(x));
  const light = p ? lightOf(p) : null;
  const hidden = hiddenAttention(rows, p?.id ?? null);
  const hiddenWhy = hiddenText(hidden);
  const marks = h(
    "span",
    { class: "switch-marks" },
    guestWindow() && hidden.needYou.length ? h("span", { class: "need-mark", role: "img", "aria-label": hiddenText({ ...hidden, mentions: 0, unread: 0 }) }) : null,
    mentionBadge(hidden.mentions),
    unreadBadge(hidden.unread, "new in other projects' chats"),
  );
  const trigger = button(
    [
      h("span", { class: `mono ${light?.color ?? ""}` }, p ? initial(p.name) : "?"),
      h("span", { class: "name" }, h("span", { class: "name-text" }, p?.name ?? (rows.length ? "Choose a project" : noneListed()))),
      p?.subtitle?.trim() ? h("span", { class: "sub" }, p.subtitle.trim()) : null,
      marks,
      icon(ChevronDown),
    ],
    () => {
      setProjectMenu(!open);
      const menu = document.querySelector("nav.side .project-menu");
      const to = menu ? (menu.querySelector('.proj[aria-current="true"]') ?? menu.querySelector(".proj, .add-proj")) : document.querySelector("nav.side .project-switch");
      (to as HTMLElement | null)?.focus();
    },
    "project-switch",
  );
  focusKeyed(trigger, "project-switch");
  trigger.setAttribute("aria-haspopup", "true");
  trigger.setAttribute("aria-expanded", String(open));
  trigger.setAttribute("title", [p ? `${p.name}: switch project or make a new one` : "Switch project or make a new one", p ? whereHosted(p) : "", hiddenWhy].filter(Boolean).join(". "));
  if (light) trigger.querySelector(".mono")!.setAttribute("aria-label", `Status ${light.color}: ${light.why}`);
  const menu = open
    ? h("div", { class: "project-menu", role: "group", "aria-label": "Projects" },
        list,
        browse,
        p ? renameRow(navigate, p) : null,
        newProjectButton(false, () => navigate(() => {
          setProjectMenu(false);
          setMode({ kind: "add" });
        })))
    : null;
  menu?.addEventListener("keydown", menuArrows);
  return h("div", { class: "project-switcher" }, trigger, menu);
}

/** Rename in words, for the project on screen: F2 on a row is only in its
 *  tooltip. It opens the Browse all window on that project's form. A joined project is its host's
 *  to rename. */
function renameRow(navigate: Navigate, p: Project): HTMLElement | null {
  if (isGuestIn(p.id)) return null;
  const b = button([icon(Pencil), h("span", { class: "label" }, `Rename ${p.name}…`)], () => browseProjects(navigate, p.id), "menu-act rename-proj");
  b.setAttribute("aria-haspopup", "dialog");
  return withContext(focusKeyed(b, "rename-project"), controlContext("Change this project's name and subtitle", p));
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
  return focusKeyed(iconButton(rail ? PanelLeftOpen : PanelLeftClose, rail ? "Open the sidebar" : "Collapse the sidebar", () => {
    // An agent on another Mac being renamed: it ends unsaved, as Escape would.
    if (state.mode.kind === "rename") state.mode = { kind: "view" };
    setSideCollapsed(!rail);
    render();
    // WebKit doesn't focus a clicked button, so the redraw had no focus to give back.
    document.querySelector<HTMLElement>("nav.side .side-toggle")?.focus();
  }, "side-toggle"), "side-toggle");
}

/** A row's words, which a sidebar folded to icons keeps only for screen readers and tooltips. */
function label(text: string): HTMLElement {
  return h("span", { class: "label" }, text);
}

/** The Yoke logo, which goes home: to the current project's chat, or to the first page with no project.
 *  A project still on its owner's Mac has no chat in the web app, only a page saying so. */
function homeButton(navigate: Navigate): HTMLElement {
  const p = selectedProject();
  const says = !p ? "Go to the start page" : p.on_mac ? `Show ${p.name}` : `Open ${p.name}'s chat`;
  const home = button([img(logoUrl, "lockup lockup-line")], () => navigate(() => (p ? showChat(p) : setMode({ kind: "view" }))), "side-home");
  home.setAttribute("aria-label", `Yoke: ${says}`);
  home.title = says;
  return withContext(focusKeyed(home, "side-home"), controlContext(says, p));
}

/** Opens the selected project's chat, from any page. */
function chatRow(navigate: Navigate): HTMLElement | null {
  const p = selectedProject();
  if (!p) return null;
  const row = button([icon(ChatIcon), label("Chat")], () => navigate(() => showChat(p)), "add");
  if (state.mode.kind === "view" && projectView() === "chat") row.setAttribute("aria-current", "page");
  return withContext(withShortcut(focusKeyed(row, "side-chat"), "chat"), controlContext("Show this project's chat", p));
}

/** Opens what waits on the person in the selected project, what they wait for and what is new there. */
function catchUpRow(navigate: Navigate): HTMLElement | null {
  const p = selectedProject();
  if (!p || !catchUpShown(p)) return null;
  const row = button([icon(History), label("Catch up")], () => navigate(openCatchUp), "add");
  if (state.mode.kind === "view" && state.view === "catchup") row.setAttribute("aria-current", "page");
  return withContext(row, controlContext("Show what waits on you in this project, and what is new", p));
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
  if (guestWindow()) return null;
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

/** Where a project's swarm runs, or whose Mac a joined one is on. */
function whereHosted(p: Project): string {
  const at = onServer(p.id)?.at;
  // Someone else's project on their Mac says whose it is.
  if (isGuestIn(p.id) && !at) {
    const host = joinedIn(p.id)?.host?.name;
    return host ? `Shared by ${spelled(host)}` : kitchenLabel(p);
  }
  return !at && !p.kitchen.name ? `${hostedOn(p, at)}, finding swarm` : hostedOn(p, at);
}

/** Name and subtitle in place of the row, in its own type; Enter or clicking away saves,
 *  Escape leaves both as they were. With `withSubtitle` false (a row that shows no subtitle),
 *  only the name is offered and the subtitle is kept. `ended` runs once it is saved or left. */
export function renameForm(p: Project, withSubtitle = true, ended?: () => void): HTMLElement {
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
    } else if (!ended) {
      setMode({ kind: "view" });
      loadProjects();
    }
    ended?.();
  };
  form.addEventListener("submit", (ev) => {
    ev.preventDefault();
    finish(true);
  });
  form.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") {
      // Handled here: a dialog around the form would close on it too.
      ev.preventDefault();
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
