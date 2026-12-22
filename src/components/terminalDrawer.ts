// The terminal drawer: the person's own login shell, in tabs, under the chat. The composer's
// terminal icon opens it. Only this drawer types into a shell or reads what it prints; nothing
// here sends either anywhere else.
import { listen } from "@tauri-apps/api/event";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { ChevronDown, Plus, SquareChevronRight, SquareTerminal, X } from "lucide";
import { call, render } from "../app";
import { carry, type Carried } from "../carry";
import { h } from "../dom";
import { registerTextSelection } from "../drag/textSelection";
import { plainWords, type Project } from "../logic";
import { isGuestIn } from "../role";
import { afterClose, clampHeight, iconAction, isCommandBlock, pasteFor, startFolder, tabTitle, type Paste } from "../terminalLogic";
import { icon, iconButton } from "./icons";
import type { CodeAction } from "./markdownView";
import { isTalkKey } from "../voice/talkKey";

type TermEvent = { kind: "output"; id: number; data: string } | { kind: "exit"; id: number; code: number | null };

interface Tab {
  project: string;
  title: string;
  folder: string;
  /** The shell's session, once it has started. */
  id: number | null;
  term: Terminal;
  fit: FitAddon;
  host: HTMLElement;
  mounted: boolean;
  ended: boolean;
  /** It was given an agent's attach line: once run, it shows that agent, not a shell, so no
   *  later paste goes in. */
  attach: boolean;
  /** Keystrokes go to the shell one after another, in the order typed. */
  writes: Promise<unknown>;
  /** When the shell last printed, and settles once its session is known (or failed). */
  lastOutput: number;
  started: Promise<void>;
  markStarted: () => void;
}

const drawer = {
  open: false,
  tabs: [] as Tab[],
  active: -1,
  height: 280,
  /** Put the keyboard in the shown tab at the next draw: it was just opened or picked. */
  focus: false,
  /** What the last Run in terminal did, until the person types or moves on. */
  note: "",
};

function setNote(note: string) {
  if (drawer.note === note) return;
  drawer.note = note;
  render();
}

/** Output for a session the drawer hasn't been told about yet (it starts printing at once). */
const early = new Map<number, TermEvent[]>();
const EARLY_MOST = 200;
let listening: Promise<unknown> | null = null;

function listenOnce(): Promise<unknown> {
  listening ??= listen<TermEvent>("terminal://event", (e) => deliver(e.payload));
  return listening;
}

function deliver(e: TermEvent) {
  const tab = drawer.tabs.find((t) => t.id === e.id);
  if (!tab) {
    // A shell kept for a project closed to whoever is signed in prints to no tab: keep its latest only.
    early.set(e.id, [...(early.get(e.id) ?? []), e].slice(-EARLY_MOST));
    return;
  }
  if (e.kind === "output") {
    tab.lastOutput = Date.now();
    if (!tab.ended) tab.term.write(e.data);
  } else {
    // Told once: the answer after a reload can say so before the event does.
    if (tab.ended) return;
    tab.ended = true;
    tab.term.write("\r\n\x1b[2mThis shell has ended. Close the tab, or open a new one with +.\x1b[0m\r\n");
    render();
  }
}

const THEME = {
  background: "#ffffff",
  foreground: "#15140f",
  cursor: "#15140f",
  cursorAccent: "#ffffff",
  selectionBackground: "#ffe3a3",
};

