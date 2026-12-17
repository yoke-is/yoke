import { commandPaletteButton } from "../commandPalette";
import logoUrl from "../assets/yoke-logo.svg";
import { loadProjects, removeProject, renameProject, select, selectedProject, setMode, setView, state } from "../app";
import { controlContext, projectContext, withContext } from "../context";
import { button, focusKeyed, h, img } from "../dom";
import { isRemoteAgent, kitchenLabel, type Project } from "../logic";
import { ensureLights, lightOf } from "../statusLights";
import { Inbox, Library, MessagesSquare, Plus, Users } from "lucide";
import { hasAgentTalk, inboxBadge, unreadCount } from "./inboxView";
import { agentChatLogOpen, openAgentChatLog } from "./agentChatLogPanel";
import { handsButton } from "./hands";
import { allocationBadge, shareLabel, syncAllocation } from "./allocation";
import { cachedForm } from "./forms";
import { icon, iconButton, MemoryIcon } from "./icons";
import { trashButton } from "./trash";
import { accountMenu } from "./accountMenu";
import { withShortcut } from "../shortcuts";
import { isGuestIn } from "../role";
import { openBrowserRoom } from "../guest";
import { browserGuest } from "../platform";

type Navigate = (go: () => void) => void;

export function sidebar(navigate: Navigate = (go) => go(), beforeCommand?: () => void): HTMLElement {
  ensureLights();
  syncAllocation();
  const list = h("ul", { class: "projects" });
  // Other Macs' agents are listed under Remote in the agents panel instead.
  for (const [i, p] of state.projects.filter((x) => !isRemoteAgent(x)).entries()) {
    const current = p.id === state.selected;
    const li = withContext(h("li", {}), projectContext(p, current));
    if (state.mode.kind === "rename" && state.mode.id === p.id) {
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
      const row = button([mono, h("span", { class: "name" }, h("span", { class: "name-text" }, p.name), unreadBadge(unread, "new in its chat")), h("span", { class: "sub" }, subtitle(p))], () => navigate(() => {
        if (browserGuest) void openBrowserRoom(p.id);
        else {
          // People follows the picked project, as Library and Memory do.
          const people = state.mode.kind === "people";
          select(p.id);
          if (people) setMode({ kind: "people" });
        }
      }), "proj");
      if (i < 9) withShortcut(row, `project-${i + 1}`);
      if (current) row.setAttribute("aria-current", "true");
      li.append(row);
      const badge = allocationBadge(p.id);
      if (badge) li.append(badge);
      // A guest's project is the host's: renaming and forgetting it are the host's (D9).
      // A name cut short, and the share a narrow sidebar hides, are in the row's tooltip.
      row.setAttribute("title", [p.name, shareLabel(p.id)].filter(Boolean).join(". "));
      if (!isGuestIn(p.id)) {
        row.setAttribute("title", [p.name, shareLabel(p.id), "Double-click (or F2) to rename"].filter(Boolean).join(". "));
        row.addEventListener("dblclick", () => setMode({ kind: "rename", id: p.id }));
        row.addEventListener("keydown", (ev) => {
          if (ev.key === "F2") setMode({ kind: "rename", id: p.id });
        });
        const preview = p.kitchen.host === "local" ? " Yoke takes down any previews with the account that deployed them. It retries on launch or sign-in." : "";
        li.append(trashButton(`remove:${p.id}`, `Remove ${p.name}`, `Forget ${p.name}? Its folder stays and its Library is deleted.${preview}`, "Forget", () => removeProject(p)));
      }
    }
    list.append(li);
  }
  return h(
    "nav",
    { class: "side", "aria-label": "Projects" },
    img(logoUrl, "lockup", "Yoke"),
    // What waits on you comes first, above the projects.
    inboxRow(navigate),
    h(
      "div",
      { class: "side-head" },
      h("h2", {}, "Projects"),
      // A guest's goes to setting up this Mac to host, which leaves the joined project as it is.
      withContext(withShortcut(iconButton(Plus, "Add project", () => navigate(() => setMode({ kind: "add" })), "add-proj"), "new-project"), controlContext("Add a project to Yoke")),
    ),
    state.loadError ? h("p", { class: "error" }, state.loadError.message) : null,
    // One scroll for both lists, projects first, so agent conversations never take their room.
    h("div", { class: "side-lists" }, list, agentConversations(navigate)),
    h("div", { class: "grow" }),
    peopleRow(navigate),
    browserGuest ? null : libraryRow(navigate),
    memoryRow(),
    browserGuest ? null : commandPaletteButton(beforeCommand),
    handsButton(),
    accountMenu(),
  );
}

