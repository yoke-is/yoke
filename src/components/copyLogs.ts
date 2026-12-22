// Copy logs: Yoke's recent log on the clipboard, for a coding agent or a helper. The Mac cleans it
// first (`log_copy_text`, src-tauri/src/log_copy.rs); the dialog then shows exactly what was copied.
// Nothing leaves this Mac.
import { call, render } from "../app";
import { button, h } from "../dom";
import { closeX } from "./closeX";
import { writeClipboard } from "./copyButton";

type State = { copying: boolean; text: string | null; error: string };

let state: State | null = null;

export const COPIED = "Your Yoke logs have been copied to your clipboard.";
const FAILED = "Couldn't put the logs on the clipboard. Try again.";

export function openCopyLogs() {
  if (state) return;
  state = { copying: false, text: null, error: "" };
  render();
}

function close() {
  state = null;
  render();
}

/** Clean and copy, inside the click: the clipboard write starts before the text is ready. */
export function copyLogs() {
  const s = state;
  if (!s || s.copying) return;
  s.copying = true;
  s.error = "";
  s.text = null;
  const text = call<string>("log_copy_text");
  const done = (error: string, shown: string | null) => {
    s.copying = false;
    s.error = error;
    s.text = shown;
    if (state === s) render();
  };
  // The text is shown only once the clipboard holds it, so the box is never more than was copied.
  void writeClipboard(text).then(
    () => text.then((t) => done("", t)),
    () => text.then(() => done(FAILED, null), (e: unknown) => done(typeof e === "string" ? e : FAILED, null)),
  );
  render();
}

/** The dialog, or nothing while it is closed. */
export function copyLogsModal(): HTMLElement | null {
  const s = state;
  if (!s) return null;
  const status = s.copying ? "Cleaning and copying…" : s.error || (s.text !== null ? COPIED : "");
  const scrim = h(
    "div",
    { class: "whats-new-scrim" },
    h(
      "div",
      { class: "whats-new copy-logs", role: "dialog", "aria-modal": "true", "aria-label": "Copy logs" },
      closeX(close),
      h("h2", {}, "Copy logs"),
      h(
        "p",
        { class: "help" },
        "Puts Yoke's recent log on your clipboard, to paste to a coding agent such as Claude Code or Codex. First this Mac takes out keys, email addresses, the names of people in your projects, anything a log line quotes and any five words in a row that match your chats, and shows projects as project-1, project-2. Nothing leaves this Mac.",
      ),
      status ? h("p", { class: `status${s.error ? " error" : ""}`, role: "status" }, status) : null,
      s.text !== null ? h("pre", { class: "copy-logs-text", "aria-label": "What was copied" }, s.text) : null,
      h(
        "div",
        { class: "actions" },
        button("Close", close, "btn"),
        Object.assign(button(s.text !== null ? "Copy again" : "Copy logs", copyLogs, "btn primary copy-logs-copy"), { disabled: s.copying }),
      ),
    ),
  );
  scrim.addEventListener("click", (e) => e.target === scrim && close());
  return scrim;
}

/** Escape, from the app's one Escape handler: true when the dialog was open. */
export function escapeCopyLogs(): boolean {
  if (!state) return false;
  close();
  return true;
}
