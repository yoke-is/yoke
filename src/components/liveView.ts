// The live view of one agent: its screen (`kitchen peek --full`, every ~2 s)
// under one plain-English line, and a box whose line is typed into the agent
// on Enter; a pasted image goes in as a file path. One element lives across
// renders so the scroll position and a half-typed line survive them.

import { call, refreshProject, render, state } from "../app";
import { SquareTerminal, X } from "lucide";
import { iconButton } from "./icons";
import { agents, refreshBrief } from "../agents";
import { enterFailed, typedOutcome, type Typed, agentName, agentTone, clockSeconds, kindOf, liveHeader, shouldFollow, tickClock, type Clock } from "../agentLogic";
import { controlContext, withContext } from "../context";
import { h } from "../dom";
import type { AgentState, Project, UiError } from "../logic";
import { kindIcon } from "./kindIcon";
import { markColor } from "./agentColor";
import { withoutStatusLine } from "../previewLogic";
import { attachCommand } from "../terminalLogic";
import { runInTerminal } from "./terminalDrawer";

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
  /** Stay at the end of the screen: true until the reader scrolls up. */
  follow: boolean;
  /** Where the reader left the screen, put back after a render moves it. */
  top: number;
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
  const st = state.status.get(p.id);
  const who = agentName(p, (st && typeof st === "object" && "agents" in st && st.agents.find((a) => a.name === cook)) || { name: cook }, agents.aliases[p.id]);
  const screen = h("pre", { class: "screen", "aria-label": `${who}'s screen`, tabindex: "0" });
  screen.addEventListener("scroll", () => {
    // A render detaches the screen, and the browser resets a detached box's scroll.
    if (!live || live.screen !== screen || !screen.isConnected) return;
    live.top = screen.scrollTop;
    live.follow = shouldFollow(screen.scrollTop, screen.clientHeight, screen.scrollHeight);
  });
  screen.textContent = "Reading the screen…";
  const header = h("p", { class: "live-line" });
  const title = h("span", { class: "live-name" });
  const error = h("p", { class: "live-error", role: "status" });
  // The pop-out's own note: each screen read clears `error`, which would wipe it.
  const popNote = h("p", { class: "live-error live-pop-note", role: "status" });
  const control = typeBox(p, cook, who);
  const el = withContext(
    h(
      "section",
      // Re-renders move this element; only opening slides it in.
      { class: "live-view entering", "aria-label": `Live view of ${who}` },
      h("header", {}, title, popOut(p, cook, who, popNote), iconButton(X, "Close the live view", () => { closeLive(); render(); }, "live-close"), header),
      screen,
      error,
      popNote,
      control,
    ),
    controlContext(`Live view of ${who}'s screen; the box below types into it`, p),
  );
  el.addEventListener("animationend", () => el.classList.remove("entering"), { once: true });
  live = { project: p, cook, el, screen, header, title, error, control, timer: 0, briefTimer: 0, peeking: false, lastState: null, follow: true, top: 0, fresh: false, clock: null };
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

// Escape closes the panel. In its typing box the first Escape only leaves the box, keeping a
// half-typed line; nothing is ever sent to the agent's terminal. A field elsewhere keeps its own.
document.addEventListener("keydown", (ev) => {
  if (ev.key !== "Escape" || !live || ev.defaultPrevented) return;
  const t = ev.target instanceof HTMLElement ? ev.target : null;
  const field = t?.matches("input, textarea, select, [contenteditable]");
  if (field && !live.el.contains(t)) return;
  ev.preventDefault();
  if (field) t!.blur();
  else {
    closeLive();
    render();
  }
});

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
  const l = live;
  queueMicrotask(() => restoreScroll(l));
  return live.el;
}

function restoreScroll(l: Live) {
  if (live === l) l.screen.scrollTop = l.follow ? l.screen.scrollHeight : l.top;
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
  live.title.className = `live-name ${a ? `${agentTone(a)} mark-${markColor(live.project.id, a).color}` : "idle mark-gray"}`;
  const shown = agentName(live.project, a ?? { name: live.cook }, agents.aliases[live.project.id]);
  live.title.replaceChildren(kind ? kindIcon(kind) : "", h("b", shown === live.cook ? {} : { title: `kitchen name: ${live.cook}` }, shown));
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
    const text = withoutStatusLine(s.lines).join("\n");
    if (l.screen.textContent !== text) l.screen.textContent = text;
    restoreScroll(l);
    if (l.lastState !== null && l.lastState !== s.state) {
      // Started or finished a ticket: pick up what it's on now.
      void freshStatus(l);
      void refreshBrief(l.project.id);
    }
    l.lastState = s.state;
    l.error.textContent = "";
  } catch (e) {
    if (live !== l) return;
    l.error.textContent = `Can't read ${l.title.textContent || l.cook}'s screen: ${(e as UiError).message}`;
  } finally {
    l.peeking = false;
    if (live === l) paint();
  }
}

