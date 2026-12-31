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
import { Bell, ChevronDown, Inbox, Library, LifeBuoy, MessageCircle, PanelLeftClose, PanelLeftOpen, Pencil, Plus, Settings, UserPlus, Users } from "lucide";
import { hiddenAttention, hiddenText, type MenuProject } from "../projectMenuLogic";
import { inboxBadge, inboxUnreadCount, mentionCounts, unreadCount } from "./inboxView";
import { dmLists, openDm } from "../dm";
import { guestDmPick } from "../dmLogic";
import { cachedForm } from "./forms";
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
import { openDialog, openProjectSettings } from "./dialogs";
import { spelled } from "../spelledName";
import { inviteOffer } from "./inviteOffer";
import { projectView, showChat } from "./projectView";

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
  const shut = () => {
    if (state.mode.kind !== "rename") setProjectMenu(false);
  };
  const press = closeOnPressOutside((t) => !menuOpen || kept(t), shut);
  // Tabbing out of the menu closes it too; a press is left to the rule above.
  document.addEventListener("focusout", (ev) => {
    if (menuOpen && !press.pressing() && inMenu(ev.target) && ev.relatedTarget instanceof Element && !kept(ev.relatedTarget)) setTimeout(shut);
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
      // A guest's project is the host's: renaming and forgetting it are the host's (D9).
      // A name cut short is in the row's tooltip.
      const counts = rail ? [unread ? `${unread} new` : "", mentioned ? `${mentioned} mentioning you` : ""].filter(Boolean).join(", ") : "";
      row.setAttribute("title", [p.name, counts].filter(Boolean).join(". "));
      if (!rail && !isGuestIn(p.id)) {
        row.setAttribute("title", `${p.name}. Double-click (or F2) to rename`);
        row.addEventListener("dblclick", () => setMode({ kind: "rename", id: p.id }));
        row.addEventListener("keydown", (ev) => {
          if (ev.key === "F2") setMode({ kind: "rename", id: p.id });
        });
        const preview = p.kitchen.host === "local" ? " Yoke takes down any previews with the account that deployed them. It retries on launch or sign-in." : "";
        li.append(trashDialogButton(`remove:${p.id}`, `Remove ${p.name}`, `Forget ${p.name}?`, `Its folder stays, and its Library and past sketches are deleted. Links you shared from it stop working.${preview}`, "Forget", () => removeProject(p)));
      } else if (!rail) {
        // Leaving is the guest's own, from any of the project's views.
        const leave = guestLeaveButton(p);
        if (leave) li.append(leave);
      }
    }
    list.append(li);
  }
  // With no project open in the web app, there are no pages of one to list.
  const open = selectedProject();
  const sections = (browserGuest && (!open || open.on_mac) ? [] : [chatRow(navigate), catchUpRow(navigate), peopleRow(navigate, rail), libraryRow(navigate), memoryRow()]).filter((x): x is HTMLElement => !!x);
  const switcher = rail ? null : projectSwitcher(navigate, list, rows);
  const nav = h(
    "nav",
    { class: rail ? "side collapsed" : "side", "aria-label": "Projects" },
    h("div", { class: "side-top" }, rail ? null : homeButton(navigate), h("div", { class: "side-tools" }, browserGuest ? null : commandPaletteButton(beforeCommand), drawer ? null : sideToggle(rail))),
    // What waits on you comes first, above the projects.
    inboxRow(navigate, rail),
    guestDmRow(navigate),
    // Folded to icons, every project stays listed by its initial; open, they sit in a dropdown.
    rail
      ? h(
          "div",
          { class: "side-head" },
          h("h2", {}, "Projects"),
          addProjectButton(() => navigate(() => setMode({ kind: "add" }))),
        )
      : null,
    state.loadError ? h("p", { class: "error" }, state.loadError.message) : null,
    switcher ?? h("div", { class: "side-lists" }, list),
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

/** A plus that adds a project. A guest's goes to setting up this Mac to host, which leaves the joined
 *  project as it is. */
function addProjectButton(add: () => void): HTMLElement {
  return withContext(withShortcut(iconButton(Plus, "Add project", add, "add-proj"), "new-project"), controlContext("Add a project to Yoke"));
}

/** The current project as a button that opens every project in a menu, headed by Add project. What
 *  needs the person in the others is in the Inbox and the button's tooltip; a window with no Inbox
 *  (`inboxRow`) marks the button red instead. */
function projectSwitcher(navigate: Navigate, list: HTMLElement, rows: MenuProject[]): HTMLElement {
  listenForMenuClose();
  // A rename happens in its row, so the menu stays open through it.
  const open = menuOpen || state.mode.kind === "rename";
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
  const trigger = focusKeyed(button(
    [
      h("span", { class: `mono ${light?.color ?? ""}` }, p ? initial(p.name) : "?"),
      h("span", { class: "name" }, h("span", { class: "name-text" }, p?.name ?? (rows.length ? "Choose a project" : noneListed()))),
      p ? h("span", { class: "sub" }, subtitle(p)) : null,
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
  ), "project-switch");
  trigger.setAttribute("aria-haspopup", "true");
  trigger.setAttribute("aria-expanded", String(open));
  trigger.setAttribute("title", [p ? `${p.name}: switch project or make a new one` : "Switch project or make a new one", hiddenWhy].filter(Boolean).join(". "));
  if (light) trigger.querySelector(".mono")!.setAttribute("aria-label", `Status ${light.color}: ${light.why}`);
  const menu = open
    ? h("div", { class: "project-menu", role: "group", "aria-label": "Projects" },
        h("div", { class: "menu-head" }, h("span", { class: "menu-label" }, "Projects"), addProjectButton(() => navigate(() => {
          setProjectMenu(false);
          setMode({ kind: "add" });
        }))),
        list,
        menuFoot(navigate))
    : null;
  return h("div", { class: "project-switcher" }, trigger, menu);
}

/** At the foot of the menu, for the project on screen: Project settings, which one of the person's other
 *  Macs has too, and Rename in words, since double-click and F2 on a row don't show. A joined project is
 *  its host's to rename. */
function menuFoot(navigate: Navigate): HTMLElement | null {
  const p = state.projects.find((x) => x.id === state.selected);
  if (!p || p.on_mac || state.mode.kind === "rename") return null;
  const settings = button([icon(Settings), label("Project settings")], () => navigate(() => {
    setProjectMenu(false);
    // The menu is gone when the dialog closes: focus goes back to what opened it.
    document.querySelector<HTMLElement>("nav.side .project-switch")?.focus();
    openProjectSettings(p.id);
  }), "add project-settings");
  return h("div", { class: "menu-foot" }, withContext(settings, controlContext("Show this project's settings: folder, jobs, audit log and who is Accountable", p)),
    isGuestIn(p.id) || isRemoteAgent(p) ? null : withContext(button([icon(Pencil), h("span", { class: "label" }, `Rename ${p.name}…`)], () => setMode({ kind: "rename", id: p.id }), "add rename-proj"), controlContext("Change this project's name and subtitle", p)));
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
    // A rename in progress has no room in the rail: it ends unsaved, as Escape would.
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

function subtitle(p: Project): string {
  const own = p.subtitle?.trim();
  const at = onServer(p.id)?.at;
  // Someone else's project on their Mac says whose it is.
  if (isGuestIn(p.id) && !at) {
    const host = joinedIn(p.id)?.host?.name;
    return own || (host ? `Shared by ${spelled(host)}` : kitchenLabel(p));
  }
  const rest = own || (!at && !p.kitchen.name ? "finding swarm" : "");
  return rest ? `${hostedOn(p, at)} · ${rest}` : hostedOn(p, at);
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
