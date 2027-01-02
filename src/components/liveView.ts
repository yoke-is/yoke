// The live view of one agent: its screen (`kitchen peek --full`, every ~2 s)
// under one plain-English line, and a box whose line is typed into the agent
// on Enter; a pasted image goes in as a file path. One element lives across
// renders so the scroll position and a half-typed line survive them.

import { call, refreshProject, render, select, state } from "../app";
import { SquareTerminal, X } from "lucide";
import { iconButton } from "./icons";
import { agents, refreshBrief } from "../agents";
import { enterFailed, typedOutcome, type Typed, agentName, heldTone, clockSeconds, kindOf, liveHeader, shouldFollow, tickClock, type Clock } from "../agentLogic";
import { atTip, leadAgents, prompts, rereadPrompts } from "../agentPrompts";
import { levelName } from "../agentAutonomyLogic";
import { controlContext, withContext } from "../context";
import { blobToBase64 } from "../base64";
import { button, h, keepingFocus } from "../dom";
import { liveOwnerLine, ownerTitle } from "../ownerLogic";
import { markdown } from "./markdownView";
import { isKitchenText } from "../kitchenWords";
import { logLeftOut, type AgentState, type Project, type UiError } from "../logic";
import { macOverChat } from "./macOverChat";
import { callOwner, isGuestIn } from "../role";
import { openAutonomy } from "./dialogs";
import { openSettingsSection } from "../settingsLink";
import { kindIcon } from "./kindIcon";
import { markColor } from "./agentColor";
import { resumeBox } from "./pausedThread";
import { questionsLink } from "./agentQuestions";
import { livePrompts, livePromptsKey } from "./promptCard";
import { withoutStatusLine } from "../previewLogic";
import { attachInTerminal } from "./terminalDrawer";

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
  headerText?: string;
  title: HTMLElement;
  autonomy: HTMLElement;
  /** The agent's own prompts, with a button per option. */
  asks: HTMLElement;
  asksKey: string;
  error: HTMLElement;
  /** Says the box below doesn't resume a paused agents' thread. */
  paused: HTMLElement;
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
/** Brings the open live view's line about the agent's questions up to date. */
let refreshAsks: (() => void) | null = null;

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
  const header = h("div", { class: "live-line" });
  const title = h("span", { class: "live-name" });
  const autonomy = button("", () => {
    // The Concierge's level is the host's own, set in Settings.
    if (autonomy.dataset.settings) return openSettingsSection("Autonomy");
    // A dialog shows only for the selected project, and another Mac's agent may be over this one's chat.
    if (state.selected !== p.id) select(p.id);
    openAutonomy(p.id, cook, who);
  }, "btn live-autonomy");
  const asks = h("div", { class: "live-prompts" });
  const error = h("p", { class: "live-error", role: "status" });
  // The pop-out's own note: each screen read clears `error`, which would wipe it.
  const popNote = h("p", { class: "live-error live-pop-note", role: "status" });
  const paused = h("p", { class: "live-paused", id: "live-paused", hidden: "" });
  const control = typeBox(p, cook, who);
  const el = withContext(
    h(
      "section",
      // Re-renders move this element; only opening slides it in.
      { class: "live-view entering", "aria-label": `Live view of ${who}` },
      h("header", {}, title, autonomy, popOut(p, cook, who, popNote), iconButton(X, "Close the live view", () => { closeLive(); render(); }, "live-close"), header),
      screen,
      asks,
      error,
      popNote,
      paused,
      control,
    ),
    controlContext(`Live view of ${who}'s screen; the box below types into it`, p),
  );
  el.addEventListener("animationend", () => el.classList.remove("entering"), { once: true });
  live = { project: p, cook, el, screen, header, title, autonomy, asks, asksKey: "", error, paused, control, timer: 0, briefTimer: 0, peeking: false, lastState: null, follow: true, top: 0, fresh: false, clock: null };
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
    void rereadPrompts(l.project);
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
  refreshAsks = null;
}

