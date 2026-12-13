import { listen } from "@tauri-apps/api/event";
import { OctagonX } from "lucide";
import { call, render } from "./app";
import { button, h } from "./dom";
import { icon } from "./components/icons";
import type { UiError } from "./logic";
import { isStopKey, stopLine, stopSince, stopTitle, type StopState } from "./stopLogic";
import { stopped } from "./stopSignal";

/** The global stop as the window knows it: null until the core has answered. `error` is a
 *  failed stop or resume, kept until the next one or Dismiss; `readError` lasts only until a
 *  read works. */
export const stop = { state: null as StopState | null, error: "", readError: "" };

/** Take the core's answer; tell the window's own pieces when everything has just stopped. */
function take(next: StopState) {
  const was = stop.state?.stopped ?? false;
  stop.state = next;
  if (next.stopped && !was) stopped();
}

/** Read the stop's state again: a failed stop's or resume's message stays on the bar. */
export async function loadStop() {
  try {
    take(await call<StopState>("stop_state"));
    stop.readError = "";
  } catch (e) {
    stop.readError = `Couldn't read whether everything is stopped: ${(e as UiError).message}`;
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
    stop.error = `Couldn't stop: ${(e as UiError).message}`;
  }
  render();
}

async function resumeAll() {
  stop.error = "";
  try {
    take(await call<StopState>("resume_all"));
    stop.error = "";
  } catch (e) {
    stop.error = (e as UiError).message;
  }
  render();
}

/** The red bar across the window while stopped, with Resume; null while running. A stop that
 *  failed shows here too, so pressing Stop never does nothing. */
export function stopBar(): HTMLElement | null {
  const s = stop.state;
  const errors = [stop.error, stop.readError].filter(Boolean);
  if (!s?.stopped) {
    if (!errors.length) return null;
    const dismiss = button("Dismiss", () => {
      stop.error = stop.readError = "";
      render();
    }, "stop-resume");
    return h("div", { class: "stop-bar", role: "alert" }, ...errors.map((e) => h("span", { class: "stop-error" }, e)), h("span", { class: "spacer" }), dismiss);
  }
  return h(
    "div",
    { class: "stop-bar", role: "alert" },
    h("strong", {}, stopTitle(s)),
    s.at ? h("span", { class: "stop-since" }, stopSince(s.at)) : null,
    h("span", { class: "stop-line" }, stopLine(s)),
    ...errors.map((e) => h("span", { class: "stop-error" }, e)),
    h("span", { class: "spacer" }),
    button("Resume", () => void resumeAll(), "stop-resume"),
  );
}

/** The toolbar's Stop button (⌘.); hidden while stopped, where the bar has Resume. */
export function stopButton(): HTMLElement | null {
  if (!stop.state || stop.state.stopped) return null;
  const b = button([icon(OctagonX), "Stop"], () => void stopAll("button"), "bar-act stop-act");
  b.setAttribute("title", "Stop every agent and connection (⌘.)");
  return b;
}
