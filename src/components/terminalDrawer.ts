// The terminal drawer: the person's own login shell, in tabs, under the chat. The composer's
// terminal icon opens it. Only this drawer types into a shell or reads what it prints; nothing
// here sends either anywhere else.
import { listen } from "@tauri-apps/api/event";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { ChevronDown, Plus, SquareTerminal, X } from "lucide";
import { call, render, state } from "../app";
import { h } from "../dom";
import type { Project } from "../logic";
import { afterClose, clampHeight, iconAction, startFolder, tabTitle } from "../terminalLogic";
import { TALK_KEY } from "../voice/pushToTalk";
import { icon, iconButton } from "./icons";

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
  /** Keystrokes go to the shell one after another, in the order typed. */
  writes: Promise<unknown>;
}

const drawer = {
  open: false,
  tabs: [] as Tab[],
  active: -1,
  height: 280,
  /** Put the keyboard in the shown tab at the next draw: it was just opened or picked. */
  focus: false,
};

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
    if (!tab.ended) tab.term.write(e.data);
  } else {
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

function newTab(p: Project): Tab {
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
  const tab: Tab = { project: p.id, title: tabTitle(p, drawer.tabs), folder: startFolder(p), id: null, term, fit, host, mounted: false, ended: false, writes: Promise.resolve() };
  term.onData((data) => {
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
    tab.term.write(`\x1b[2mCouldn't start your shell: ${(err as { message?: string }).message ?? String(err)}\x1b[0m\r\n`);
  }
  render();
}

function show(i: number) {
  drawer.active = i;
  drawer.open = true;
  drawer.focus = true;
  render();
}

function openNew(p: Project) {
  drawer.tabs.push(newTab(p));
  show(drawer.tabs.length - 1);
}

function closeTab(i: number) {
  const [tab] = drawer.tabs.splice(i, 1);
  if (tab.id !== null) void call("terminal_close", { id: tab.id }).catch(() => {});
  tab.term.dispose();
  drawer.active = afterClose(drawer.tabs.length + 1, drawer.active, i);
  if (drawer.active < 0) drawer.open = false;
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
  b.hidden = state.role === "guest";
  b.setAttribute("aria-pressed", String(drawer.open && drawer.tabs[drawer.active]?.project === p.id));
}

let built: { el: HTMLElement; tabs: HTMLElement; body: HTMLElement } | null = null;

/** The drawer for the chat of `p`, or null while it is closed. */
export function terminalDrawer(p: Project): HTMLElement | null {
  if (!drawer.open || drawer.active < 0 || state.role === "guest") return null;
  built ??= build();
  // Each draw moves the drawer into the new chat view, which takes the keyboard away from the
  // shell before the window could note where it was: give it back after.
  const typing = built.el.contains(document.activeElement);
  built.el.style.height = `${clampHeight(drawer.height, window.innerHeight)}px`;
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
  const hide = iconButton(ChevronDown, "Hide the terminal", () => {
    drawer.open = false;
    render();
  }, "term-hide");
  const grip = h("div", { class: "term-grip", role: "separator", "aria-orientation": "horizontal", "aria-label": "Resize the terminal", title: "Resize the terminal", tabindex: "0" });
  const body = h("div", { class: "term-body" });
  const el = h("section", { class: "term-drawer", "aria-label": "Terminal" }, grip, h("header", { class: "term-head" }, icon(SquareTerminal, 14), tabs, h("span", { class: "term-spacer" }), hide), body);
  // Holding ⌘ here is a shortcut in the shell (⌘C, ⌘V), never Push to talk.
  el.addEventListener("keydown", (e) => {
    if (e.key === TALK_KEY) e.stopPropagation();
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
  return { el, tabs, body };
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
