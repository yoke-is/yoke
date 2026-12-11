// The version in the sidebar's corner. Clicking it checks for an update; a ready
// update offers "Restart to update". Yoke checks on launch unless Settings turns it off.
import { call, render } from "../app";
import { controlContext, withContext } from "../context";
import { button, h } from "../dom";
import { afterCheck, startCheck, updateNote, type Outcome, type UpdateState } from "../updateLogic";

const updates = { version: "", state: { phase: "idle" } as UpdateState };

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

/** Read the version, then check once if automatic checks are on. */
export async function startUpdates() {
  try {
    updates.version = await call<string>("app_version");
  } catch {
    return;
  }
  render();
  const auto = await call<{ auto_update: boolean }>("get_settings").then(
    (s) => s.auto_update,
    () => true,
  );
  if (auto) await checkForUpdate(false);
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
