import { listen } from "@tauri-apps/api/event";
import { select, selectedProject, setMode, setView, render, state } from "./app";
import type { View } from "./context";
import { h } from "./dom";
import { isRemoteAgent } from "./logic";
import { openDialog } from "./components/dialogs";
import { confirmEmergencyStop } from "./components/emergencyStop";
import { closeX } from "./components/closeX";
import { stop, stopAll } from "./stop";
import { ariaKeys, glyphs, sheetRows, shortcut, shortcutFor, stepProject } from "./shortcutsLogic";

let sheetOpen = false;

function sidebarIds(): string[] {
  return state.projects.filter((p) => !isRemoteAgent(p)).map((p) => p.id);
}

function show(view: View) {
  const p = selectedProject();
  if (!p || (state.role === "guest" && (view === "memory" || view === "deploy"))) return;
  if (state.mode.kind !== "view") state.mode = { kind: "view" };
  setView(view);
}

function focusComposer() {
  if (!selectedProject()) return;
  if (state.mode.kind !== "view" || state.view !== "chat") show("chat");
  document.querySelector<HTMLTextAreaElement>(".composer-wrap textarea")?.focus();
}

/** What each shortcut does: the same thing as clicking its control, and nothing where that
 *  control isn't offered (a guest's missing Settings, Invite while the relay is down). */
const ACTIONS: Record<string, () => void> = {
  settings: () => state.role !== "guest" && setMode({ kind: "settings" }),
  swarms: () => state.role !== "guest" && setMode({ kind: "kitchens" }),
  "previous-project": () => step(-1),
  "next-project": () => step(1),
  chat: () => show("chat"),
  board: () => show("board"),
  memory: () => show("memory"),
  deploy: () => show("deploy"),
  "message-box": focusComposer,
  "new-project": () => state.role !== "guest" && setMode({ kind: "add" }),
  "add-agent": () => {
    const p = selectedProject();
    if (p && state.role !== "guest") openDialog("bots", p.id);
  },
  invite: () => {
    const p = selectedProject();
    if (p && state.role !== "guest" && state.relayUp) openDialog("invite", p.id);
  },
  "emergency-stop": () => {
    if (stop.state && !stop.state.stopped) confirmEmergencyStop(() => void stopAll("button"));
  },
  shortcuts: () => {
    sheetOpen = !sheetOpen;
    render();
  },
};
for (let n = 1; n <= 9; n++) {
  ACTIONS[`project-${n}`] = () => {
    const id = sidebarIds()[n - 1];
    if (id) select(id);
  };
}

function step(by: 1 | -1) {
  const id = stepProject(sidebarIds(), state.selected, by);
  if (id) select(id);
}

/** A key press and the native menu item it also triggers arrive as two events; run the action once. */
let last: { id: string; at: number } | null = null;
function run(id: string) {
  const now = Date.now();
  if (last?.id === id && now - last.at < 400) return;
  last = { id, at: now };
  ACTIONS[id]?.();
}

const editable = (t: EventTarget | null) => t instanceof HTMLElement && (t.isContentEditable || t.matches("input, textarea, select") || !!t.closest(".xterm"));

/** Escape leaves a full-window panel (Settings, Swarms, Add project) once nothing nearer claimed it:
 *  a dialog, a field, the terminal, a menu. */
function closePanel(e: KeyboardEvent): boolean {
  if (sheetOpen) {
    sheetOpen = false;
    render();
    return true;
  }
  if (e.defaultPrevented || editable(e.target) || document.querySelector("[role=dialog], [role=menu]")) return false;
  if (!["settings", "kitchens", "add"].includes(state.mode.kind)) return false;
  setMode({ kind: "view" });
  return true;
}

/** One keyboard map for the window and the native menus; see shortcuts.json. */
export function installShortcuts(): () => void {
  let disposed = false;
  const keydown = (e: KeyboardEvent) => {
    if (e.isComposing) return;
    const s = shortcutFor(e);
    if (!s || s.id === "close-panel") return;
    e.preventDefault();
    e.stopPropagation();
    if (!e.repeat || s.id.endsWith("-project")) run(s.id);
  };
  const escape = (e: KeyboardEvent) => {
    if (shortcutFor(e)?.id === "close-panel" && !e.isComposing && closePanel(e)) e.preventDefault();
  };
  // Capture runs before focused fields, terminal panes and modal key handlers; Escape waits
  // for the bubble so those get it first.
  window.addEventListener("keydown", keydown, true);
  window.addEventListener("keydown", escape);
  const quiet = (error: unknown) => {
    console.error("Menu shortcuts unavailable", error);
    return () => {};
  };
  const unlisten = [listen("open-settings", () => !disposed && run("settings")).catch(quiet), listen<string>("shortcut", (e) => !disposed && run(e.payload)).catch(quiet)];
  return () => {
    if (disposed) return;
    disposed = true;
    window.removeEventListener("keydown", keydown, true);
    window.removeEventListener("keydown", escape);
    for (const u of unlisten) void u.then((remove) => remove());
  };
}

/** Marks a control with its shortcut: a small pill on the right that shows on hover, and the keys
 *  for assistive tech and the tooltip. */
export function withShortcut<T extends HTMLElement>(el: T, id: string): T {
  const s = shortcut(id);
  if (!s) return el;
  const keys = glyphs(s.accel);
  el.setAttribute("aria-keyshortcuts", ariaKeys(s.accel));
  const title = el.getAttribute("title");
  if (title) el.setAttribute("title", `${title} (${keys})`);
  el.append(h("kbd", { class: "kbd-pill", "aria-hidden": "true" }, keys));
  return el;
}

/** ⌘/: every shortcut on one sheet. */
export function shortcutSheet(): HTMLElement | null {
  if (!sheetOpen) return null;
  const close = () => {
    sheetOpen = false;
    render();
  };
  const scrim = h(
    "div",
    { class: "whats-new-scrim" },
    h(
      "div",
      { class: "whats-new shortcut-sheet", role: "dialog", "aria-modal": "true", "aria-label": "Keyboard shortcuts" },
      closeX(close),
      h("h2", {}, "Keyboard shortcuts"),
      ...sheetRows().map(({ group, rows }) =>
        h("section", {}, h("h3", {}, group), h("dl", {}, ...rows.flatMap((r) => [h("dt", {}, r.label), h("dd", {}, h("kbd", { class: "kbd-pill" }, r.keys))]))),
      ),
    ),
  );
  scrim.addEventListener("click", (e) => e.target === scrim && close());
  return scrim;
}
