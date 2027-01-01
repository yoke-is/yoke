// "Record a short": a tall video of the middle of this window, for YouTube Shorts or TikTok.
// The dialog steps aside while the Mac records, so it isn't in the video, and comes back with
// the MP4. Sharing is the person's: Show in Finder, or each site's upload page in their browser.
import { call, render } from "../app";
import { button, h } from "../dom";
import { screenSettingsButton } from "../screenAccess";
import { closeX } from "./closeX";
import { CLIP_LENGTHS, UPLOAD_PAGES, clipEnd, clipMessage, type ClipEnd, type ClipLength } from "../shortClipLogic";

type State = { length: ClipLength; recording: boolean; end: ClipEnd | null; el?: HTMLElement };

let state: State | null = null;

export function openShortClip() {
  if (state) return;
  state = { length: CLIP_LENGTHS[0], recording: false, end: null };
  render();
}

// A recording under way finishes, and the dialog comes back with what it made.
function close() {
  if (!state || state.recording) return;
  state = null;
  render();
}

async function record() {
  const s = state;
  if (!s || s.recording) return;
  s.el = undefined;
  s.recording = true;
  s.end = null;
  // Without the permission the dialog stays: stepping aside would look like a recording.
  if ((await call<string>("screenshot_access").catch(() => "unavailable")) === "not_granted") {
    s.recording = false;
    s.end = { kind: "screen-denied" };
    return render();
  }
  render();
  // The dialog has to be off screen before the first frame: wait for the redraw to paint.
  // A hidden window runs no animation frames, so a plain timer ends the wait too; the Mac then
  // refuses a hidden window and the dialog comes back to say so.
  await Promise.race([
    new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done, 250)))),
    new Promise((done) => setTimeout(done, 500)),
  ]);
  try {
    s.end = clipEnd(await call<string | null>("short_clip_record", { seconds: s.length }));
  } catch (e) {
    s.end = clipEnd(null, e);
  }
  s.recording = false;
  if (state === s) render();
}

const helpText = (seconds: number) =>
  `Yoke records the part of your screen in the middle of this window, in the tall shape YouTube Shorts and TikTok use, so keep Yoke in front: anything over it is recorded too. This dialog steps aside for the ${seconds} seconds it records (Stop ends it early) and comes back with the video, which stays on this Mac.`;

function lengthPicker(s: State): HTMLElement {
  const select = h("select", { class: "short-clip-length", "aria-label": "Length" }) as HTMLSelectElement;
  for (const n of CLIP_LENGTHS) {
    const o = h("option", { value: String(n) }, `${n} seconds`) as HTMLOptionElement;
    o.selected = n === s.length;
    select.append(o);
  }
  select.addEventListener("change", () => {
    s.length = Number(select.value) as ClipLength;
    // Only the words change, so the select keeps focus for the arrow keys.
    const help = select.closest(".short-clip")?.querySelector("p.help");
    if (help) help.textContent = helpText(s.length);
  });
  return h("label", { class: "field" }, "Length", select);
}

function result(end: ClipEnd): HTMLElement[] {
  const note = h("p", { class: `status${end.kind === "made" ? "" : " error"}`, role: "status" }, clipMessage(end));
  if (end.kind === "made") {
    return [
      note,
      h(
        "div",
        { class: "actions short-clip-share" },
        button("Show in Finder", () => void call("reveal_file", { path: end.path }), "btn"),
        ...UPLOAD_PAGES.map((p) => button(p.label, () => void call("open_url", { url: p.url }), "btn")),
      ),
    ];
  }
  if (end.kind === "screen-denied") {
    return [note, h("div", { class: "actions" }, screenSettingsButton(call))];
  }
  return [note];
}

/** The dialog, or nothing while it is closed or stepped aside for a recording. */
export function shortClipModal(): HTMLElement | null {
  const s = state;
  if (!s || s.recording) return null;
  // The same element for each redraw: a new one would shut the length list and take the keyboard away.
  return (s.el ??= dialog(s));
}

function dialog(s: State): HTMLElement {
  const scrim = h(
    "div",
    { class: "whats-new-scrim" },
    h(
      "div",
      { class: "whats-new short-clip", role: "dialog", "aria-modal": "true", "aria-label": "Record a short" },
      closeX(close),
      h("h2", {}, "Record a short"),
      h(
        "p",
        { class: "help" },
        helpText(s.length),
      ),
      lengthPicker(s),
      ...(s.end ? result(s.end) : []),
      h(
        "div",
        { class: "actions" },
        button("Cancel", close, "btn"),
        button(s.end?.kind === "made" ? "Record another" : "Record", () => void record(), "btn primary short-clip-record"),
      ),
    ),
  );
  scrim.addEventListener("click", (e) => e.target === scrim && close());
  return scrim;
}

/** Escape, from the app's one Escape handler: true when the dialog was open. */
export function escapeShortClip(): boolean {
  if (!state || state.recording) return false;
  close();
  return true;
}
