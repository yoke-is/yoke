import { listen } from "@tauri-apps/api/event";
import { OctagonX } from "lucide";
import { call, loadProjects, render } from "./app";
import { button, focusKeyed, h } from "./dom";
import { icon } from "./components/icons";
import type { KitchenRef } from "./logic";
import { plainSentence, plainWords } from "./logic";
import { resumed } from "./stopSignal";
import { afterResume, canResume, canRetry, isStopKey, kitchenLine, kitchensUnchecked, nodeUnconfirmed, stopLine, stopSince, stopTitle, type StopState } from "./stopLogic";
import { stopped, observeStop } from "./stopSignal";
import { confirmEmergencyStop, dismissEmergencyStop } from "./components/emergencyStop";

/** The global stop as the window knows it: null until the core has answered. `error` is a
 *  failed stop or resume, kept until the next one or Dismiss; `readError` lasts only until a
 *  read works. */
export const stop = {
  state: null as StopState | null,
  error: "",
  readError: "",
  /** After an unreadable saved stop: the project kitchens suspended now, and the ones ticked to
   *  reopen. Null until read. */
  suspended: null as KitchenRef[] | null,
  ticked: new Set<string>(),
  /** What the person dismissed of a Resume's report (`afterResume`). */
  dismissedReopen: "",
};

const why = (e: unknown) => plainWords(call, e, { from: "Yoke", failed: "something went wrong." });
const kitchenKey = (k: KitchenRef) => `${k.host}\u0000${k.name}`;

/** After an unreadable saved stop, read which project kitchens are suspended now, once. */
async function loadSuspended() {
  if (stop.suspended) return;
  stop.suspended = [];
  try {
    stop.suspended = await call<KitchenRef[]>("stop_suspended_kitchens");
  } catch (e) {
    stop.error = `Couldn't read which swarms are suspended: ${why(e)}`;
  }
  render();
}

/** Take the core's answer; tell the window's own pieces when everything has just stopped. */
function take(next: StopState) {
  const was = stop.state?.stopped ?? false;
  stop.state = next;
  observeStop(next.stopped);
  if (next.stopped) dismissEmergencyStop();
  if (next.stopped && !was) stopped();
  if (was && !next.stopped) {
    resumed();
    void loadProjects();
  }
  if (next.stopped && next.by === "unreadable") void loadSuspended();
  if (!next.stopped) {
    stop.suspended = null;
    stop.ticked.clear();
  }
}

/** Read the stop's state again: a failed stop's or resume's message stays on the bar. */
export async function loadStop() {
  try {
    take(await call<StopState>("stop_state"));
    stop.readError = "";
  } catch (e) {
    stop.readError = `Couldn't read whether everything is stopped: ${why(e)}`;
  }
  render();
}

/** Load the stop's state, follow its changes, and make ⌘. stop everything from anywhere in the window. */
export function watchStop() {
  void loadStop();
  void listen("stop-changed", () => void loadStop());
  // Capture: a focused field or the terminal must not swallow it.
  window.addEventListener(
    "keydown",
    (e) => {
      if (!isStopKey(e)) return;
      e.preventDefault();
      e.stopPropagation();
      void stopAll("key");
    },
    true,
  );
}

export async function stopAll(by: "key" | "button") {
  stop.error = "";
  try {
    take(await call<StopState>("stop_all", { by }));
    stop.error = "";
  } catch (e) {
    stop.error = `Couldn't stop: ${why(e)}`;
  }
  render();
}

async function retryReopen() {
  stop.error = "";
  try {
    take(await call<StopState>("stop_retry_reopen"));
  } catch (e) {
    stop.error = plainSentence(call, e, { from: "Yoke", failed: "Yoke couldn't reopen the swarms." });
  }
  render();
}

async function resumeAll() {
  stop.error = "";
  stop.dismissedReopen = "";
  const reopen = (stop.suspended ?? []).filter((k) => stop.ticked.has(kitchenKey(k)));
  try {
    take(await call<StopState>("resume_all", { reopen }));
    stop.error = "";
  } catch (e) {
    stop.error = plainSentence(call, e, { from: "Yoke", failed: "Yoke couldn't resume." });
  }
  render();
}