function newTab(project: string, title: string, folder: string): Tab {
  const term = new Terminal({
    fontFamily: 'ui-monospace, "SF Mono", Menlo, monospace',
    fontSize: 12.5,
    lineHeight: 1.2,
    cursorBlink: false,
    macOptionIsMeta: true,
    scrollback: 5000,
    theme: THEME,
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  const host = h("div", { class: "term-host" });
  registerTextSelection(host, () => term.getSelection());
  term.attachCustomKeyEventHandler((e) => {
    if (e.type !== "keydown" || !e.metaKey || e.altKey || e.key.toLowerCase() !== "c" || !term.hasSelection()) return true;
    e.preventDefault();
    e.stopPropagation();
    try {
      void navigator.clipboard.writeText(term.getSelection()).catch(() => setNote("Copy failed. Select the text and try again."));
    } catch {
      setNote("Copy failed. Select the text and try again.");
    }
    return false;
  });
  let markStarted = () => {};
  const started = new Promise<void>((r) => (markStarted = r));
  const tab: Tab = { project, title, folder, id: null, term, fit, host, mounted: false, ended: false, attach: false, writes: Promise.resolve(), lastOutput: 0, started, markStarted };
  term.onData((data) => {
    if (drawer.note) setNote("");
    if (tab.id === null || tab.ended) return;
    const id = tab.id;
    tab.writes = tab.writes.then(() => call("terminal_write", { id, data })).catch((err) => console.error("terminal write", err));
  });
  term.onResize(({ cols, rows }) => {
    if (tab.id !== null && !tab.ended) void call("terminal_resize", { id: tab.id, cols, rows }).catch(() => {});
  });
  return tab;
}

/** Start the tab's shell once its box is on the page and measured, so it starts at its real size. */
async function start(tab: Tab) {
  tab.term.open(tab.host);
  tab.mounted = true;
  tab.fit.fit();
  if (drawer.tabs[drawer.active] === tab) tab.term.focus();
  await listenOnce();
  if (tab.id !== null) {
    // A shell this window had before it reloaded: what it printed is already written to it.
    void call("terminal_resize", { id: tab.id, cols: tab.term.cols, rows: tab.term.rows }).catch(() => {});
    tab.markStarted();
    render();
    return;
  }
  const [cols, rows] = [tab.term.cols, tab.term.rows];
  try {
    const id = await call<number>("terminal_open", { folder: tab.folder, cols, rows });
    if (!drawer.tabs.includes(tab)) {
      early.delete(id);
      void call("terminal_close", { id });
      return;
    }
    tab.id = id;
    for (const e of early.get(id) ?? []) deliver(e);
    early.delete(id);
    // Resized while the shell was starting: it gets the size it is drawn at.
    if (tab.term.cols !== cols || tab.term.rows !== rows) void call("terminal_resize", { id, cols: tab.term.cols, rows: tab.term.rows }).catch(() => {});
  } catch (err) {
    if (!drawer.tabs.includes(tab)) return;
    tab.ended = true;
    tab.term.write(`\x1b[2mCouldn't start your shell: ${plainWords(call, err, { from: "Yoke", failed: "something went wrong." })}\x1b[0m\r\n`);
  } finally {
    tab.markStarted();
  }
  render();
}

function show(i: number) {
  drawer.note = "";
  drawer.active = i;
  drawer.open = true;
  drawer.focus = true;
  render();
}

function openNew(p: Project): Tab {
  const tab = newTab(p.id, tabTitle(p, drawer.tabs), startFolder(p));
  drawer.tabs.push(tab);
  show(drawer.tabs.length - 1);
  return tab;
}

function closeTab(i: number) {
  const [tab] = drawer.tabs.splice(i, 1);
  tab.markStarted();
  if (tab.id !== null) void call("terminal_close", { id: tab.id }).catch(() => {});
  tab.term.dispose();
  drawer.active = afterClose(drawer.tabs.length + 1, drawer.active, i);
  if (drawer.active < 0) drawer.open = false;
  render();
}

// Open shells go across a reload: the core keeps them running, and each tab is taken up again, in
// its own project, with what it printed last.
carry("terminal", () => drawer.tabs.filter((t) => t.id !== null && !t.ended).map((t) => ({ project: t.project, place: "terminal", key: String(t.id), text: JSON.stringify({ title: t.title, attach: t.attach }) })), (items) => void takeUp(items));

async function takeUp(items: Carried[]) {
  await listenOnce();
  let open: { id: number; folder: string; seen: string; ended?: boolean }[] = [];
  try {
    open = await call("terminal_still_open");
  } catch {
    return;
  }
  // What each printed before this answer is in its `seen`, so its early output is never replayed;
  // an early word that it ended is kept, since the answer may predate it.
  const exited = new Set<number>();
  for (const o of open) {
    if (early.get(o.id)?.some((e) => e.kind === "exit")) exited.add(o.id);
    early.delete(o.id);
  }
  for (const c of items) {
    const o = open.find((x) => String(x.id) === c.key);
    if (!o || !c.project || drawer.tabs.some((t) => t.id === o.id)) continue;
    const kept = JSON.parse(c.text) as { title: string; attach: boolean };
    const tab = newTab(c.project, kept.title, o.folder);
    tab.id = o.id;
    tab.attach = kept.attach;
    // Written now, before anything it prints next, which goes straight to the tab.
    tab.term.write(o.seen);
    drawer.tabs.push(tab);
    if (o.ended || exited.has(o.id)) deliver({ kind: "exit", id: o.id, code: null });
    if (drawer.active < 0) drawer.active = drawer.tabs.length - 1;
  }
  render();
}

/** What the composer's terminal icon does for project `p`. */
export function toggleTerminal(p: Project) {
  const a = iconAction(drawer.open, drawer.tabs, drawer.active, p.id);
  if (a.kind === "hide") {
    drawer.open = false;
    render();
  } else if (a.kind === "show") show(a.tab);
  else openNew(p);
}

/** How long a new shell may take to show its prompt before a paste goes in anyway. */
export const PROMPT_WAIT_MS = 3000;
const QUIET_MS = 300;

/** Until the shell is at its prompt: it has turned on bracketed paste, or printed and gone quiet. */
async function atPrompt(tab: Tab) {
  const until = Date.now() + PROMPT_WAIT_MS;
  // A tab that never got on screen never starts: the one deadline covers that wait too.
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([tab.started, new Promise((r) => (timer = setTimeout(r, PROMPT_WAIT_MS)))]);
  clearTimeout(timer);
  while (Date.now() < until && !tab.ended && drawer.tabs.includes(tab)) {
    if (tab.term.modes.bracketedPasteMode) return;
    if (tab.lastOutput && Date.now() - tab.lastOutput >= QUIET_MS) return;
    await new Promise((r) => setTimeout(r, 50));
  }
}

/**
 * Put a code block's command at the prompt in `p`'s terminal, opening one if it has none, and
 * leave the keyboard there. Nothing presses Enter: the person runs it, or doesn't.
 */
export async function runInTerminal(p: Project, block: string): Promise<Paste> {
  // A second click while the first waits for the prompt would paste the command twice.
  if (running.has(p.id)) return { ok: false, why: "Already pasting." };
  running.add(p.id);
  try {
    return await paste(p, block);
  } finally {
    running.delete(p.id);
  }
}
const running = new Set<string>();

/** Run only the host-built attach line in a fresh tab; code blocks remain paste-only. */
export async function attachInTerminal(p: Project, command: string, name: string): Promise<Paste> {
  if (!command.trim() || /[\p{Cc}\p{Cf}]/u.test(command)) return { ok: false, why: "The attach command must be one line without control characters." };
  if (running.has(p.id)) return { ok: false, why: "Already opening the terminal." };
  running.add(p.id);
  try {
    return await paste(p, command, name);
  } finally {
    running.delete(p.id);
  }
}

/**
 * A command block (no `agent`) is pasted into the project's plain shell for the person to run. An
 * agent's attach line (`agent` names the tab) gets a new tab of its own and is run there.
 */
async function paste(p: Project, block: string, agent?: string): Promise<Paste> {
  const attach = agent !== undefined;
  const live = (t: Tab | undefined) => t && t.project === p.id && !t.ended && !t.attach;
  const shown = drawer.tabs[drawer.active];
  const tab = attach ? undefined : live(shown) ? shown! : drawer.tabs.filter((t) => live(t)).pop();
  if (tab) show(drawer.tabs.indexOf(tab));
  const target = tab ?? openNew(p);
  target.attach ||= attach;

  await atPrompt(target);
  const i = drawer.tabs.indexOf(target);
  if (target.id === null || target.ended || i < 0) {
    const why = "The terminal isn't running. Open it and try again.";
    if (attach && i >= 0) closeTab(i);
    setNote(`Not pasted. ${why}`);
    return { ok: false, why };
  }
  const plan = pasteFor(block, target.term.modes.bracketedPasteMode);
  if (!plan.ok && attach) {
    closeTab(i);
    setNote(`Couldn't attach: ${plan.why}`);
    return plan;
  }
  // The person may have picked another tab meanwhile: the command goes where they can see it.
  if (plan.ok && (drawer.active !== i || !drawer.open)) show(i);
  if (plan.ok) {
    if (attach) {
      try {
        await target.writes;
        await call("terminal_write", { id: target.id, data: plan.text + "\r" });
      } catch {
        const why = "Couldn't attach to the agent. Try again.";
        const failed = drawer.tabs.indexOf(target);
        if (failed >= 0) closeTab(failed);
        setNote(why);
        return { ok: false, why };
      }
    } else target.term.paste(plan.text);
    if (attach) { target.title = agent; render(); }
    target.term.focus();
  }
  if (!plan.ok) setNote(`Not pasted. ${plan.why}`);
  else setNote(attach ? "" : "Pasted. Press Return to run it.");
  return plan;
}

/** Run in terminal for `p`'s command blocks; none in a guest's window, which has no terminal. */
export function runAction(p: Project): CodeAction | undefined {
  if (isGuestIn(p.id)) return undefined;
  return (code, lang) => (isCommandBlock(lang) ? runButton(p, code) : null);
}

/** The button after a command block's copy button. What it did shows in the drawer. */
export function runButton(p: Project, block: string): HTMLButtonElement {
  const label = "Run in terminal (pastes it; you press Return)";
  const b = h("button", { type: "button", class: "copy code-copy code-run", "aria-label": label, "data-tip": "Run in terminal" }, icon(SquareChevronRight, 12));
  b.addEventListener("click", (e) => {
    e.stopPropagation();
    void runInTerminal(p, block);
  });
  return b;
}

/** The composer's terminal icon; `project` is whichever the composer writes to. */
export function terminalIcon(project: () => Project | null): HTMLButtonElement {
  const b = iconButton(SquareTerminal, "Terminal", () => {
    const p = project();
    if (p) toggleTerminal(p);
  }, "vc-tool");
  b.setAttribute("aria-pressed", "false");
  return b;
}

/** Keep the icon's pressed state true to the drawer, for project `p`. */
export function syncTerminalIcon(b: HTMLElement, p: Project) {
  b.hidden = isGuestIn(p.id);
  b.setAttribute("aria-pressed", String(drawer.open && drawer.tabs[drawer.active]?.project === p.id));
}

let built: { el: HTMLElement; tabs: HTMLElement; body: HTMLElement; note: HTMLElement } | null = null;

/** The drawer for the chat of `p`, or null while it is closed. */
export function terminalDrawer(p: Project): HTMLElement | null {
  if (!drawer.open || drawer.active < 0 || isGuestIn(p.id)) return null;
  built ??= build();
  // Each draw moves the drawer into the new chat view, which takes the keyboard away from the
  // shell before the window could note where it was: give it back after.
  const typing = built.el.contains(document.activeElement);
  built.el.style.height = `${clampHeight(drawer.height, window.innerHeight)}px`;
  built.note.textContent = drawer.note;
  built.tabs.replaceChildren(
    ...drawer.tabs.map((t, i) => {
      const current = i === drawer.active;
      const pick = h("button", { type: "button", class: "term-tab-name", role: "tab", "aria-selected": String(current), title: t.folder || "Home folder" }, t.title, t.ended ? h("span", { class: "term-ended" }, " (ended)") : null);
      pick.addEventListener("click", () => show(i));
      return h("div", { class: `term-tab${current ? " on" : ""}` }, pick, iconButton(X, `Close ${t.title}`, () => closeTab(i), "term-tab-x"));
    }),
    iconButton(Plus, "New terminal tab", () => openNew(p), "term-new"),
  );
  const hosts = drawer.tabs.map((t) => t.host);
  if (hosts.length !== built.body.children.length || hosts.some((x, i) => built!.body.children[i] !== x)) built.body.replaceChildren(...hosts);
  drawer.tabs.forEach((t, i) => (t.host.hidden = i !== drawer.active));
  const tab = drawer.tabs[drawer.active];
  queueMicrotask(() => {
    if (!tab.host.isConnected) return;
    if (!tab.mounted) void start(tab);
    else tab.fit.fit();
    if (drawer.focus || typing) tab.term.focus();
    drawer.focus = false;
  });
  return built.el;
}

function build() {
  const tabs = h("div", { class: "term-tabs", role: "tablist", "aria-label": "Terminal tabs" });
  const note = h("span", { class: "term-note", role: "status" });
  const hide = iconButton(ChevronDown, "Hide the terminal", () => {
    drawer.open = false;
    render();
  }, "term-hide");
  const grip = h("div", { class: "term-grip", role: "separator", "aria-orientation": "horizontal", "aria-label": "Resize the terminal", title: "Resize the terminal", tabindex: "0" });
  const body = h("div", { class: "term-body" });
  const el = h("section", { class: "term-drawer", "aria-label": "Terminal" }, grip, h("header", { class: "term-head" }, icon(SquareTerminal, 14), tabs, h("span", { class: "term-spacer" }), note, hide), body);
  // Holding ⌘ here is a shortcut in the shell (⌘C, ⌘V), and the talk key (Fn←, ⌥→) is one too:
  // neither is ever Push to talk.
  el.addEventListener("keydown", (e) => {
    if (e.key === "Meta" || isTalkKey(e)) e.stopPropagation();
  });
  grip.addEventListener("pointerdown", (down) => {
    if (down.button !== 0) return;
    down.preventDefault();
    const [y0, h0] = [down.clientY, el.getBoundingClientRect().height];
    grip.setPointerCapture?.(down.pointerId);
    document.body.classList.add("resizing-rows");
    const move = (e: PointerEvent) => {
      drawer.height = clampHeight(h0 + (y0 - e.clientY), window.innerHeight);
      el.style.height = `${drawer.height}px`;
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      document.body.classList.remove("resizing-rows");
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  });
  grip.addEventListener("keydown", (e) => {
    const step = e.key === "ArrowUp" ? 24 : e.key === "ArrowDown" ? -24 : 0;
    if (!step) return;
    e.preventDefault();
    drawer.height = clampHeight(drawer.height + step, window.innerHeight);
    el.style.height = `${drawer.height}px`;
  });
  // Refit the shown tab whenever the drawer changes size (the window, the grip, the panes).
  new ResizeObserver(() => {
    const t = drawer.tabs[drawer.active];
    if (t?.mounted && t.host.isConnected) t.fit.fit();
  }).observe(body);
  return { el, tabs, body, note };
}

/** Test hook: forget every tab without asking the backend. */
export function resetTerminalDrawer() {
  for (const t of drawer.tabs) t.term.dispose();
  drawer.tabs = [];
  drawer.active = -1;
  drawer.open = false;
  built = null;
  early.clear();
}
