import "../agents.css";
import { render, showNotice, state } from "../app";
import { agents, autoRetire, ensureBrief, keepAgent, renameAgent, renameConcierge, retireAgent } from "../agents";
import { clockKey, retireText, retiresIn } from "../autoRetire";
import { agentName, agentTone, hasWork, heldLine, kindOf, leadingBead, retireQuestion, stateWord, taskBead, workingLine } from "../agentLogic";
import { chat, ensureBeadIds, loadBeadIds } from "../chat";
import { beadChip } from "./chatView";
import { agentContext, controlContext, withContext } from "../context";
import { button, h } from "../dom";
import { agentRow, isUnreachable, orderAgents, type AgentState, type Project } from "../logic";
import { ownerLine, ownerTitle } from "../ownerLogic";
import { Ellipsis, Pencil } from "lucide";
import { icon } from "./icons";
import { kindIcon } from "./kindIcon";
import { makeRemoteAgent, remoteGroup } from "./remoteAgents";
import { liveCook, openLive } from "./liveView";
import { trashButton } from "./trash";
import { markColor } from "./agentColor";
import { openInstructions } from "./dialogs";
import { agentPreview, previewFailing, previewOf } from "./agentPreview";

/** The brief tickets each project's bead ids were last read for, and when. */
const beadsReadFor = new Map<string, { key: string; at: number }>();
const BEADS_MS = 60_000;

/** Right panel in the chat view: the project's agents, from `kitchen status`. */
export function agentsPanel(p: Project): HTMLElement {
  const st = state.status.get(p.id);
  let body: Node;
  if (st === undefined || st === "loading") body = h("p", { class: "note" }, "Checking…");
  else if ("kind" in st) body = h("p", { class: "note" }, isUnreachable(st) ? `Can't reach ${p.kitchen.host}.` : st.message);
  else {
    if (state.role !== "guest") {
      ensureBrief(p.id, st.agents);
      ensureBeadIds(p.id);
      // New tickets may name a bead filed since the ids were read, and claims change: read
      // again when the tickets change or the last read is a minute old (a failed one too).
      const tickets = agents.briefs.get(p.id)?.tickets;
      const key = tickets ? JSON.stringify(tickets) : "";
      const last = beadsReadFor.get(p.id);
      if (tickets && (last?.key !== key || Date.now() - last.at >= BEADS_MS)) {
        beadsReadFor.set(p.id, { key, at: Date.now() });
        void loadBeadIds(p.id);
      }
    }
    const ul = h("ul", { class: "agents" });
    for (const a of orderAgents(st.agents)) ul.append(withContext(row(p, a), agentContext(p, a)));
    body = ul;
  }
  return h("aside", { class: "panel" }, h("h2", {}, `Agents in ${p.name}`), makeRemoteAgent(p), body, remoteGroup(p));
}

