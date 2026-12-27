// An agent's side panel, opened from its pill: what it works on now and, for the host, its live
// screen and the lines it sent or was sent on the agents' thread lately.
import "./agentPanel.css";
import { Bot } from "lucide";
import { render, state } from "../app";
import { agents } from "../agents";
import { ago } from "../agoLogic";
import { agentName, heldDetails, heldLine, stateWord } from "../agentLogic";
import { atTip, leadAgents } from "../agentPrompts";
import { recentActivity } from "../agentPanelLogic";
import { firstLine } from "../attention";
import { chat } from "../chat";
import { closeDm, dmOpen } from "../dm";
import { closePersonPanel, personPanelShown } from "./personPanel";
import { button, h } from "../dom";
import type { AgentState, Project } from "../logic";
import { modelText } from "../addAgent";
import { isGuestIn } from "../role";
import { putSettingsBehind, settingsInFront } from "../settingsFront";
import { agentPreview, previewFailing, previewOf } from "./agentPreview";
import { agentWork, taskPill } from "./agentsPanel";
import { agentChatLogOpen, hideAgentChatLog, openAgentChatLog } from "./agentChatLogPanel";
import { chatTaskRequest } from "./chatTaskPanel";
import { openLive } from "./liveView";
import { picturesPanel } from "./progressPictures";
import { sidePanel } from "./sidePanel";
import { hostOnlyMark } from "../imessageLogic";

/** Past this many, only the newest lines are listed; the whole thread is in the chat log. */
const ACTIVITY_SHOWN = 8;

/** The agent whose panel is open: `cook` of `project`, or every agent's latest pictures when `cook` is
 *  null, opened while `view` was the selected project, over the task that was open beside the chat
 *  then, if any. */
let openFor: { view: string; project: string; cook: string | null; over: object | null } | null = null;

/** Opens `cook`'s panel beside the project on screen, in place of the agents' log, a conversation or
 *  a person's panel open there; pressing the same agent's pill again closes it. */
export function openAgentPanel(p: Project, cook: string): void {
  toggle(p, cook);
}

/** Opens the agents' latest pictures in the same column; pressing its button again closes them. */
export function openPictures(p: Project): void {
  toggle(p, null);
}

function toggle(p: Project, cook: string | null): void {
  const view = state.selected ?? p.id;
  const shown = agentPanelFor(view);
  const same = shown?.project === p.id && shown.cook === cook;
  if (same) openFor = null;
  else {
    closeSidePanels(view);
    openFor = { view, project: p.id, cook, over: chatTaskRequest(view) };
  }
  render();
}

/** Closes the agents' log, a conversation, and an agent's or a person's panel beside `view`, and puts a
 *  channel's settings behind, for a panel that takes the column in their place. */
export function closeSidePanels(view: string): void {
  putSettingsBehind(view);
  openFor = null;
  hideAgentChatLog();
  if (dmOpen(view)) closeDm();
  if (personPanelShown(view)) closePersonPanel();
}

/** Closes the panel when `selected` isn't the project it opened beside, so coming back to that
 *  project doesn't reopen a panel left behind, and when the agents' log, a conversation or a person's
 *  panel is open there: opening the panel closed them, so one open now came later and takes its place. Every draw
 *  calls this before choosing a panel, whichever one shows. */
export function keepAgentPanelFor(selected: string): void {
  if (!openFor) return;
  if (openFor.view !== selected || agentChatLogOpen(openFor.view) || dmOpen(openFor.view) || personPanelShown(openFor.view)) openFor = null;
}

/** The agent whose panel is open beside `view`, if any (`cook` null for the latest pictures). A task opened after it, from its Working on
 *  pill say, takes the column until it closes, as it does from the agents' log, and so do a
 *  channel's settings. */
export function agentPanelFor(view: string): { project: string; cook: string | null } | null {
  if (openFor?.view !== view || settingsInFront(view)) return null;
  const task = chatTaskRequest(view);
  return task === null || task === openFor.over ? { project: openFor.project, cook: openFor.cook } : null;
}