/**
 * Opens the agent's real terminal in the person's own terminal drawer: puts `kitchen attach`
 * for it at the prompt, and the person presses Return. A guest has no drawer, so no button.
 * The command is made at the click, from the project as Yoke knows it then: its kitchen may
 * have been found since the view opened.
 */
function popOut(opened: Project, cook: string, who: string, note: HTMLElement): HTMLElement | string {
  if (state.role === "guest") return "";
  return iconButton(SquareTerminal, `Open ${who}'s terminal (pastes kitchen attach in your terminal; you press Return)`, () => {
    const p = state.projects.find((x) => x.id === opened.id) ?? opened;
    const command = attachCommand(p, cook);
    if (!command) {
      note.textContent = p.kitchen.name
        ? "Couldn't open the terminal: this agent's or Mac's name has characters Yoke won't paste into a shell."
        : "Couldn't open the terminal: Yoke hasn't found this project's kitchen yet. Try again in a moment.";
      return;
    }
    void runInTerminal(p, command).then((r) => {
      note.textContent = r.ok ? "" : `Couldn't open the terminal: ${r.why}`;
    });
  }, "live-close live-popout");
}

/**
 * A one-line box: Enter types the line into the agent and presses Enter. A
 * pasted image is saved where the agent runs and its path goes into the line.
 * Its own notice line (peek errors use the other one) carries a Press Enter
 * button when the Enter after typing failed. One action at a time.
 */
function typeBox(p: Project, cook: string, who: string): HTMLElement {
  const input = h("input", { class: "live-input", placeholder: `Type to ${who}, then Enter · paste an image to send it`, "aria-label": `Line to type into ${who}` });
  const send = h("button", { type: "submit", class: "btn" }, "Send");
  const form = h("form", { class: "live-type" }, input, send);
  const text = h("span", {});
  const press = h("button", { type: "button", class: "btn live-press", hidden: "" }, "Press Enter");
  const note = h("p", { class: "live-note", role: "status" }, text, press);
  let busy = false;
  /** The line whose Enter failed; Press Enter expects its tail on screen. */
  let unsent = "";
  /** Why its Enter failed, shown again once a later notice is done. */
  let unsentWhy = "";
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
  /** Show `msg`, else the pending line's reason; Press Enter stays while a line is pending. */
  const say = (msg?: string) => {
    text.textContent = msg ?? (unsent ? unsentWhy : "");
    press.hidden = !unsent;
  };
  const pend = (line: string, why: string) => {
    unsent = line;
    unsentWhy = why;
    say(why);
  };
  input.addEventListener("paste", (ev) => {
    const file = [...(ev.clipboardData?.files ?? [])].find((f) => f.type.startsWith("image/"));
    if (!file) return;
    ev.preventDefault();
    if (busy) return say("Still sending: paste the image again in a moment.");
    void act(async () => {
      say("Saving the image…");
      try {
        const path = await call<string>("agent_paste_image", { id: p.id, cook, base64: await base64Of(file), ext: file.type.slice(6).replace("jpeg", "jpg") });
        insertAtCaret(input, path);
        say();
      } catch (e) {
        say(`Couldn't paste the image: ${(e as UiError).message}`);
      }
    });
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
        const o = typedOutcome(who, t);
        pend(o.retry ? line : "", o.text);
      } catch (e) {
        say(`It didn't type: ${(e as UiError).message}`);
      }
    });
  });
  press.addEventListener("click", () =>
    void act(async () => {
      try {
        await call("agent_press", { id: p.id, cook, text: unsent });
        pend("", "");
      } catch (e) {
        const err = e as UiError;
        const o = enterFailed(err.kind, err.message);
        pend(o.retry ? unsent : "", o.text);
      }
    }),
  );
  return h("footer", {}, note, form);
}

async function base64Of(file: Blob): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** Put `text` at the caret, with a space on each side where it meets other words. */
function insertAtCaret(input: HTMLInputElement, text: string) {
  const v = input.value;
  const at = input.selectionStart ?? v.length;
  const end = input.selectionEnd ?? at;
  const before = v.slice(0, at);
  const piece = `${before && !before.endsWith(" ") ? " " : ""}${text} `;
  input.value = before + piece + v.slice(end).replace(/^ /, "");
  input.setSelectionRange(at + piece.length, at + piece.length);
  input.focus();
}
