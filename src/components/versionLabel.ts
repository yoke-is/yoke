// The version in the sidebar's corner. Clicking it shows this version's notes and checks for an update; a ready
// update offers "Restart to update", there and in a prompt in the window. Unless Settings
// turns it off, the backend checks soon after launch, about hourly and after a wake.
import { listen } from "@tauri-apps/api/event";
import { call, render } from "../app";
import { controlContext, withContext } from "../context";
import { button, h } from "../dom";
import { closeDemo, releaseNotes } from "./releaseNotes";
import { closeX } from "./closeX";
import { helpLink } from "./helpCard";
import { afterCheck, promptFor, startCheck, updateNote, type Outcome, type UpdateState } from "../updateLogic";

type WhatsNew = { version: string; notes: string };
const updates = { version: "", state: { phase: "idle" } as UpdateState, dismissed: null as string | null, whatsNew: null as WhatsNew | null };

/** Test builds restart from the prompt by themselves, this long after it appears. */
let schedule: { e2e_restart_ms: number | null } = { e2e_restart_ms: null };
let e2eArmed: string | null = null;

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
  updates.state = afterCheck(updates.state, true, outcome);
  render();
}

async function restartToUpdate() {
  updates.state = { phase: "restarting" };
  render();
  try {
    await call("update_restart");
  } catch (e) {
    updates.state = { phase: "done", manual: true, outcome: { kind: "error", message: message(e) } };
    render();
  }
}

/** Read the version and take the backend's background finds. */
export async function startUpdates() {
  try {
    updates.version = await call<string>("app_version");
    schedule = await call<typeof schedule>("update_schedule");
  } catch {
    return;
  }
  render();
  document.addEventListener("keydown", (e) => {
    // Escape closes an enlarged demo first, then the dialog.
    if (e.key === "Escape" && updates.whatsNew && !closeDemo()) closeWhatsNew();
  });
  void showWhatsNew(false);
  void listen<Outcome>("update-ready", (e) => {
    updates.state = afterCheck(updates.state, false, e.payload);
    render();
  });
}

/** This version's release notes: at launch only after an update, from the label always. */
async function showWhatsNew(again: boolean) {
  try {
    updates.whatsNew = (await call<WhatsNew | null>("whats_new", { again })) ?? updates.whatsNew;
  } catch {
    return;
  }
  render();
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

/** "What's new in Yoke vX", closed by its X, Escape or a click outside. */
export function whatsNewModal(): HTMLElement | null {
  const w = updates.whatsNew;
  if (!w) return (built = null);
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
      h("div", { class: "notes" }, ...releaseNotes(w.notes)),
    ),
  );
  scrim.addEventListener("click", (e) => e.target === scrim && closeWhatsNew());
  built = { notes: w, el: scrim };
  return scrim;
}

/** A ready update asks, in the window, to restart into it; "Later" hides it for that version. */
export function updatePrompt(): HTMLElement | null {
  const version = promptFor(updates.state, updates.dismissed);
  if (!version) return null;
  if (schedule.e2e_restart_ms !== null && e2eArmed !== version) {
    e2eArmed = version;
    setTimeout(() => void restartToUpdate(), schedule.e2e_restart_ms);
  }
  const later = () => {
    updates.dismissed = version;
    render();
  };
  return h(
    "div",
    { class: "update-prompt", role: "dialog", "aria-label": "Update ready" },
    h("p", {}, h("strong", {}, `Yoke v${version} is ready.`), " It installs when Yoke restarts."),
    h("div", { class: "actions" }, button("Later", later, "btn"), button("Restart to update", () => void restartToUpdate(), "btn primary")),
  );
}

export function versionLabel(): HTMLElement | null {
  if (!updates.version) return null;
  const note = updateNote(updates.state);
  return h(
    "div",
    { class: "version-row" },
    withContext(button(`v${updates.version}`, () => (void showWhatsNew(true), void checkForUpdate()), "version"), controlContext("What's new, and check for a newer version of Yoke")),
    note.text ? h("span", { class: `update-note ${note.tone}`, role: "status" }, note.text) : null,
    note.restart ? button("Restart to update", () => void restartToUpdate(), "restart") : null,
    helpLink(),
  );
}
