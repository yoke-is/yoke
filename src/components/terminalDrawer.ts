// The terminal drawer: the person's own login shell, in tabs, under the chat. The composer's
// terminal icon opens it. Only this drawer types into a shell or reads what it prints; nothing
// here sends either anywhere else. Fix with Claude gets a tab here too, with Claude Code in the
// shell's place.
import { listen } from "@tauri-apps/api/event";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { ChevronDown, Plus, SquareChevronRight, SquareTerminal, X } from "lucide";
import { call, render, showNotice } from "../app";
import { focusKeyed, h } from "../dom";
import { registerTextSelection } from "../drag/textSelection";
import { plainSentence, plainWords, type Project } from "../logic";
import { isGuestIn } from "../role";
import { afterClose, clampHeight, iconAction, isCommandBlock, pasteFor, startFolder, tabTitle, type Paste } from "../terminalLogic";
import { icon, iconButton } from "./icons";
import { closeRepair, repairTabs, type RepairSession } from "./repairSession";
import type { CodeAction } from "./markdownView";
import { darkNow, THEME_CHANGED } from "../theme";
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
  /** It is Fix with Claude, not a shell: its session, once that is open. */
  repair: { session: RepairSession | null } | null;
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
let listening: Promise<unknown> | null = null;

function listenOnce(): Promise<unknown> {
  listening ??= listen<TermEvent>("terminal://event", (e) => deliver(e.payload));
  return listening;
}

function deliver(e: TermEvent) {
  const tab = drawer.tabs.find((t) => t.id === e.id);
  if (!tab) {
    early.set(e.id, [...(early.get(e.id) ?? []), e]);
    return;
  }
  if (e.kind === "output") {
    tab.lastOutput = Date.now();
    if (!tab.ended) tab.term.write(e.data);
  } else {
    tab.ended = true;
    tab.term.write(`\r\n\x1b[2m${tab.repair ? "Fix with Claude has ended. Close the tab." : "This shell has ended. Close the tab, or open a new one with +."}\x1b[0m\r\n`);
    render();
  }
}

const LIGHT = { background: "#ffffff", foreground: "#15140f", cursor: "#15140f", cursorAccent: "#ffffff", selectionBackground: "#ffe3a3" };
const DARK = { background: "#181715", foreground: "#efece4", cursor: "#efece4", cursorAccent: "#181715", selectionBackground: "#6b5520" };
const termTheme = () => (darkNow() ? DARK : LIGHT);

window.addEventListener(THEME_CHANGED, () => drawer.tabs.forEach((t) => { t.term.options.theme = termTheme(); }));

