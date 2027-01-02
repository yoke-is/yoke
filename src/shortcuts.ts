import { appModals } from "./components/modal";
import { listen } from "@tauri-apps/api/event";
import { select, selectedProject, setMode, setView, render, state, type Mode } from "./app";
import type { View } from "./context";
import { h } from "./dom";
import { isRemoteAgent } from "./logic";
import { admittedOwner, featuresIn, guestHere } from "./role";
import { browserGuest } from "./platform";
import { openDialog } from "./components/dialogs";
import { confirmEmergencyStop } from "./components/emergencyStop";
import { closeX } from "./components/closeX";
import { keepInlineSketch } from "./components/inlineSketch";
import { screenshot } from "./components/attachments";
import { closeCommandPalette, openCommandPalette } from "./commandPalette";
import { escapeReport } from "./components/reportProblem";
import { escapeShortClip } from "./components/shortClip";
import { escapeCopyLogs } from "./components/copyLogs";
import { closeSidePanel } from "./components/sidePanel";
import { escapeWhatsNew } from "./components/versionLabel";
import { escapeAccountMenu } from "./components/accountMenu";
import { escapeProfile } from "./profile";
import { focusSettingsSearch } from "./settings";
import { goBack, goForward } from "./nav";
import { stop, stopAll } from "./stop";
import { KEY_TAKEN } from "./voice/pushToTalk";
import { ONE_KEY_CHANGED, oneKeyChoice, oneKeyOn } from "./oneKey";
import { ariaKeys, glyphs, oneKeyFor, sheetRows, shortcut, shortcutFor, stepProject } from "./shortcutsLogic";

let sheetOpen = false;

function sidebarIds(): string[] {
  return state.projects.filter((p) => !isRemoteAgent(p)).map((p) => p.id);
}

function show(view: View): boolean {
  const p = selectedProject();
  if (!p || (view === "memory" && !featuresIn(p.id).memory) || (view === "deploy" && !featuresIn(p.id).deploy)) return false;
  if (state.mode.kind !== "view") state.mode = { kind: "view" };
  setView(view);
  return true;
}

function focusComposer(): boolean {
  if (!selectedProject()) return false;
  // The list of threads has no message box of its own; a thread opened beside it does.
  if (state.mode.kind !== "view" || state.view !== "chat" || !document.querySelector(".composer-wrap")) show("chat");
  document.querySelector<HTMLElement>(".composer-wrap .vc-text")?.focus();
  return true;
}

/** A screenshot into the message box on screen, as its button takes one; ⌘⇧2 reaches it from any app. */
function captureAnywhere(): boolean {
  const p = selectedProject();
  if (!p || guestHere()) return false;
  show("chat");
  void screenshot(p);
  return true;
}

function host(mode: Mode): boolean {
  if (state.role === "guest") return false;
  setMode(mode);
  return true;
}

/** Settings and the sheet replace the command palette: left open, it would cover what they show. */
function replacePalette(): true {
  closeCommandPalette(false);
  return true;
}

function dialog(kind: "bots" | "invite"): boolean {
  const p = selectedProject();
  // Settings and Add project have no toolbar and draw no dialogs.
  if (!p || state.mode.kind === "settings" || state.mode.kind === "add" || (kind === "invite" && !state.relayUp)) return false;
  if (guestHere() && (browserGuest || !admittedOwner(p.id))) return false;
  openDialog(kind, p.id);
  return true;
}

/** What each shortcut does: the same thing as clicking its control. Each says whether it acted;
 *  where the control isn't offered (a guest's missing Settings, Invite while the relay is down)
 *  it does nothing and the key goes on to whatever else wants it. */
const ACTIONS: Record<string, () => boolean> = {
  settings: () => host({ kind: "settings" }) && replacePalette(),
  "settings-search": () => (state.mode.kind === "settings" ? focusSettingsSearch() : ACTIONS.find()),
  // While it is open, ⌘K goes on to the palette, which closes itself.
  find: () => {
    if (state.role === "fresh" || state.setup) return false;
    openCommandPalette();
    return true;
  },
  back: goBack,
  forward: goForward,
  "back-arrow": goBack,
  "previous-project": () => step(-1),
  "next-project": () => step(1),
  // As the Chat tab does: an open sketch closes with its drawing kept.
  chat: () => {
    const shown = show("chat");
    if (shown) keepInlineSketch(state.selected!);
    return shown;
  },
  board: () => show("board"),
  memory: () => show("memory"),
  deploy: () => show("deploy"),
  "message-box": focusComposer,
  "new-project": () => {
    setMode({ kind: "add" });
    return true;
  },
  "add-agent": () => dialog("bots"),
  invite: () => dialog("invite"),
  // The visible Speak mute control owns this shortcut.
  "read-aloud": () => {
    const toggle = document.querySelector<HTMLButtonElement>(".vc-mute:not([hidden])");
    toggle?.click();
    return !!toggle;
  },
  screenshot: captureAnywhere,
  "emergency-stop": () => {
    if (!stop.state || stop.state.stopped) return false;
    confirmEmergencyStop(() => void stopAll("button"));
    return true;
  },
  shortcuts: () => {
    sheetOpen = !sheetOpen;
    if (sheetOpen) replacePalette();
    render();
    return true;
  },
};
for (let n = 1; n <= 9; n++) {
  ACTIONS[`project-${n}`] = () => {
    const id = sidebarIds()[n - 1];
    if (id) select(id);
    return !!id;
  };
}

