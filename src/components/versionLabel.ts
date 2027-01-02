// Yoke's version and updates, as the sidebar's account menu shows them: this version's notes, a check for an
// update, and "Update now" once one is ready, there and in a prompt in the window. Unless Settings
// turns it off, the backend checks soon after launch, about hourly and after a wake.
import { safeUpdateMoment, type UpdateSafety } from "../updateSafetyLogic";
import { listen } from "@tauri-apps/api/event";
import { call, render, showNotice } from "../app";
import { failed } from "../called";
import { button, h } from "../dom";
import { closeDemo, releaseNotes } from "./releaseNotes";
import { closeX } from "./closeX";
import { link } from "./markdownView";
import { reviewAutonomyAfterUpdate } from "./autonomyReview";
import { Check } from "lucide";
import { icon } from "./icons";
import { menuFocusKey } from "./menuFocus";
import { askingName } from "./joinName";
import { afterCheck, promptFor, startCheck, updateNote, type Outcome, type UpdateState } from "../updateLogic";

const CONTRIBUTORS_URL = "https://yoke.is/contributors";

type WhatsNew = { version: string; notes: string };
const updates = { version: "", state: { phase: "idle" } as UpdateState, dismissed: null as string | null, whatsNew: null as WhatsNew | null };

/** Test builds restart from the prompt by themselves, this long after it appears. */
let schedule: { e2e_restart_ms: number | null } = { e2e_restart_ms: null };
let e2eArmed: string | null = null;
export const AUTO_RESTART_KEY = "yoke.update.auto-restart";
let automatic = false;
let lastActivity = Date.now();
/** The look for What's new at launch is over, whatever it found. */
let looked = false;
let watch: AbortController | null = null;
let timer: ReturnType<typeof setInterval> | undefined;
let unlistenReady: (() => void) | null = null;
const unavailable: UpdateSafety = { draft: true, recording: true, dialog: true, replying: true, editing: true, focused: false };
let readSafety: () => UpdateSafety = () => unavailable;
/** Install updates automatically: restart into a ready update once agents are at a good stopping point. */
function setAutomatic(on: boolean) {
  automatic = on;
  lastActivity = Date.now();
  try { localStorage.setItem(AUTO_RESTART_KEY, String(on)); } catch { /* Keep the choice for this launch if storage is unavailable. */ }
}
function readPreference() {
  try { automatic = localStorage.getItem(AUTO_RESTART_KEY) === "true"; } catch { automatic = false; }
}
function maybeRestart() {
  if (!automatic || !promptFor(updates.state, null)) return;
  if (safeUpdateMoment(readSafety(), Date.now() - lastActivity)) void restartToUpdate();
}
/** Tear down this window's update watcher (also used by isolated UI tests). */
export function stopUpdates() {
  watch?.abort(); watch = null;
  clearInterval(timer); timer = undefined;
  unlistenReady?.(); unlistenReady = null;
  looked = false;
}


const message = (e: unknown) => (e && typeof e === "object" && "message" in e ? String((e as { message: unknown }).message) : String(e));

async function checkForUpdate() {
  const start = startCheck(updates.state);
  if (!start) return;
  updates.state = start;
  render();
  let outcome: Outcome;
  try {
    outcome = await call<Outcome>("update_check");
  } catch (e) {
    outcome = { kind: "error", message: message(e) };
  }
  if (outcome.kind === "error") failed("update_failed");
  updates.state = afterCheck(updates.state, true, outcome);
  render();
}

/** Checks for an update as the account menu does, and says what it found; a ready one has its own prompt. */
export async function checkAndSay() {
  updates.dismissed = null;
  await checkForUpdate();
  const s = updates.state;
  if (s.phase !== "done" || s.outcome.kind === "ready") return;
  showNotice(s.outcome.kind === "error" ? `Yoke couldn't check for an update: ${s.outcome.message}` : "Yoke is up to date.");
}

