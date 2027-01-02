// Whether dragging over empty space draws a box and takes a picture of it (drag/gesture.ts), and the
// note that says so the first few times. Kept in this window's storage, on this Mac.
import { toast } from "../components/toast";
import { h } from "../dom";
import { guestWindow } from "../role";
import { settingsLink } from "../settingsLink";

const KEY = "yoke.drag-capture";
/** How many pictures come with the note, unless the person answers it sooner. */
export const NOTE_TIMES = 3;

interface Saved {
  off?: boolean;
  /** How many pictures came with the note. */
  noted?: number;
  /** The person answered the note, or set this elsewhere, so they know of it. */
  known?: boolean;
}

/** The choice while storage can't be written, so the window still follows it. */
let unsaved: Saved | null = null;

function saved(): Saved {
  if (unsaved) return unsaved;
  try {
    const v: unknown = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

function save(change: Saved) {
  const next = { ...saved(), ...change };
  unsaved = null;
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    unsaved = next;
  }
}

export const dragCaptureOn = (): boolean => saved().off !== true;

export function setDragCapture(on: boolean) {
  save({ off: !on, known: true });
  // Turned off from the note over an open Settings, whose box then shows it.
  for (const box of document.querySelectorAll<HTMLInputElement>("input[name='drag_capture']")) box.checked = on;
}

/** The note for the picture being opened, or null once it was answered or came three times.
 *  `close` closes the picture. */
export function captureNote(close: () => void): HTMLElement | null {
  const { known, noted = 0 } = saved();
  if (known || noted >= NOTE_TIMES) return null;
  save({ noted: noted + 1 });
  // A guest's window has no Settings.
  const guest = guestWindow();
  const got = h("button", { type: "button", class: "btn" }, "Got it");
  const off = h("button", { type: "button", class: "btn capture-note-off" }, "Turn off");
  const note = h("section", { class: "capture-note", "aria-label": "About drag to capture" },
    h("p", {}, h("b", {}, "You dragged, so Yoke took a picture"), h("span", { class: "capture-note-tag" }, "Experimental")),
    h("p", { class: "capture-note-more" }, "Copy it, save it or draw on it. You can change this any time ",
      ...(guest ? ["with Drag to capture in the account menu."] : ["in ", settingsLink("Settings", "Drag to capture", close), ", under Drag to capture."])),
    h("div", { class: "capture-note-actions" }, got, off));
  got.addEventListener("click", () => {
    save({ known: true });
    const viewer = note.closest(".image-dialog");
    note.remove();
    viewer?.querySelector<HTMLElement>(".viewer-close")?.focus();
  });
  off.addEventListener("click", () => {
    setDragCapture(false);
    close();
    toast(`Drag to capture is off. You can ${guest ? "tick it again in the account menu" : "turn it back on in Settings, under Drag to capture"}.`);
  });
  return note;
}
