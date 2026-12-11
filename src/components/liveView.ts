// The live view of one agent: its screen (`kitchen peek --full`, every ~2 s,
// read-only) under one plain-English line, and an off-by-default Take control
// that types a line into it. One element lives across renders so the scroll
// position, the toggle and a half-typed line survive them.

import { call, refreshProject, render, state } from "../app";
import { agents, refreshBrief } from "../agents";
import { typedNotice, type Typed, clockSeconds, displayName, kindOf, liveHeader, shouldFollow, tickClock, type Clock } from "../agentLogic";
import { controlContext, withContext } from "../context";
import { button, h } from "../dom";
import type { AgentState, Project, UiError } from "../logic";
import { kindIcon } from "./kindIcon";

export const PEEK_MS = 2000;
const BRIEF_MS = 15000;

interface Screen {
  state: string;
  lines: string[];
}

interface Live {
  project: Project;
  cook: string;
  el: HTMLElement;
  screen: HTMLPreElement;
  header: HTMLElement;
  title: HTMLElement;
  error: HTMLElement;
  control: HTMLElement;
  timer: number;
  briefTimer: number;
  peeking: boolean;
  lastState: string | null;
  /** True once this view's own status read is in, so `active_seconds` is fresh. */
  fresh: boolean;
  clock: Clock | null;
}

let live: Live | null = null;

export function liveCook(): { project: string; cook: string } | null {
  return live && { project: live.project.id, cook: live.cook };
}

export function openLive(p: Project, cook: string) {
  if (live && live.project.id === p.id && live.cook === cook) {
    closeLive();
    render();
    return;
  }
  closeLive();
  const screen = h("pre", { class: "screen", "aria-label": `${cook}'s screen`, tabindex: "0" });
  screen.textContent = "Reading the screen…";
  const header = h("p", { class: "live-line" });
  const title = h("span", { class: "live-name" });
  const error = h("p", { class: "live-error", role: "status" });
  const control = takeControl(p, cook);
  const el = withContext(
    h(
      "section",
      // Re-renders move this element; only opening slides it in.
      { class: "live entering", "aria-label": `Live view of ${cook}` },
      h("header", {}, title, button("×", () => { closeLive(); render(); }, "live-close"), header),
      screen,
      error,
      control,
    ),
    controlContext(`Live view of ${cook}'s screen, read-only unless Take control is on`, p),
  );
  el.addEventListener("animationend", () => el.classList.remove("entering"), { once: true });
  el.addEventListener("keydown", (ev) => {
    // Escape in a half-typed line doesn't throw the line away.
    const t = ev.target;
    if (ev.key !== "Escape" || (t instanceof HTMLInputElement && t.value)) return;
    closeLive();
    render();
  });
  live = { project: p, cook, el, screen, header, title, error, control, timer: 0, briefTimer: 0, peeking: false, lastState: null, fresh: false, clock: null };
  live.timer = window.setInterval(() => void peek(), PEEK_MS);
  live.briefTimer = window.setInterval(() => void refreshBrief(p.id), BRIEF_MS);
  void peek();
  void freshStatus(live);
  void refreshBrief(p.id);
  paint();
  render();
}

async function freshStatus(l: Live) {
  await refreshProject(l.project.id);
  if (live === l) {
    l.fresh = true;
    paint();
  }
}

/** Close without rendering (callers that are mid-render or render next). */
export function closeLive() {
  if (!live) return;
  window.clearInterval(live.timer);
  window.clearInterval(live.briefTimer);
  live.el.remove();
  live = null;
}

/** The overlay for the current render, or null; closes when its project isn't on screen. */
export function liveOverlay(): HTMLElement | null {
  if (!live) return null;
  if (state.selected !== live.project.id || state.view !== "chat" || state.mode.kind !== "view") {
    closeLive();
    return null;
  }
  paint();
  return live.el;
}

function agentOf(l: Live): AgentState | undefined {
  const st = state.status.get(l.project.id);
  return st && typeof st === "object" && "agents" in st ? st.agents.find((a) => a.name === l.cook) : undefined;
}

/** The header from the last status, brief and screen. */
function paint() {
  if (!live) return;
  const a = agentOf(live);
  const kind = kindOf(a?.backend);
  live.title.replaceChildren(kind ? kindIcon(kind) : "", h("b", {}, displayName(live.cook, agents.aliases[live.project.id])));
  const brief = agents.briefs.get(live.project.id);
  const busy = (live.lastState ?? a?.state) === "busy";
  const ticket = busy && a?.active ? brief?.tickets[a.active] || a.active : null;
  live.clock = live.fresh ? tickClock(live.clock, a?.active ?? null, a?.active_seconds, Date.now()) : null;
  const seconds = busy && live.clock ? clockSeconds(live.clock, Date.now()) : null;
  live.header.textContent = liveHeader({ busy, ticket, seconds, lastReport: brief?.last_reports[live.cook] ?? null });
}