export function closeAgentPanel(): void {
  openFor = null;
  render();
}

export function rosterIn(id: string): AgentState[] {
  const st = state.status.get(id);
  return st && typeof st === "object" && "agents" in st ? st.agents : [];
}

/** The open agent panel beside `view`, or null while none is open there. */
export function agentPanel(view: Project): HTMLElement | null {
  const open = agentPanelFor(view.id);
  if (!open) return null;
  const p = state.projects.find((x) => x.id === open.project);
  if (!p) return null;
  if (open.cook === null) return isGuestIn(p.id) ? null : picturesPanel(p, closeAgentPanel);
  const a = rosterIn(p.id).find((x) => x.name === open.cook);
  const shown = agentName(p, a ?? { name: open.cook }, agents.aliases[p.id]);
  const body = a ? details(p, a, shown, view.id) : [h("p", { class: "muted" }, `${shown} isn't among ${p.name}'s agents now.`)];
  return sidePanel({ name: "agent", label: `${shown}'s details`, kicker: p.id === view.id ? "Agent" : `Agent in ${p.name}`, icon: Bot, title: shown, onClose: closeAgentPanel }, ...body);
}

function details(p: Project, a: AgentState, shown: string, view: string): HTMLElement[] {
  const { bead, beadProject, first, named, doing } = agentWork(p, a, p.id !== view, view);
  // An agent held only at an optional tip reads as it does in the Agents panel, not as needing you.
  const tip = atTip(p, a.name);
  const held = heldLine(a, tip, leadAgents(p).includes(a.name));
  const why = heldDetails(a, tip);
  const facts = [stateWord(a), a.role, modelText(a.model, a.effort)].filter(Boolean).join(" · ");
  const work = h("section", { class: "agent-panel-work" },
    h("h4", {}, "Working on"),
    bead ? taskPill(bead, beadProject, named ? first : undefined) : null,
    h("p", { class: doing ? "agent-panel-doing" : "agent-panel-doing muted" }, doing || "Nothing right now."),
    held ? h("p", { class: "agent-panel-held", ...(why ? { title: why } : {}) }, held) : null);
  // The host watches the agent's screen and reads its lines. An invited person sees its task only:
  // rooms never send them the agents' thread, so an empty list there would say something false.
  if (isGuestIn(p.id)) return [h("p", { class: "agent-panel-facts muted" }, facts), work];
  const screen = h("section", { class: "agent-panel-screen" },
    h("h4", {}, "Screen"),
    button([agentPreview(p.id, a.name), previewOf(p.id, a.name).length ? null : h("span", { class: "hint" }, previewFailing(p.id, a.name) ? "Can't read the screen" : "Show the live screen")], () => openLive(p, a.name), "peek agent-panel-peek"),
    button("Open live view", () => openLive(p, a.name), "link"));
  return [h("p", { class: "agent-panel-facts muted" }, facts), work, screen, activity(p, a, shown)];
}

function activity(p: Project, a: AgentState, shown: string): HTMLElement {
  const lines = recentActivity(chat.threads.get(p.id) ?? [], p.id, a.name, ACTIVITY_SHOWN);
  const now = Date.now();
  const rows = lines.map(({ event, way, other }) => h("li", { class: "agent-panel-line", ...hostOnlyMark(chat.threads.get(p.id), event.id) },
    h("span", { class: "muted" }, `${way === "to" ? "To" : "From"} ${other} · ${ago(now - event.at)}`),
    h("span", {}, firstLine(event.text, 160))));
  const log = button("Agent-to-agent chat log", () => { openFor = null; openAgentChatLog(p.id); }, "link");
  return h("section", { class: "agent-panel-activity" },
    h("h4", {}, "Recent activity"),
    rows.length ? h("ul", {}, ...rows) : h("p", { class: "muted" }, `No lines from or to ${shown} yet.`),
    log);
}