function row(p: Project, a: AgentState): HTMLElement {
  const r = agentRow(a);
  const kind = kindOf(a.backend);
  const shown = agentName(p, a, agents.aliases[p.id]);
  const sous = a.role === "sous";
  const tickets = agents.briefs.get(p.id)?.tickets;
  const bead = taskBead(a, tickets, chat.beadIds.get(p.id) ?? new Set(), chat.beadClaims.get(p.id));
  const first = a.active ? tickets?.[a.active] : undefined;
  // The ticket names the pill's bead: its line is the tooltip, and the row keeps its words after the id.
  const named = !!first && !!bead && leadingBead(first, new Set([bead])) === bead;
  const pill = bead ? taskPill(bead, p.id, named ? first : undefined) : null;
  // The host sees the agent's screen live; the ticket's words show until it's read, and a
  // held agent's reason stays above it.
  const preview = state.role === "guest" ? null : agentPreview(p.id, a.name);
  const previewing = !!preview && previewOf(p.id, a.name).length > 0;
  const line = heldLine(a) || (previewing ? "" : named ? ticketWords(first!, bead!) : workingLine(a, tickets));
  const open = liveCook();
  const watching = open?.project === p.id && open.cook === a.name;
  const now = line ? h("span", { class: "now" }, line) : null;
  // Nothing else to show: a quiet hint keeps the live view one click away.
  const hint = preview && !now && !previewing ? h("span", { class: "hint" }, previewFailing(p.id, a.name) ? "Can't read the screen" : "Show the live screen") : null;
  // The line and the preview open the live view; its Take control acts with the host's own sign-ins (D9).
  const peek = !preview ? now : withContext(
    button([now, hint, preview], () => openLive(p, a.name), "peek"),
    controlContext(`Show ${shown}'s live screen`, p),
  );
  if (preview) {
    peek!.setAttribute("aria-label", `Live view of ${shown}: ${line || stateWord(a)}`);
    peek!.setAttribute("title", "Open the live view");
    if (watching) peek!.setAttribute("aria-pressed", "true");
  }
  const owned = ownerLine(a.owner);
  const owner = owned && a.owner ? h("span", { class: "owner", title: ownerTitle(a.owner) }, owned) : null;
  const tone = agentTone(a);
  // The mark takes the project square's colours, its task bead's state included.
  const { color, why } = markColor(p.id, a);
  const mark = kind ? kindIcon(kind) : h("span", { class: "kind" });
  mark.setAttribute("title", `${kind ? `${kind.label}, ` : ""}${why}`);
  // Retiring is the host's (D9) and never the Concierge's. An idle agent goes at once; a working
  // agent's question says what it loses.
  const host = state.role !== "guest" && !sous;
  // The ⋯ menu changes how the agent works: the host's too, and never the Concierge's.
  const more = host ? moreMenu(p, a.name, shown) : null;
  const retire = !host ? null : hasWork(a) ? workingRetire(p, a, shown) : retireNow(p, a.name, shown);
  // Auto-retire, on hover only: the time left in place of the name line, and in place of the mark
  // its number inside a ring that empties over the delay. The ring moves with the minute sweep;
  // a row that shows work now shows no countdown.
  const left = host && a.state === "idle" && !hasWork(a) && !a.blocked ? retiresIn(autoRetire, p.id, a.name, Date.now()) : null;
  const at = left !== null ? String(Date.now() + left) : "";
  const kept = host && autoRetire.kept.has(clockKey(p.id, a.name));
  // The hover actions share the name's cell and are opaque, so a row being renamed shows none:
  // they would cover the box, and a click on them would end the rename.
  const renaming = editing?.project === p.id && editing.cook === a.name;
  const hover = !renaming && retire?.classList.contains("retire")
    ? h(
        "span",
        { class: "hover-acts" },
        left !== null ? h("span", { "data-retires-at": at }, retireText(left, false)) : null,
        left !== null ? withContext(button("Keep", () => keepAgent(p.id, a.name, true), "link"), controlContext(`Keep ${shown}: don't auto-retire it`, p)) : null,
        kept ? withContext(button("Kept", () => keepAgent(p.id, a.name, false), "link"), controlContext(`Let ${shown} auto-retire again`, p)) : null,
        withContext(button("Rename", () => startRename(p, a.name, shown, sous), "link"), controlContext(`Rename ${shown}`, p)),
        retire,
      )
    : null;
  return h(
    "li",
    { class: `agent ${r.busy ? "busy" : "idle"} ${tone} mark-${color}` },
    left !== null
      ? h("span", { class: "mark" }, mark, h("span", { class: "count", "aria-hidden": "true" }, countdownRing(left / autoRetire.delayMs), h("span", { class: "n", "data-retires-at": at, "data-show": "ring" }, retireText(left, true))))
      : mark,
    h("span", { class: "who" }, nameCell(p, a.name, shown, sous), r.role ? h("span", { class: "role" }, r.role) : null),
    h("span", { class: "acts" }, pill, more?.button),
    more?.menu,
    owner,
    peek,
    hover,
    // Retire's question takes a line of its own.
    retire?.classList.contains("ask-del") ? retire : null,
  );
}

/** The agent whose ⋯ menu is open, as `project:cook`. */
let menuFor: string | null = null;

function closeMenu() {
  if (menuFor === null) return;
  menuFor = null;
  render();
}

document.addEventListener("click", (e) => {
  if (menuFor !== null && !(e.target as Element).closest?.(".agent-menu, .more-btn")) closeMenu();
});
// Capture, so Escape closes the menu before anything under it sees the key.
document.addEventListener(
  "keydown",
  (e) => {
    if (e.key !== "Escape" || menuFor === null) return;
    e.preventDefault();
    e.stopPropagation();
    closeMenu();
  },
  true,
);

/** ⋯ beside an agent: Edit instructions and Reset to default. */
function moreMenu(p: Project, cook: string, shown: string): { button: HTMLElement; menu: HTMLElement | null } {
  const key = `${p.id}:${cook}`;
  const isOpen = menuFor === key;
  const b = withContext(
    button(icon(Ellipsis, 15), () => {
      menuFor = isOpen ? null : key;
      render();
    }, "more-btn"),
    controlContext(`More for ${shown}`, p),
  );
  b.setAttribute("aria-label", `More for ${shown}`);
  b.setAttribute("title", "More");
  b.setAttribute("aria-haspopup", "menu");
  b.setAttribute("aria-expanded", String(isOpen));
  const item = (label: string, reset: boolean) => {
    const i = button(label, () => {
      menuFor = null;
      openInstructions(p.id, cook, shown, reset);
    });
    i.setAttribute("role", "menuitem");
    return i;
  };
  const menu = isOpen
    ? h("div", { class: "agent-menu", role: "menu", "aria-label": `${shown}'s instructions` }, item("Edit instructions", false), item("Reset to default", true))
    : null;
  return { button: b, menu };
}