async function peek() {
  const l = live;
  if (!l || l.peeking) return;
  l.peeking = true;
  try {
    const s = await call<Screen>("agent_peek", { id: l.project.id, cook: l.cook, full: true });
    if (live !== l) return;
    const follow = shouldFollow(l.screen.scrollTop, l.screen.clientHeight, l.screen.scrollHeight) || l.screen.textContent === "Reading the screen…";
    const text = trimBlankTail(s.lines).join("\n");
    if (l.screen.textContent !== text) l.screen.textContent = text;
    if (follow) l.screen.scrollTop = l.screen.scrollHeight;
    if (l.lastState !== null && l.lastState !== s.state) {
      // Started or finished a ticket: pick up what it's on now.
      void freshStatus(l);
      void refreshBrief(l.project.id);
    }
    l.lastState = s.state;
    l.error.textContent = "";
  } catch (e) {
    if (live !== l) return;
    l.error.textContent = `Can't read ${l.cook}'s screen: ${(e as UiError).message}`;
  } finally {
    l.peeking = false;
    if (live === l) paint();
  }
}

function trimBlankTail(lines: string[]): string[] {
  let n = lines.length;
  while (n > 0 && !lines[n - 1].trim()) n--;
  return lines.slice(0, n);
}

/**
 * Off by default; on, a one-line input that types into the agent and presses
 * Enter. Its own notice line (peek errors use the other one) carries a Press
 * Enter button when the Enter after typing failed. One action at a time.
 */
function takeControl(p: Project, cook: string): HTMLElement {
  const toggle = h("input", { type: "checkbox", role: "switch", "aria-label": "Take control" });
  const input = h("input", { class: "live-input", placeholder: `Type a line for ${cook}, then Enter`, "aria-label": `Line to type into ${cook}` });
  const send = h("button", { type: "submit", class: "btn" }, "Send");
  const form = h("form", { class: "live-type", hidden: "" }, input, send);
  const text = h("span", {});
  const press = h("button", { type: "button", class: "btn live-press", hidden: "" }, "Press Enter");
  const note = h("p", { class: "live-note", role: "status" }, text, press);
  let busy = false;
  /** The line whose Enter failed; Press Enter expects its tail on screen. */
  let unsent = "";
  const act = async (work: () => Promise<void>) => {
    if (busy) return;
    busy = true;
    send.disabled = press.disabled = true;
    try {
      await work();
    } finally {
      busy = false;
      send.disabled = press.disabled = false;
      void peek();
    }
  };
  const say = (msg: string, offerEnter: boolean) => {
    text.textContent = msg;
    press.hidden = !offerEnter;
  };
  toggle.addEventListener("change", () => {
    form.hidden = !toggle.checked;
    if (toggle.checked) input.focus();
    else {
      // Off means no way to send anything, a leftover Press Enter included.
      unsent = "";
      say("", false);
    }
  });
  form.addEventListener("submit", (ev) => {
    ev.preventDefault();
    const line = input.value.trim();
    if (!line) return;
    void act(async () => {
      try {
        const t = await call<Typed>("agent_type", { id: p.id, cook, text: line });
        // Typed either way: the line is in the agent's box, so don't offer it again.
        input.value = "";
        unsent = t.sent ? "" : line;
        say(typedNotice(cook, t), !t.sent);
      } catch (e) {
        say(`It didn't type: ${(e as UiError).message}`, false);
      }
    });
  });
  press.addEventListener("click", () =>
    void act(async () => {
      try {
        await call("agent_press", { id: p.id, cook, text: unsent });
        unsent = "";
        say("", false);
      } catch (e) {
        const err = e as UiError;
        // A timed-out press may have landed: don't offer another Enter blind.
        const maybeLanded = err.kind === "timeout";
        if (maybeLanded) unsent = "";
        say(maybeLanded ? `Enter may have gone through (${err.message}). Check the screen.` : `Enter didn't go through: ${err.message}`, !maybeLanded);
      }
    }),
  );
  return h("footer", {}, note, h("label", { class: "switch" }, toggle, h("span", {}, "Take control")), form);
}