/** Opens the selected project's Library. It is kept on the host's Mac; a guest's app asks it over the room. */
function libraryRow(navigate: Navigate): HTMLElement | null {
  const p = selectedProject();
  if (!p) return null;
  const row = button([icon(Library), "Library"], () => navigate(() => {
    if (state.mode.kind !== "view") state.mode = { kind: "view" };
    setView("library");
  }), "add");
  if (state.mode.kind === "view" && state.view === "library") row.setAttribute("aria-current", "page");
  return withContext(row, controlContext("Show this project's files, pasted text, links and recordings", p));
}

/** Opens the selected project's Memory. Memory sends the chat to Sparkle, which only the host can turn on. */
function memoryRow(): HTMLElement | null {
  const p = selectedProject();
  if (!p || isGuestIn(p.id)) return null;
  const row = button([icon(MemoryIcon), "Memory"], () => {
    if (state.mode.kind !== "view") state.mode = { kind: "view" };
    setView("memory");
  }, "add");
  if (state.mode.kind === "view" && state.view === "memory") row.setAttribute("aria-current", "page");
  return withContext(withShortcut(row, "memory"), controlContext("Show what this project's chat decided, remembered and assigned", p));
}

/** Opens your inbox across every project, with how many items wait there. The host's: a guest's
 *  one room is its chat. */
function inboxRow(navigate: Navigate): HTMLElement | null {
  if (state.role === "guest") return null;
  const n = inboxBadge();
  const row = button([icon(Inbox), "Inbox", n ? h("span", { class: "inbox-badge", "aria-label": `${n} waiting` }, String(n)) : null], () => navigate(() => setMode({ kind: "inbox" })), "add");
  if (state.mode.kind === "inbox") row.setAttribute("aria-current", "page");
  return withContext(row, controlContext("Show what waits on you across every project: questions, mentions and replies"));
}

/** Opens who's who: each person in the host's projects, what they can do, and their agents. */
function peopleRow(navigate: Navigate): HTMLElement | null {
  if (state.role === "guest") return null;
  const row = button([icon(Users), "People"], () => navigate(() => setMode({ kind: "people" })), "add");
  if (state.mode.kind === "people") row.setAttribute("aria-current", "page");
  return withContext(row, controlContext("Show who's in this project, what they can do, and whose agents are whose", selectedProject()));
}

/** A small count of what's unread, or nothing at none. */
function unreadBadge(n: number, what: string): HTMLElement | null {
  if (!n) return null;
  return h("span", { class: "unread-badge", "aria-label": `${n} ${what}`, title: `${n} ${what}` }, n > 99 ? "99+" : String(n));
}

/** Each project whose agents talk to each other, with how much of it is unread; a row opens that
 *  project's agent-to-agent chat log. Grouped apart from the projects' own chats. */
function agentConversations(navigate: Navigate): HTMLElement | null {
  // A guest's one room is its chat; the agents are the host's.
  if (state.role === "guest") return null;
  const rows = state.projects.filter((p) => !isRemoteAgent(p) && hasAgentTalk(p.id));
  if (!rows.length) return null;
  return h(
    "section",
    { class: "side-group", "aria-label": "Agent conversations" },
    h("div", { class: "side-head" }, h("h2", {}, "Agent conversations")),
    h("ul", { class: "agent-talk" }, ...rows.map((p) => {
      const row = button([icon(MessagesSquare), h("span", { class: "name", title: p.name }, p.name), unreadBadge(unreadCount(p.id, "agents"), "new between its agents")], () => navigate(() => {
        select(p.id);
        openAgentChatLog(p.id);
      }), "add");
      if (state.selected === p.id && agentChatLogOpen(p.id)) row.setAttribute("aria-current", "true");
      return h("li", {}, withContext(focusKeyed(row, `agent-talk:${p.id}`), controlContext(`Show what ${p.name}'s agents said to each other`, p)));
    })),
  );
}

function initial(name: string): string {
  return (name.trim()[0] ?? "?").toUpperCase();
}

function subtitle(p: Project): string {
  const host = isGuestIn(p.id) && state.joined?.host?.name;
  return p.subtitle?.trim() || (host ? `Shared by ${host}` : kitchenLabel(p));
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