function step(by: 1 | -1): boolean {
  const id = stepProject(sidebarIds(), state.selected, by);
  if (id) select(id);
  return !!id;
}

/** Steps through where the person has been: behind an open dialog or menu, nothing moves. */
const HISTORY = new Set(["back", "forward", "back-arrow"]);
/** Back or Forward from the mouse or trackpad. */
export const stepHistory = (id: "back" | "forward"): boolean => !shownPopup() && run(id, "key");

/** Holding these steps through the projects at the key-repeat rate. */
const REPEATABLE = new Set(["previous-project", "next-project"]);
/** Shortcuts that still work while a modal is up: Settings and the stop answer to anything, and ⌘/ closes its own sheet. */
const OVER_MODALS = new Set(["settings", "emergency-stop", "shortcuts"]);
const modalOpen = () => appModals('[aria-modal="true"], dialog[open]').length > 0;

/** A key press and the native menu item it also triggers arrive as two events: whichever comes
 *  second within 400 ms is the same press. Two presses from one source always both count. */
let last: { id: string; source: "key" | "menu"; at: number } | null = null;
function run(id: string, source: "key" | "menu"): boolean {
  const now = Date.now();
  if (last && last.id === id && last.source !== source && now - last.at < 400) {
    last = null;
    return true;
  }
  if (modalOpen() && !OVER_MODALS.has(id)) return false;
  // ⌘[ in a drawing orders its shapes, and the menu hears that key too.
  if (source === "menu" && HISTORY.has(id) && (shownPopup() || inDrawing(document.activeElement))) return false;
  const ran = ACTIONS[id]?.() ?? false;
  if (ran) last = { id, source, at: now };
  return ran;
}

const inDrawing = (t: EventTarget | null) => t instanceof Element && !!t.closest(".canvas-host");

const editable = (t: EventTarget | null) => t instanceof HTMLElement && (t.isContentEditable || t.matches("input, textarea, select") || !!t.closest(".xterm"));

/** A dialog or menu on screen. Every chat message keeps a closed menu in its <details>, and some
 *  menus wait with `hidden`; neither is open. The Update ready prompt is a corner notice that can
 *  stay up for hours, so it doesn't count. */
const POPUPS = "[role=dialog]:not(.update-prompt), [role=menu]";
const shownPopup = (target: EventTarget | null = null, popups = POPUPS) =>
  (target instanceof Element && !!target.closest('.canvas-host [role="dialog"], .canvas-host [role="menu"]'))
  || appModals(popups).some((el) => !el.closest("[hidden], details:not([open])"));

/** Whether something on screen may want a plain letter: what has the keyboard (a text box, the
 *  terminal, a list that jumps to what is typed), a dialog, a menu or a question to confirm, or a drawing, whose
 *  tools are letters wherever the keyboard is. */
function takesLetters(e: KeyboardEvent): boolean {
  const at = [e.composedPath()[0] ?? e.target, document.activeElement];
  return at.some((t) => editable(t) || (t instanceof Element && !!t.closest("[role=textbox], [role=searchbox], [role=combobox], [role=listbox]"))) || shownPopup(null, `${POPUPS}, [role=alertdialog]`) || !!document.querySelector(".canvas-host");
}

/** The Escape press that found a dialog or menu up when it began. Its own handler may close it and
 *  redraw before the window hears the key, so by then shownPopup() alone says nothing was. */
let escapeOverPopup: Event | null = null;

/** Escape leaves a full-window panel (Settings, Add project) once nothing nearer claimed it:
 *  a dialog, a field, the terminal, a menu. */
function closePanel(e: KeyboardEvent): boolean {
  // A native modal (the emergency-stop confirmation) cancels itself on Escape; taking the key
  // here would stop that.
  if ((e.target as Element | null)?.closest?.("dialog[open]")) return false;
  // Top layer first: the shortcut sheet can open over the overlays, the report sits above What's new.
  if (sheetOpen) {
    sheetOpen = false;
    render();
    return true;
  }
  if (escapeReport() || escapeCopyLogs() || escapeShortClip() || escapeWhatsNew() || escapeProfile() || escapeAccountMenu()) return true;
  if (e.defaultPrevented || editable(e.target) || shownPopup(e.target) || escapeOverPopup === e) return false;
  // Escape in the drawing surface cancels the current tool or selection.
  if ((e.target as Element | null)?.closest?.(".canvas-panel .canvas-host")) return false;
  if (closeSidePanel()) return true;
  if (!["settings", "add", "inbox", "people"].includes(state.mode.kind)) return false;
  setMode({ kind: "view" });
  return true;
}

