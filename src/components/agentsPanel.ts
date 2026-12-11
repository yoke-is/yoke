import "../agents.css";
import { render, showNotice, state } from "../app";
import { agents, autoRetire, ensureBrief, keepAgent, renameAgent, retireAgent } from "../agents";
import { clockKey, observe, retiresIn, shortTime, SOON_MS } from "../autoRetire";
import { agentName, agentTone, hasWork, kindOf, retireQuestion, workingLine } from "../agentLogic";
import { agentContext, controlContext, withContext } from "../context";
import { button, h } from "../dom";
import { agentRow, isUnreachable, orderAgents, type AgentState, type Project } from "../logic";
import { kindIcon } from "./kindIcon";
import { liveCook, openLive } from "./liveView";
import { trashButton } from "./trash";

/** Right panel in the chat view: the project's agents, from `kitchen status`. */
export function agentsPanel(p: Project): HTMLElement {
  const st = state.status.get(p.id);
  let body: Node;
  if (st === undefined || st === "loading") body = h("p", { class: "note" }, "Checking…");
  else if ("kind" in st) body = h("p", { class: "note" }, isUnreachable(st) ? `Can't reach ${p.kitchen.host}.` : st.message);
  else {
    if (state.role !== "guest") ensureBrief(p.id, st.agents);
    // Start or reset idle clocks from what's on screen; the minute sweep does the retiring.
    if (state.role === "host") observe(autoRetire, p.id, st.agents, Date.now());
    const ul = h("ul", { class: "agents" });
    for (const a of orderAgents(st.agents)) ul.append(withContext(row(p, a), agentContext(p, a)));
    body = ul;
  }
  return h("aside", { class: "panel" }, h("h2", {}, `Agents in ${p.name}`), body);
}

function row(p: Project, a: AgentState): HTMLElement {
  const r = agentRow(a);
  const kind = kindOf(a.backend);
  const shown = agentName(p, a, agents.aliases[p.id]);
  const sous = a.role === "sous";
  const line = workingLine(a, agents.briefs.get(p.id)?.tickets);
  const open = liveCook();
  const watching = open?.project === p.id && open.cook === a.name;
  // Live view and Take control act with the host's own sign-ins (D9).
  const live = state.role === "guest" ? null : withContext(
    button(screenIcon(), () => openLive(p, a.name), "live-btn"),
    controlContext(`Show ${shown}'s live screen`, p),
  );
  live?.setAttribute("aria-label", `Live view of ${shown}`);
  live?.setAttribute("title", "Live view");
  if (watching) live?.setAttribute("aria-pressed", "true");
  const tone = agentTone(a);
  const mark = kind ? kindIcon(kind) : h("span", { class: "kind" });
  mark.setAttribute("title", `${kind ? `${kind.label}, ` : ""}${tone === "ok" ? "working" : tone === "idle" ? "idle" : a.blocked ? "blocked" : a.state}`);
  // Retiring is the host's (D9) and never the Concierge's; a working agent's question says what it loses.
  const question = retireQuestion(shown, a, agents.briefs.get(p.id)?.tickets);
  const host = state.role !== "guest" && !sous;
  const retire = host ? trashButton(`retire:${p.id}:${a.name}`, `Retire ${shown}`, question, "Retire", () => clockOut(p, a.name, shown, hasWork(a)), "Retire") : null;
  // Auto-retire: a ring that empties over the delay, words only in the last minutes.
  const left = host ? retiresIn(autoRetire, p.id, a.name, Date.now()) : null;
  const kept = host && autoRetire.kept.has(clockKey(p.id, a.name));
  if (left !== null) {
    mark.classList.add("ring");
    mark.style.setProperty("--left", String(left / autoRetire.delayMs));
  }
  const soon = left !== null && left <= SOON_MS ? `retires in ${shortTime(left)}` : "";
  const hover = retire?.classList.contains("retire")
    ? h(
        "span",
        { class: "hover-acts" },
        left !== null ? h("span", {}, `Retires in ${shortTime(left)}`) : null,
        left !== null ? withContext(button("Keep", () => keepAgent(p.id, a.name, true), "link"), controlContext(`Keep ${shown}: don't auto-retire it`, p)) : null,
        kept ? withContext(button("Kept", () => keepAgent(p.id, a.name, false), "link"), controlContext(`Let ${shown} auto-retire again`, p)) : null,
        retire,
      )
    : null;
  return h(
    "li",
    { class: `agent ${r.busy ? "busy" : "idle"} ${tone}` },
    mark,
    h("span", { class: "who" }, sous ? h("span", { class: "name" }, shown) : nameCell(p, a.name, shown), r.role ? h("span", { class: "role" }, r.role) : null),
    h("span", { class: "acts" }, live),
    line ? h("span", { class: "now" }, line) : soon ? h("span", { class: "now soon" }, soon) : null,
    hover,
    // Retire's question takes a line of its own.
    retire?.classList.contains("ask-del") ? retire : null,
  );
}

async function clockOut(p: Project, cook: string, shown: string, warned: boolean) {
  const err = await retireAgent(p.id, cook, warned);
  if (err) showNotice(`Couldn't retire ${shown}: ${err.message}`);
}

// The rename box survives re-renders (status refreshes) while it's open.
let editing: { project: string; cook: string; form: HTMLFormElement } | null = null;

function nameCell(p: Project, cook: string, shown: string): HTMLElement {
  if (editing && editing.project === p.id && editing.cook === cook) return editing.form;
  if (state.role === "guest") return h("span", { class: "name" }, shown);
  const b = button(shown, () => startRename(p, cook, shown), "name");
  b.setAttribute("title", shown === cook ? "Rename" : `Rename (kitchen name: ${cook})`);
  return b;
}

function startRename(p: Project, cook: string, shown: string) {
  const input = h("input", { value: shown, "aria-label": `Name for ${cook}`, maxlength: "40" });
  const form = h("form", { class: "agent-rename" }, input);
  let done = false;
  const finish = async (save: boolean) => {
    if (done) return;
    done = true;
    const value = input.value.trim();
    if (save && value !== shown) {
      const err = await renameAgent(p.id, cook, value);
      if (err) showNotice(`Couldn't rename ${cook}: ${err.message}`);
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

function screenIcon(): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", "M2.5 3.5h11v7h-11zM6 13h4M8 10.5V13");
  path.setAttribute("fill", "none");
  path.setAttribute("stroke", "currentColor");
  path.setAttribute("stroke-width", "1.3");
  path.setAttribute("stroke-linecap", "round");
  path.setAttribute("stroke-linejoin", "round");
  svg.append(path);
  return svg;
}