/** The red bar across the window while stopped, with Resume; null while running. A stop that
 *  failed shows here too, so pressing Stop never does nothing. */
export function stopBar(): HTMLElement | null {
  const s = stop.state;
  const errors = [stop.error, stop.readError].filter(Boolean);
  if (!s?.stopped) {
    const report = s ? afterResume(s) : [];
    const shown = report.length > 0 && JSON.stringify(report) !== stop.dismissedReopen;
    if (shown) errors.push(...report);
    if (!errors.length) return null;
    const retry = shown && s?.not_reopened?.length ? button("Retry", () => void retryReopen(), "stop-retry") : null;
    const dismiss = button("Dismiss", () => {
      stop.error = stop.readError = "";
      stop.dismissedReopen = JSON.stringify(report);
      render();
    }, "stop-resume");
    return h("div", { class: "stop-bar", role: "alert" }, ...errors.map((e) => h("span", { class: "stop-error" }, e)), h("span", { class: "spacer" }), retry, dismiss);
  }
  const resume = button("Resume", () => void resumeAll(), "stop-resume");
  if (!canResume(s)) {
    resume.setAttribute("disabled", "");
    resume.setAttribute("title", "Waiting for Stop to finish");
  }
  const kitchens = (s.kitchens ?? []).map((k) =>
    h("li", {}, h("span", {}, kitchenLine(k)), canRetry(k) ? button("Retry", () => void stopAll("button"), "stop-retry") : null),
  );
  const unchecked = kitchensUnchecked(s);
  if (unchecked) kitchens.unshift(h("li", {}, h("span", {}, unchecked), button("Retry", () => void stopAll("button"), "stop-retry")));
  const node = nodeUnconfirmed(s);
  if (node) kitchens.unshift(h("li", { class: "stop-node" }, h("span", {}, node)));
  const picks = s.by === "unreadable" ? suspendedPicks() : null;
  return h(
    "div",
    { class: "stop-bar", role: "alert" },
    h("strong", {}, stopTitle(s)),
    s.at ? h("span", { class: "stop-since" }, stopSince(s.at)) : null,
    h("span", { class: "stop-line" }, stopLine(s)),
    ...errors.map((e) => h("span", { class: "stop-error" }, e)),
    h("span", { class: "spacer" }),
    resume,
    kitchens.length ? h("ul", { class: "stop-kitchens" }, ...kitchens) : null,
    picks,
  );
}

/** After an unreadable saved stop: tick the suspended project kitchens Resume should reopen. */
function suspendedPicks(): HTMLElement | null {
  const list = stop.suspended;
  if (!list?.length) return null;
  return h(
    "div",
    { class: "stop-picks" },
    h("span", {}, "Reopen on Resume:"),
    ...list.map((k) => {
      const box = h("input", { type: "checkbox" }) as HTMLInputElement;
      box.checked = stop.ticked.has(kitchenKey(k));
      box.addEventListener("change", () => {
        if (box.checked) stop.ticked.add(kitchenKey(k));
        else stop.ticked.delete(kitchenKey(k));
      });
      return h("label", {}, box, k.host === "local" ? k.name : `${k.name} on ${k.host}`);
    }),
  );
}

/** The toolbar's Stop button (⌘.); hidden while stopped, where the bar has Resume. */
export function stopButton(): HTMLElement | null {
  if (!stop.state || stop.state.stopped) return null;
  const b = focusKeyed(button([icon(OctagonX), h("span", { class: "bar-word" }, "Stop")], () => confirmEmergencyStop(() => void stopAll("button")), "bar-act stop-act"), "stop-act");
  b.setAttribute("aria-label", "Stop");
  b.setAttribute("title", "Emergency stop — asks before stopping. ⌘. stops immediately.");
  return b;
}