/** One keyboard map for the window and the native menus; see shortcuts.json. */
export function installShortcuts(): () => void {
  let disposed = false;
  let held: string | null = null;
  const keydown = (e: KeyboardEvent) => {
    if (e.isComposing) return;
    const s = shortcutFor(e);
    if (s?.id === "close-panel") escapeOverPopup = shownPopup(e.target) ? e : null;
    if (!s || s.id === "close-panel") return;
    // In a field or the terminal, ⌘← moves the caret to the start of the line; behind a dialog or
    // menu, nothing should move.
    if (s.id === "back-arrow" && editable(e.target)) return;
    // A drawing has its own uses for these keys.
    if (HISTORY.has(s.id) && (inDrawing(e.target) || shownPopup(e.target))) return;
    if (s.id === "settings-search") {
      // A sketch has a find of its own, for while the keyboard is in it. Left open, that listens on
      // the window and would take the keyboard from anywhere else, Find included.
      if ((e.target as Element | null)?.closest?.(".canvas-host")) return;
      if (document.querySelector(".canvas-host")) {
        e.stopImmediatePropagation();
        // ⌘ can be the talk key, held for this press: letting go of it mustn't send the draft.
        window.dispatchEvent(new Event(KEY_TAKEN));
      }
      // Outside Settings, ⌘F in a field or the terminal is left to the system.
      if (state.mode.kind !== "settings" && editable(e.target)) return;
    }
    // A held key acts once; its repeats are swallowed only if that first press acted.
    if (e.repeat && !REPEATABLE.has(s.id)) return void (held === s.id && e.preventDefault());
    held = run(s.id, "key") ? s.id : null;
    if (!held) return;
    e.preventDefault();
    e.stopPropagation();
  };
  const oneKey = (e: KeyboardEvent) => {
    if (e.defaultPrevented || e.isComposing || e.repeat || !oneKeyOn()) return;
    const s = oneKeyFor(e);
    if (s && !takesLetters(e) && run(s.id, "key")) e.preventDefault();
  };
  const escape = (e: KeyboardEvent) => {
    if (shortcutFor(e)?.id === "close-panel" && !e.isComposing && closePanel(e)) e.preventDefault();
  };
  // Capture runs before focused fields, terminal panes and modal key handlers; Escape and
  // plain letters wait for the bubble so those get them first.
  window.addEventListener("keydown", keydown, true);
  window.addEventListener("keydown", oneKey);
  window.addEventListener(ONE_KEY_CHANGED, render);
  window.addEventListener("keydown", escape);
  const quiet = (error: unknown) => {
    console.error("Menu shortcuts unavailable", error);
    return () => {};
  };
  const unlisten = [listen("open-settings", () => !disposed && run("settings", "menu")).catch(quiet), listen<string>("shortcut", (e) => !disposed && run(e.payload, "menu")).catch(quiet), listen("capture-anywhere", () => !disposed && run("screenshot", "menu")).catch(quiet)];
  return () => {
    if (disposed) return;
    disposed = true;
    window.removeEventListener("keydown", keydown, true);
    window.removeEventListener("keydown", oneKey);
    window.removeEventListener(ONE_KEY_CHANGED, render);
    window.removeEventListener("keydown", escape);
    for (const u of unlisten) void u.then((remove) => remove());
  };
}

/** Marks a control with its shortcut: a small pill on the right that shows on hover (drawn from
 *  data-shortcut in CSS, so the control's own text and name stay as they were) and the keys for
 *  assistive tech. The web app has no shortcuts, so there the control stays unmarked. */
export function withShortcut<T extends HTMLElement>(el: T, id: string): T {
  const s = shortcut(id);
  if (!s || browserGuest) return el;
  const one = oneKeyOn() ? s.key : undefined;
  el.dataset.shortcut = one ? `${one} or ${glyphs(s.accel)}` : glyphs(s.accel);
  el.setAttribute("aria-keyshortcuts", one ? `${one} ${ariaKeys(s.accel)}` : ariaKeys(s.accel));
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
      oneKeyChoice("sheet"),
      ...sheetRows(oneKeyOn()).map(({ group, rows }) =>
        h("section", {}, h("h3", {}, group), h("dl", {}, ...rows.flatMap((r) => [h("dt", {}, r.label), h("dd", {}, ...r.keys.map((k) => h("kbd", { class: "kbd-pill" }, k)))]))),
      ),
    ),
  );
  scrim.addEventListener("click", (e) => e.target === scrim && close());
  return scrim;
}
