// The version in the sidebar's corner. Clicking it checks for an update; a ready
// update offers "Restart to update", there and in a prompt in the window. Unless Settings
// turns it off, Yoke checks on launch, then about hourly and after the Mac wakes.
import { call, render } from "../app";
import { controlContext, withContext } from "../context";
import { button, h } from "../dom";
import { afterCheck, checkDue, failedCheckBase, promptFor, woke, startCheck, updateNote, type Outcome, type UpdateState } from "../updateLogic";

const updates = { version: "", state: { phase: "idle" } as UpdateState, lastCheck: 0, failures: 0, dismissed: null as string | null };

/** How often to check; test builds shorten it and restart from the prompt by themselves. The
 *  timer keeps running while the window is hidden because the window only throttles, never
 *  suspends, background work (tauri.conf.json, macOS 14 and later). */
interface Schedule {
  check_ms: number;
  e2e_restart_ms: number | null;
}
let schedule: Schedule = { check_ms: 3_600_000, e2e_restart_ms: null };
let e2eArmed: string | null = null;

const message = (e: unknown) => (e && typeof e === "object" && "message" in e ? String((e as { message: unknown }).message) : String(e));

export async function checkForUpdate(manual: boolean) {
  const start = startCheck(updates.state, manual);
  if (!start) return;
  updates.lastCheck = Date.now();
  updates.state = start;
  render();
  let outcome: Outcome;
  try {
    outcome = await call<Outcome>("update_check");
  } catch (e) {
    outcome = { kind: "error", message: message(e) };
  }
  if (outcome.kind !== "error") updates.failures = 0;
  else if (!manual) updates.lastCheck = failedCheckBase(Date.now(), schedule.check_ms, 5 * 60_000, ++updates.failures);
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

const autoOn = () =>
  call<{ auto_update: boolean }>("get_settings").then(
    (s) => s.auto_update,
    () => true,
  );

/** Read the version, check if automatic checks are on, then keep checking while they are. */
export async function startUpdates() {
  try {
    updates.version = await call<string>("app_version");
    schedule = await call<Schedule>("update_schedule");
  } catch {
    return;
  }
  render();
  updates.lastCheck = Date.now();
  // Not awaited: a launch check stuck on a slow download must not hold up the timer.
  void autoOn().then((on) => {
    if (on) void checkForUpdate(false);
  });
  const tick = Math.min(60_000, schedule.check_ms / 4);
  let lastTick = Date.now();
  setInterval(async () => {
    const now = Date.now();
    const due = checkDue(now, updates.lastCheck, lastTick, schedule.check_ms, tick);
    if (woke(now, lastTick, tick)) updates.failures = 0;
    lastTick = now;
    if (due && (await autoOn())) await checkForUpdate(false);
  }, tick);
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
