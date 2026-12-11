// The version in the sidebar's corner. Clicking it checks for an update; a ready
// update offers "Restart to update", there and in a prompt in the window. Unless Settings
// turns it off, Yoke checks on launch, and the backend checks about hourly and after a wake.
import { listen } from "@tauri-apps/api/event";
import { call, render } from "../app";
import { controlContext, withContext } from "../context";
import { button, h } from "../dom";
import { afterCheck, promptFor, startCheck, updateNote, type Outcome, type UpdateState } from "../updateLogic";

const updates = { version: "", state: { phase: "idle" } as UpdateState, dismissed: null as string | null };

/** Test builds restart from the prompt by themselves, this long after it appears. */
let schedule: { e2e_restart_ms: number | null } = { e2e_restart_ms: null };
let e2eArmed: string | null = null;

const message = (e: unknown) => (e && typeof e === "object" && "message" in e ? String((e as { message: unknown }).message) : String(e));

export async function checkForUpdate(manual: boolean) {
  const start = startCheck(updates.state, manual);
  if (!start) return;
  updates.state = start;
  render();
  let outcome: Outcome;
  try {
    outcome = await call<Outcome>("update_check");
  } catch (e) {
    outcome = { kind: "error", message: message(e) };
  }
  updates.state = afterCheck(updates.state, manual, outcome);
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

/** Read the version, take the backend's background finds, and check once if automatic checks are on. */
export async function startUpdates() {
  try {
    updates.version = await call<string>("app_version");
    schedule = await call<typeof schedule>("update_schedule");
  } catch {
    return;
  }
  render();
  void listen<Outcome>("update-ready", (e) => {
    updates.state = afterCheck(updates.state, false, e.payload);
    render();
  });
  const auto = await call<{ auto_update: boolean }>("get_settings").then(
    (s) => s.auto_update,
    () => true,
  );
  if (auto) await checkForUpdate(false);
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
    withContext(button(`v${updates.version}`, () => void checkForUpdate(true), "version"), controlContext("Check for a newer version of Yoke")),
    note.text ? h("span", { class: `update-note ${note.tone}`, role: "status" }, note.text) : null,
    note.restart ? button("Restart to update", () => void restartToUpdate(), "restart") : null,
  );
}