async function restartToUpdate() {
  if (updates.state.phase === "restarting") return;
  updates.state = { phase: "restarting" };
  render();
  try {
    await call("update_restart");
  } catch (e) {
    failed("update_failed");
    updates.state = { phase: "done", manual: true, outcome: { kind: "error", message: message(e) } };
    render();
  }
}

/** Read the version and take the backend's background finds. */
export async function startUpdates(safety: () => UpdateSafety = () => unavailable) {
  stopUpdates();
  readSafety = safety;
  readPreference();
  lastActivity = Date.now();
  watch = new AbortController();
  const signal = watch.signal;
  for (const type of ["pointerdown", "pointermove", "keydown", "input", "wheel", "touchstart"]) {
    document.addEventListener(type, event => {
      lastActivity = Date.now();
      const target = event.target;
      // A chat box answers as a textarea does.
      if (type === "input" && (target instanceof HTMLTextAreaElement || (target instanceof HTMLElement && target.matches(".vc-text")))) {
        target.toggleAttribute("data-update-draft", !!(target as HTMLTextAreaElement).value.trim());
      }
    }, { capture: true, passive: true, signal });
  }
  const activeAgain = () => { lastActivity = Date.now(); };
  window.addEventListener("focus", activeAgain, { signal });
  document.addEventListener("visibilitychange", activeAgain, { signal });
  window.addEventListener("storage", event => {
    if (event.key === AUTO_RESTART_KEY) { readPreference(); lastActivity = Date.now(); render(); }
  }, { signal });
  timer = setInterval(maybeRestart, 1000);
  try {
    updates.version = await call<string>("app_version");
    schedule = await call<typeof schedule>("update_schedule");
  } catch {
    looked = true;
    render();
    return;
  }
  render();
  void showWhatsNew(false).then(() => {
    looked = true;
    render();
  });
  void listen<Outcome>("update-ready", (e) => {
    if (signal.aborted) return;
    updates.state = afterCheck(updates.state, false, e.payload);
    render();
  }).then(unlisten => { if (signal.aborted) unlisten(); else unlistenReady = unlisten; }).catch(() => console.warn("Could not watch update notifications."));
}

/** This version's release notes: at launch only after an update, from the label always. */
async function showWhatsNew(again: boolean) {
  try {
    const found = await call<WhatsNew | null>("whats_new", { again });
    if (found && !again) void reviewAutonomyAfterUpdate();
    updates.whatsNew = found ?? updates.whatsNew;
  } catch {
    return;
  }
  render();
}

/** True until launch has shown What's new or found there is none, so nothing that must be read
 *  comes up only to be covered. */
export const upgradeNoticeDue = (): boolean => !looked;

/** True while What's new or the update prompt holds the window's attention. */
export function upgradeNoticeOpen(): boolean {
  return !!updates.whatsNew || !!promptFor(updates.state, updates.dismissed);
}

/** Escape, from the app's one Escape handler (shortcuts.ts): an enlarged demo closes first,
 *  then the dialog. True when What's new was open. */
export function escapeWhatsNew(): boolean {
  if (!updates.whatsNew || askingName()) return false;
  if (!closeDemo()) closeWhatsNew();
  return true;
}

function closeWhatsNew() {
  const shown = updates.whatsNew;
  if (!shown) return;
  closeDemo();
  updates.whatsNew = null;
  render();
  void call("whats_new_seen", { version: shown.version }).catch(() => {});
}

// The dialog as built for these notes. A render (a voice countdown, a poll) takes it out of the
// page and puts it back, and the browser resets the scroll of a box taken out.
let built: { notes: WhatsNew; el: HTMLElement } | null = null;

/** "What's new in Yoke vX", closed by its X, Escape or a click outside. It waits while the ask for
 *  a missing name is open: both can come at launch. */
