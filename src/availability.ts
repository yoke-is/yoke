import { call, render, state } from "./app";
import { SOON } from "./renderSoon";
import type { UiError } from "./logic";

export interface Destination { id: string; name: string }
export interface Availability {
  mode: "here" | "away";
  automatic: boolean;
  auto_after_minutes: number;
  recipient: Destination | null;
  pending: number;
  problem: string | null;
  last_delivery: string | null;
  stopped: boolean;
  can_retry?: boolean;
  /** Yoke answers the host's iMessages by Here/Away (off until turned on). */
  routing?: boolean;
}
export const availability = { value: null as Availability | null, busy: false, open: false, choices: null as Destination[] | null, error: null as string | null, choicesError: null as string | null, choosingAway: false };
let generation = 0;
let reading = false;

async function update(command: string, args: Record<string, unknown> = {}) {
  const mine = ++generation;
  availability.busy = true;
  availability.error = null;
  render();
  try {
    const value = await call<Availability>(command, args);
    if (mine === generation) availability.value = value;
  } catch (e) {
    if (mine === generation) {
      availability.error = (e as UiError).message;
      try { const value = await call<Availability>("presence_state"); if (mine === generation) availability.value = value; }
      catch { if (mine === generation) availability.value = null; }
    }
  } finally {
    if (mine === generation) { availability.busy = false; render(); }
  }
}
export async function refreshAvailability() {
  if (state.role !== "host" || reading) return;
  reading = true;
  const mine = generation;
  // A redraw rebuilds the whole window, which is slow on a long thread: only redraw for news.
  const shown = JSON.stringify([availability.value, availability.error]);
  try {
    const value = await call<Availability>("presence_state");
    if (mine === generation) { availability.value = value; availability.error = null; }
  } catch (e) {
    if (mine === generation) availability.error = (e as UiError).message;
  } finally { reading = false; }
  if (mine === generation && JSON.stringify([availability.value, availability.error]) !== shown) render(SOON);
}
export async function availabilitySettings() {
  availability.open = !availability.open;
  if (!availability.open) availability.choosingAway = false;
  render();
  if (!availability.open) return;
  // Read again on every open: Plow may have been connected since.
  try { availability.choices = await call<Destination[]>("presence_destinations"); availability.choicesError = null; }
  catch (e) { availability.choicesError = (e as UiError).message; availability.choices = []; }
  render();
}
export async function setAvailability(mode: "here" | "away") {
  // The control then says to choose a chat; the settings open only from there or their own button.
  availability.choosingAway = mode === "away" && !availability.value?.recipient;
  if (availability.choosingAway) { render(); return; }
  await update("presence_set", { mode });
}
export async function configureAvailability(id: string | null, minutes: number) {
  await update("presence_configure", { chat: id, autoAfterMinutes: minutes });
  if (!availability.error && availability.choosingAway) {
    availability.choosingAway = false;
    await setAvailability("away");
  }
}
export function startAvailability() {
  void refreshAvailability();
  // Display only: Yoke sends Away copies from its own background loop.
  window.setInterval(() => void refreshAvailability(), 5000);
}

export async function retryAvailability() { await update("presence_retry"); }