function newTab(p: Project): Tab {
  const term = new Terminal({
    fontFamily: 'ui-monospace, "SF Mono", Menlo, monospace',
    fontSize: 12.5,
    lineHeight: 1.2,
    cursorBlink: false,
    macOptionIsMeta: true,
    scrollback: 5000,
    theme: termTheme(),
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
  const tab: Tab = { project: p.id, title: tabTitle(p, shells()), folder: startFolder(p), id: null, term, fit, host, mounted: false, ended: false, attach: false, repair: null, writes: Promise.resolve(), lastOutput: 0, started, markStarted };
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

/** For a failure to open Fix with Claude that Yoke has no words for. */
const NOT_OPENED = { from: "Yoke", failed: "Yoke couldn't open Fix with Claude." };

/** Start what `tab` runs, and answer its terminal's id. */
async function open(tab: Tab, cols: number, rows: number): Promise<number> {
  if (!tab.repair) return call<number>("terminal_open", { folder: tab.folder, cols, rows });
  const session = await call<RepairSession>("repair_open", { id: tab.project, terminal: false, cols, rows });
  tab.repair.session = session;
  return session.place === "terminal" ? 0 : session.place.drawer.terminal;
}

/** End what `tab` runs as terminal `id`. */
function endShell(tab: Tab, id: number) {
  if (tab.repair?.session) void closeRepair(tab.repair.session);
  else void call("terminal_close", { id }).catch(() => {});
}

/** Start the tab's shell once its box is on the page and measured, so it starts at its real size. */
async function start(tab: Tab) {
  tab.term.open(tab.host);
  tab.mounted = true;
  tab.fit.fit();
  if (drawer.tabs[drawer.active] === tab) tab.term.focus();
  await listenOnce();
  const [cols, rows] = [tab.term.cols, tab.term.rows];
  try {
    const id = await open(tab, cols, rows);
    if (!drawer.tabs.includes(tab)) {
      early.delete(id);
      endShell(tab, id);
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
    const why = tab.repair ? plainSentence(call, err, NOT_OPENED) : `Couldn't start your shell: ${plainWords(call, err, { from: "Yoke", failed: "something went wrong." })}`;
    tab.term.write(`\x1b[2m${why}\x1b[0m\r\n`);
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
  const tab = newTab(p);
  drawer.tabs.push(tab);
  show(drawer.tabs.length - 1);
  return tab;
}

function closeTab(i: number) {
  const [tab] = drawer.tabs.splice(i, 1);
  tab.markStarted();
  if (tab.id !== null) endShell(tab, tab.id);
  if (tab.repair) repairTabs.delete(tab.project);
  tab.term.dispose();
  drawer.active = afterClose(drawer.tabs.length + 1, drawer.active, i);
  if (drawer.active < 0) drawer.open = false;
  render();
}

/** Fix with Claude for `p`'s agents: its tab, opened unless it is there already. */
export function openRepairTab(p: Project) {
  const there = drawer.tabs.findIndex((t) => t.repair && t.project === p.id);
  if (there >= 0 && !drawer.tabs[there].ended) return show(there);
  if (there >= 0) closeTab(there);
  const tab = newTab(p);
  // No command is ever pasted into it.
  tab.attach = true;
  tab.repair = { session: null };
  tab.title = "Fix with Claude";
  repairTabs.add(p.id);
  drawer.tabs.push(tab);
  show(drawer.tabs.length - 1);
}

/** End `tab`'s session and open a new one in Terminal. */
async function moveToTerminal(tab: Tab) {
  const session = tab.repair?.session;
  if (!session || tab.id === null) return;
  // Ended first: only one is open at a time.
  tab.id = null;
  await closeRepair(session);
  const i = drawer.tabs.indexOf(tab);
  if (i >= 0) closeTab(i);
  try {
    await call("repair_open", { id: tab.project, terminal: true, cols: 0, rows: 0 });
  } catch (e) {
    showNotice(plainSentence(call, e, NOT_OPENED));
  }
}

/** What the drawer says over Fix with Claude; null over a shell. */
function repairBar(tab: Tab): HTMLElement | null {
  if (!tab.repair || tab.ended) return null;
  const move = focusKeyed(h("button", { type: "button", class: "link" }, "Open in Terminal instead"), "repair-terminal");
  move.disabled = tab.id === null;
  move.addEventListener("click", () => void moveToTerminal(tab));
  return h("div", { class: "term-repair" },
    h("span", {}, "If Claude asks whether you trust this folder, choose Yes: Yoke made it for this. Closing Yoke ends this session."), move);
}

/** The tabs as the person's shells: Fix with Claude is no project's shell, so it neither numbers them
 *  nor answers the composer's terminal icon. */
const shells = () => drawer.tabs.map((t) => ({ project: t.repair ? "" : t.project }));

/** What the composer's terminal icon does for project `p`. */
export function toggleTerminal(p: Project) {
  const a = iconAction(drawer.open, shells(), drawer.active, p.id);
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

/** The focus key of the composer's terminal icon, which opens the drawer and gets focus back as it goes. */
const ICON = "terminal-icon";
/** What gets focus as the drawer goes: that icon, or in Threads with no message box, its first filter. */
const HANDS_TO = [ICON, "threads-pick:Unread"];

/** The composer's terminal icon; `project` is whichever the composer writes to. */
export function terminalIcon(project: () => Project | null): HTMLButtonElement {
  const b = iconButton(SquareTerminal, "Terminal", () => {
    const p = project();
    if (p) toggleTerminal(p);
  }, "vc-tool");
  b.setAttribute("aria-pressed", "false");
  return focusKeyed(b, ICON);
}

/** Keep the icon's pressed state true to the drawer, for project `p`. */
export function syncTerminalIcon(b: HTMLElement, p: Project) {
  b.hidden = isGuestIn(p.id);
  b.setAttribute("aria-pressed", String(drawer.open && shells()[drawer.active]?.project === p.id));
}

/** Draw the drawer `px` high. Its height as drawn: the chat column holds it lower when the message
 *  box or the thread above it needs the room. */
function size(el: HTMLElement, px: number): number {
  const want = clampHeight(px, window.innerHeight);
  el.style.height = `${want}px`;
  return Math.round(el.getBoundingClientRect().height) || want;
}

/** Resize from `was`, the height on screen, to `px`. Where nothing moves, because the chat holds the
 *  drawer there, it keeps `picked`, the height to go back to once there is room. */
function resize(el: HTMLElement, px: number, was: number, picked: number) {
  const drawn = size(el, px);
  drawer.height = drawn === was ? picked : drawn;
  size(el, drawer.height);
  sayHeight(el);
}

/** The grip's height for a screen reader, as drawn: read once the drawer is on the page. */
function sayHeight(el: HTMLElement) {
  const now = Math.round(el.getBoundingClientRect().height) || clampHeight(drawer.height, window.innerHeight);
  const range = { now, min: clampHeight(0, window.innerHeight), max: clampHeight(Infinity, window.innerHeight) };
  for (const [k, v] of Object.entries(range)) el.querySelector(".term-grip")!.setAttribute(`aria-value${k}`, String(v));
}

let built: { el: HTMLElement; tabs: HTMLElement; bar: HTMLElement; body: HTMLElement; note: HTMLElement } | null = null;

/** The drawer for the chat of `p`, or null while it is closed. */
export function terminalDrawer(p: Project): HTMLElement | null {
  if (!drawer.open || drawer.active < 0 || isGuestIn(p.id)) return null;
  built ??= build();
  // Each draw moves the drawer into the new chat view, which takes the keyboard away from the
  // shell before the window could note where it was: give it back after.
  const typing = built.body.contains(document.activeElement);
  size(built.el, drawer.height);
  built.note.textContent = drawer.note;
  built.tabs.replaceChildren(
    ...drawer.tabs.map((t, i) => {
      const current = i === drawer.active;
      const pick = h("button", { type: "button", class: "term-tab-name", role: "tab", id: `term-tab-${i}`, "aria-controls": `term-panel-${i}`, "aria-selected": String(current), tabindex: current ? "0" : "-1", title: t.folder || "Home folder" }, t.title, t.ended ? h("span", { class: "term-ended" }, " (ended)") : null);
      focusKeyed(pick, `term-tab:${i}`);
      pick.addEventListener("click", () => show(i));
      return h("div", { class: `term-tab${current ? " on" : ""}`, role: "none" }, pick, focusKeyed(iconButton(X, `Close ${t.title}`, () => {
        // On to the shell shown next, as its button goes.
        drawer.focus = true;
        closeTab(i);
      }, "term-tab-x"), `term-close:${i}`, ...HANDS_TO));
    }),
    focusKeyed(iconButton(Plus, "New terminal tab", () => openNew(p), "term-new"), "term-new"),
  );
  const hosts = drawer.tabs.map((t) => t.host);
  if (hosts.length !== built.body.children.length || hosts.some((x, i) => built!.body.children[i] !== x)) built.body.replaceChildren(...hosts);
  drawer.tabs.forEach((t, i) => {
    t.host.hidden = i !== drawer.active;
    t.host.id = `term-panel-${i}`;
    t.host.setAttribute("role", "tabpanel");
    t.host.setAttribute("aria-labelledby", `term-tab-${i}`);
  });
  const tab = drawer.tabs[drawer.active];
  const bar = repairBar(tab);
  built.bar.replaceChildren(...(bar ? [bar] : []));
  queueMicrotask(() => {
    if (!tab.host.isConnected) return;
    sayHeight(built!.el);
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
  const hide = focusKeyed(iconButton(ChevronDown, "Hide the terminal", () => {
    drawer.open = false;
    render();
  }, "term-hide"), "term-hide", ...HANDS_TO);
  const grip = h("div", { class: "term-grip", role: "separator", "aria-orientation": "horizontal", "aria-label": "Resize the terminal", title: "Resize the terminal", tabindex: "0" });
  const bar = h("div", { class: "term-bar" });
  const body = h("div", { class: "term-body" });
  const head = h("header", { class: "term-head", "data-resize-handle": "" }, icon(SquareTerminal, 14), tabs, h("span", { class: "term-spacer" }), note, hide);
  const el = h("section", { class: "term-drawer", "aria-label": "Terminal" }, grip, head, bar, body);
  // Holding ⌘ here is a shortcut in the shell (⌘C, ⌘V), and the talk key (Fn←, ⌥→) is one too:
  // neither is ever Push to talk.
  el.addEventListener("keydown", (e) => {
    if (e.key === "Meta" || isTalkKey(e)) e.stopPropagation();
  });
  // The bar drags as well as its thin top edge; its buttons keep their own presses.
  const drag = (down: PointerEvent) => {
    if (down.button !== 0 || (down.target as Element).closest("button")) return;
    down.preventDefault();
    const [y0, picked, was] = [down.clientY, drawer.height, size(el, drawer.height)];
    // Captured, so a release outside the window still arrives. Listened for on the window: a
    // render mid-drag moves the drawer, which ends the capture.
    (down.currentTarget as HTMLElement).setPointerCapture?.(down.pointerId);
    document.body.classList.add("resizing-rows");
    const move = (e: PointerEvent) => resize(el, was + (y0 - e.clientY), was, picked);
    const ends = ["pointerup", "pointercancel", "blur"] as const;
    const end = () => {
      window.removeEventListener("pointermove", move);
      for (const t of ends) window.removeEventListener(t, end);
      document.body.classList.remove("resizing-rows");
    };
    window.addEventListener("pointermove", move);
    for (const t of ends) window.addEventListener(t, end);
  };
  grip.addEventListener("pointerdown", drag);
  head.addEventListener("pointerdown", drag);
  grip.addEventListener("keydown", (e) => {
    const step = e.key === "ArrowUp" ? 24 : e.key === "ArrowDown" ? -24 : 0;
    if (!step) return;
    e.preventDefault();
    const was = size(el, drawer.height);
    resize(el, was + step, was, drawer.height);
  });
  // Refit the shown tab whenever the drawer changes size (the window, the grip, the panes).
  new ResizeObserver(() => {
    if (el.isConnected) sayHeight(el);
    const t = drawer.tabs[drawer.active];
    if (t?.mounted && t.host.isConnected) t.fit.fit();
  }).observe(body);
  return { el, tabs, bar, body, note };
}

/** Test hook: forget every tab without asking the backend. */
export function resetTerminalDrawer() {
  for (const t of drawer.tabs) t.term.dispose();
  drawer.tabs = [];
  drawer.active = -1;
  drawer.open = false;
  repairTabs.clear();
  built = null;
  early.clear();
}