/** The overlay for the current render, or null; closes when its project isn't on screen. Another
 *  Mac's agent is listed in the panel of every project this Mac hosts, so its view stays over the
 *  chat of any of them while that Mac is still one of the person's. */
export function liveOverlay(): HTMLElement | null {
  if (!live) return null;
  const mac = live.project.id;
  const shown = state.selected === mac || !!macOverChat(mac);
  if (!shown || state.view !== "chat" || state.mode.kind !== "view") {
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
  refreshAsks?.();
  const a = agentOf(live);
  const kind = kindOf(a?.backend);
  live.title.className = `live-name ${a ? `${heldTone(a, atTip(live.project, a.name) || leadAgents(live.project).includes(a.name))} mark-${markColor(live.project, a).color}` : "idle mark-gray"}`;
  const shown = agentName(live.project, a ?? { name: live.cook }, agents.aliases[live.project.id]);
  const asksKey = livePromptsKey(live.project, live.cook, shown);
  if (asksKey !== live.asksKey) {
    live.asksKey = asksKey;
    live.asks.replaceChildren(...livePrompts(live.project, live.cook));
    // They take their room from the screen above.
    restoreScroll(live);
    // The screen shows what they ask, so it catches up with them now.
    void peek();
  }
  const opened = live.project;
  const box = resumeBox(state.projects.find((x) => x.id === opened.id) ?? opened);
  live.paused.hidden = !box;
  live.paused.textContent = box ? `Agents' thread paused. Typing here goes to ${shown}'s terminal and doesn't resume it. Write in ${box}.` : "";
  const guest = isGuestIn(live.project.id);
  const owned = liveOwnerLine(a?.owner, live.project.kitchen.host, guest);
  live.title.replaceChildren(kind ? kindIcon(kind) : "", h("b", shown === live.cook ? {} : { title: `Agent name: ${live.cook}` }, shown), owned && a?.owner ? h("span", { class: "live-owner", title: callOwner(ownerTitle(a.owner, guest), live.project.id) }, ` · ${callOwner(owned, live.project.id)}`) : "");
  // A guest isn't told an agent's level. Until this view's own status read is in, the level on
  // hand may be from before its last change. The Concierge has no level of its own to set: it
  // shows the host's, which Settings changes.
  const concierge = a?.role === "sous";
  const level = live.fresh && a && !guest ? a.autonomy : undefined;
  live.autonomy.hidden = !level;
  if (concierge) live.autonomy.dataset.settings = "1";
  else delete live.autonomy.dataset.settings;
  if (level) {
    live.autonomy.textContent = `Autonomy: ${levelName(level.level)}`;
    live.autonomy.title = concierge ? `${shown} goes by your level in Settings. Change it there` : level.inherited ? `From Settings. Give ${shown} a level of its own` : `Set for ${shown}. Change its level`;
  }
  const brief = agents.briefs.get(live.project.id);
  const busy = (live.lastState ?? a?.state) === "busy";
  const ticket = busy && a?.active ? brief?.tickets[a.active] || a.active : null;
  live.clock = live.fresh ? tickClock(live.clock, a?.active ?? null, a?.active_seconds, Date.now()) : null;
  const seconds = busy && live.clock ? clockSeconds(live.clock, Date.now()) : null;
  // Both fields summarize kitchen messages, so use the same Markdown renderer as chat.
  const line = liveHeader({ busy, ticket, seconds, lastReport: brief?.last_reports[live.cook] ?? null }).replace(/[\r\n]+/g, " ");
  if (line !== live.headerText) {
    const header = live.header;
    const next = h("div", {}, ...markdown(line, undefined, undefined, undefined, undefined, live.project.id));
    // Clock updates keep an unchanged link's element and keyboard focus.
    const links = [...header.querySelectorAll<HTMLElement>('a[role="link"]')];
    keepingFocus(() => {
      for (const link of next.querySelectorAll<HTMLElement>('a[role="link"]')) {
        const at = links.findIndex((old) => old.dataset.href === link.dataset.href && old.title === link.title && old.innerHTML === link.innerHTML);
        if (at !== -1) link.replaceWith(links.splice(at, 1)[0]);
      }
      header.replaceChildren(next);
    });
    live.headerText = line;
  }
}

async function peek() {
  const l = live;
  if (!l || l.peeking) return;
  l.peeking = true;
  try {
    const s = await call<Screen>("agent_peek", { id: l.project.id, cook: l.cook, full: true });
    if (live !== l) return;
    const text = withoutStatusLine(s.lines).join("\n");
    if (l.screen.textContent !== text) {
      l.screen.textContent = text;
      // A held agent's screen that changed may ask something else now.
      if (s.state === "blocked" || prompts.open.get(l.project.id)?.some((x) => x.agent === l.cook)) void rereadPrompts(l.project);
    }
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
 * Opens the agent's session in a named terminal tab and closes this overlay after handoff.
 * A guest has no drawer, so no button.
 * The host's core builds the line at the click: kitchen by the path it resolved on the agent's
 * Mac (a shell run by ssh has no ~/.local/bin on its PATH), every word quoted.
 */
function popOut(opened: Project, cook: string, who: string, note: HTMLElement): HTMLElement | string {
  if (isGuestIn(opened.id)) return "";
  let opening = false;
  return iconButton(SquareTerminal, `Open ${who}'s terminal`, () => {
    if (opening) return;
    opening = true;
    const source = live;
    const p = state.projects.find((x) => x.id === opened.id) ?? opened;
    void (async () => {
      let command: string;
      try {
        command = await call<string>("agent_attach_command", { id: p.id, cook });
      } catch (e) {
        note.textContent = `Couldn't open the terminal: ${(e as UiError).message}`;
        opening = false;
        return;
      }
      const r = await attachInTerminal(p, command, who);
      opening = false;
      if (r.ok && live === source) { closeLive(); render(); }
      else if (!r.ok) note.textContent = `Couldn't open the terminal: ${r.why}`;
    })();
  }, "live-close live-popout");
}

/**
 * A one-line box: Enter types the line into the agent and presses Enter. A
 * pasted image is saved where the agent runs and its path goes into the line.
 * Its own notice line (peek errors use the other one) carries a Press Enter
 * button when the Enter after typing failed. One action at a time.
 */
function typeBox(p: Project, cook: string, who: string): HTMLElement {
  const input = h("input", { class: "live-input", "aria-describedby": "live-paused", placeholder: `Type to ${who}, then Enter · paste an image to send it`, "aria-label": `Line to type into ${who}` });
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
        const path = await call<string>("agent_paste_image", { id: p.id, cook, base64: await blobToBase64(file), ext: file.type.slice(6).replace("jpeg", "jpg") });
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
        if (t.detail && isKitchenText(t.detail)) logLeftOut(call, t.kind ?? "failed", t.detail);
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
  // Typing here is no answer to the agent's questions in the chat: while the person has words in the
  // box, one line says where they are, as they stand now, and opens the chat at the oldest.
  const asks = h("p", { class: "live-asks-row", role: "status", hidden: "" });
  const showAsks = () => {
    const st = state.status.get(p.id);
    const a = st && typeof st === "object" && "agents" in st ? st.agents.find((x) => x.name === cook) : undefined;
    // Before the status is read, the Concierge goes by its kitchen name.
    const link = input.value.trim() ? questionsLink(p, a ?? { name: cook, role: cook === "sous" ? "sous" : "" }, "live-asks", closeLive) : null;
    asks.hidden = !link;
    // The same words keep the same link, so a repaint never takes it from under a press or focus.
    if (link && asks.querySelector(".live-asks")?.textContent === link.textContent) return;
    asks.replaceChildren(...(link ? [`${who}'s questions are in the chat, so typing here doesn't answer them: `, link] : []));
  };
  input.addEventListener("input", showAsks);
  refreshAsks = showAsks;
  return h("footer", {}, note, asks, form);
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