export function whatsNewModal(): HTMLElement | null {
  const w = updates.whatsNew;
  if (!w) return (built = null);
  if (askingName()) return null;
  if (built?.notes === w) {
    // Still in the page while the render builds: read where the reader is, and put it back
    // once the render (which attaches what this returns in the same task) has run.
    if (built.el.isConnected) {
      const scrolled = [built.el, ...built.el.querySelectorAll("*")].filter((b) => b.scrollTop > 0).map((b) => [b, b.scrollTop] as const);
      queueMicrotask(() => scrolled.forEach(([b, top]) => (b.scrollTop = top)));
    }
    return built.el;
  }
  const scrim = h(
    "div",
    { class: "whats-new-scrim" },
    h(
      "div",
      { class: "whats-new release-notes", role: "dialog", "aria-modal": "true", "aria-label": `What's new in Yoke v${w.version}` },
      closeX(closeWhatsNew),
      h("h2", {}, `What's new in Yoke v${w.version}`),
      h("div", { class: "notes" }, ...releaseNotes(w.notes, w.version)),
      h("p", { class: "credit" }, "Crafted with ❤️ by ", link(CONTRIBUTORS_URL, ["these contributors"])),
    ),
  );
  scrim.addEventListener("click", (e) => e.target === scrim && closeWhatsNew());
  built = { notes: w, el: scrim };
  return scrim;
}

/** Dismissal hides this version’s popup; the opt-in restart preference remains independent. */
export function updatePrompt(): HTMLElement | null {
  const version = promptFor(updates.state, updates.dismissed);
  if (!version) return null;
  if (schedule.e2e_restart_ms !== null && e2eArmed !== version) {
    e2eArmed = version;
    setTimeout(() => void restartToUpdate(), schedule.e2e_restart_ms);
  }
  const dismiss = () => {
    updates.dismissed = version;
    render();
  };
  const checkbox = h("input", { type: "checkbox" });
  checkbox.checked = automatic;
  checkbox.addEventListener("change", () => setAutomatic(checkbox.checked));
  return h(
    "div",
    { class: "update-prompt", role: "dialog", "aria-label": "Update ready" },
    closeX(dismiss),
    h("p", {}, h("strong", {}, `Yoke v${version} is ready.`), " It installs when Yoke restarts."),
    h("div", { class: "actions" }, button("Update now", () => void restartToUpdate(), "btn primary")),
    h("label", { class: "update-auto" }, checkbox, h("span", {}, "Automatically restart when agents are at a good stopping point")),
  );
}

/** True while a downloaded update waits for a restart. */
export const updateReady = () => updateNote(updates.state).restart;

/** The account menu's update section: the version and what the last check found, What's new,
 *  Check for updates (Update now once one is ready) and the automatic-restart choice. Empty
 *  until the version is read. `close` shuts the menu for items that open something else. */
export function updateMenuItems(close: () => void): HTMLElement[] {
  if (!updates.version) return [];
  const note = updateNote(updates.state);
  const auto = button([h("span", { class: "tick" }, automatic ? icon(Check, 14) : null), "Install updates automatically"], () => {
    setAutomatic(!automatic);
    render();
  }, "item check-item");
  auto.setAttribute("role", "menuitemcheckbox");
  auto.setAttribute("aria-checked", String(automatic));
  menuFocusKey(auto, "auto-update");
  return [
    h("div", { class: "menu-version" }, h("span", {}, `Yoke v${updates.version}`), note.text ? h("span", { class: `update-note ${note.tone}`, role: "status" }, note.text) : null),
    menuFocusKey(menuItem(`What's new in ${updates.version}`, () => { close(); updates.dismissed = null; void showWhatsNew(true); }), "whats-new"),
    // One place for both, so focus stays on it when Check for updates turns into Update now.
    menuFocusKey(note.restart
      ? menuItem("Update now", () => { close(); void restartToUpdate(); })
      : menuItem("Check for updates", () => { updates.dismissed = null; void checkForUpdate(); }), "update"),
    auto,
  ];
}

function menuItem(label: string, onClick: () => void): HTMLButtonElement {
  const b = button(label, onClick, "item");
  b.setAttribute("role", "menuitem");
  return b;
}
