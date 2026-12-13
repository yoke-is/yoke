import { listen } from "@tauri-apps/api/event";
import { OctagonX } from "lucide";
import { call, render } from "./app";
import { button, h } from "./dom";
import { icon } from "./components/icons";
import type { UiError } from "./logic";
import { isStopKey, stopLine, stopSince, stopTitle, type StopState } from "./stopLogic";

/** The global stop as the window knows it: null until the core has answered. */
export const stop = { state: null as StopState | null, error: "" };

async function load() {
  try {
    // A refresh leaves a failed stop's or resume's message on the bar.
    stop.state = await call<StopState>("stop_state");
  } catch (e) {
    stop.error = `Couldn't read whether everything is stopped: ${(e as UiError).message}`;
  }
  render();
}

/** Load the stop's state, follow its changes, and make ⌘. stop everything from anywhere in the window. */
export function watchStop() {
  void load();
  void listen("stop-changed", () => void load());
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
    stop.state = await call<StopState>("stop_all", { by });
    stop.error = "";
  } catch (e) {
    stop.error = `Couldn't stop: ${(e as UiError).message}`;
  }
  render();
}

async function resumeAll() {
  stop.error = "";
  try {
    stop.state = await call<StopState>("resume_all");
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
  if (!s?.stopped) {
    if (!stop.error) return null;
    const dismiss = button("Dismiss", () => {
      stop.error = "";
      render();
    }, "stop-resume");
    return h("div", { class: "stop-bar", role: "alert" }, h("strong", {}, stop.error), h("span", { class: "spacer" }), dismiss);
  }
  return h(
    "div",
    { class: "stop-bar", role: "alert" },
    h("strong", {}, stopTitle(s)),
    s.at ? h("span", { class: "stop-since" }, stopSince(s.at)) : null,
    h("span", { class: "stop-line" }, stopLine(s)),
    stop.error ? h("span", { class: "stop-error" }, stop.error) : null,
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