/** The agent's task as a board pill: its status dot, and a click opens its card on the Board. */
function taskPill(bead: string, project: string, ticket: string | undefined): HTMLElement {
  // The name row is narrow: the pill's dot and id, its priority in the tooltip.
  const pill = beadChip(bead, project, { priority: false });
  pill.classList.add("task-pill");
  if (ticket) pill.title = `${ticket}${pill.title ? `\n${pill.title}` : ""}`;
  return pill;
}

/** A ticket's first line without the bead id it starts with: "yoke-131: Build it" → "Build it". */
export function ticketWords(line: string, bead: string): string {
  const rest = line.trim().slice(bead.length).replace(/^[\s:.·—–-]+/, "");
  return rest || line;
}

const RING_R = 10.25;
const RING_C = 2 * Math.PI * RING_R;

/** Below this share the arc stops shrinking, so the last stretch stays visible until zero. */
const RING_FLOOR = 0.08;

/** A thin gray arc for the share of the delay left, from the top clockwise; none at zero. */
export function countdownRing(share: number): HTMLElement {
  const left = Math.min(1, Math.max(0, share));
  const f = left && Math.max(left, RING_FLOOR);
  const ring = h("span", { class: "ring", "aria-hidden": "true" });
  // Only numbers computed here go into the markup.
  ring.innerHTML = f
    ? `<svg viewBox="0 0 22 22"><circle class="arc" cx="11" cy="11" r="${RING_R}" stroke-dasharray="${(f * RING_C).toFixed(2)} ${RING_C.toFixed(2)}" transform="rotate(-90 11 11)"/></svg>`
    : "";
  return ring;
}

function retireNow(p: Project, cook: string, shown: string): HTMLElement {
  const b = withContext(button("Retire", () => void clockOut(p, cook, shown, false), "retire"), controlContext(`Retire ${shown}`, p));
  b.setAttribute("aria-label", `Retire ${shown}`);
  return b;
}

function workingRetire(p: Project, a: AgentState, shown: string): HTMLElement {
  const question = retireQuestion(shown, a, agents.briefs.get(p.id)?.tickets);
  return trashButton(`retire:${p.id}:${a.name}`, `Retire ${shown}`, question, "Retire", () => clockOut(p, a.name, shown, true), "Retire");
}

async function clockOut(p: Project, cook: string, shown: string, warned: boolean) {
  const err = await retireAgent(p.id, cook, warned);
  if (err) showNotice(`Couldn't retire ${shown}: ${err.message}`);
}

// The rename box survives re-renders (status refreshes) while it's open.
let editing: { project: string; cook: string; form: HTMLFormElement } | null = null;

/**
 * The name, a button that renames it: a name kept in Yoke (the Concierge's is
 * the project's, any other agent's its own); kitchen's name stays in the tooltip.
 */
function nameCell(p: Project, cook: string, shown: string, sous: boolean): HTMLElement {
  if (editing && editing.project === p.id && editing.cook === cook) return editing.form;
  const kitchen = shown === cook ? "" : `kitchen name: ${cook}`;
  if (state.role === "guest") return h("span", kitchen ? { class: "name", title: kitchen } : { class: "name" }, shown);
  // The pencil shows on hover and keyboard focus, so a click to rename can be found.
  const pencil = icon(Pencil, 12);
  pencil.classList.add("pencil");
  const b = button(h("span", { class: "label" }, shown), () => startRename(p, cook, shown, sous), "name");
  b.append(pencil);
  b.setAttribute("title", kitchen ? `Rename (${kitchen})` : "Rename");
  return b;
}

function startRename(p: Project, cook: string, shown: string, sous: boolean) {
  const input = h("input", { value: shown, "aria-label": `Name for ${sous ? shown : cook}`, maxlength: "40" });
  const form = h("form", { class: "agent-rename" }, input);
  let done = false;
  const finish = async (save: boolean) => {
    if (done) return;
    done = true;
    const value = input.value.trim();
    if (save && value !== shown) {
      const err = sous ? await renameConcierge(p.id, value) : await renameAgent(p.id, cook, value);
      if (err) showNotice(`Couldn't rename ${shown}: ${err.message}`);
    }
    editing = null;
    render();
  };
  form.addEventListener("submit", (ev) => {
    ev.preventDefault();
    void finish(true);
  });
  input.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") {
      ev.stopPropagation();
      void finish(false);
    }
  });
  // A re-render moves the box and gives focus back; only a real leave saves.
  input.addEventListener("blur", () =>
    setTimeout(() => {
      if (document.activeElement !== input) void finish(true);
    }),
  );
  editing = { project: p.id, cook, form };
  render();
  input.focus();
  input.select();
}
