// The composer's Attach file and Screenshot icons, what is attached to the next message (inside
// the message box, images as thumbnails), and the notes above the box about attaching. Each
// project keeps its own, like its draft.
import { open } from "@tauri-apps/plugin-dialog";
import { Paperclip, SquareDashed, X } from "lucide";
import { call, render, state } from "../app";
import { adding, withAttachments, type Attachment } from "../attachLogic";
import { button, h } from "../dom";
import type { Project } from "../logic";
import type { UiError } from "../logic";
import { iconButton } from "./icons";

const files = new Map<string, Attachment[]>();
/** What the strip says besides the files: why something failed, or the Screen Recording card. */
interface Note {
  kind: "error" | "permission" | "denied";
  text: string;
}
const notes = new Map<string, Note>();
const DENIED =
  "macOS hasn't given Yoke Screen Recording, so the screenshot would show only your desktop picture. Turn Yoke on in System Settings, under Privacy & Security, Screen Recording, then reopen Yoke. If Yoke isn't in the list, click + and choose Yoke in Applications.";
/** Once the person has read why screenshots need Screen Recording, it isn't explained again. */
export const EXPLAINED_KEY = "yoke.screenshot.explained";

const attached = (id: string) => files.get(id) ?? [];

/** What `id`'s next message carries: the words, then what's attached, and the attachments it took. */
export function messageFor(id: string, text: string): Outgoing {
  const sent = attached(id);
  return { message: withAttachments(text, sent), sent, note: notes.get(id) };
}

export interface Outgoing {
  message: string;
  sent: Attachment[];
  /** The note showing when the message was built; one raised since stays. */
  note?: Note;
}

/** The message went: what it carried is no longer pending; anything attached since stays. */
export function sentWith(id: string, { sent, note }: Outgoing) {
  if (note && notes.get(id) === note) notes.delete(id);
  const left = attached(id).filter((f) => !sent.includes(f));
  if (left.length) files.set(id, left);
  else files.delete(id);
}

export function dropAttachments(keep: Set<string>) {
  for (const id of files.keys()) if (!keep.has(id)) files.delete(id);
  for (const id of notes.keys()) if (!keep.has(id)) notes.delete(id);
}

async function add(p: Project, path: string) {
  try {
    const a = await call<Attachment>("chat_attach", { id: p.id, path });
    files.set(p.id, adding(attached(p.id), a));
    notes.delete(p.id);
  } catch (e) {
    notes.set(p.id, { kind: "error", text: `Couldn't attach that: ${(e as UiError).message}` });
  }
  render();
}

export async function attachFile(p: Project) {
  if (notes.get(p.id)?.kind === "error") {
    notes.delete(p.id);
    render();
  }
  const picked = await open({ multiple: true, directory: false });
  const paths = picked === null ? [] : Array.isArray(picked) ? picked : [picked];
  for (const path of paths) await add(p, path);
}

/** Take a screenshot for `p`, first saying why macOS will ask for Screen Recording if it will. */
export async function screenshot(p: Project) {
  const access = await call<string>("screenshot_access").catch(() => "unavailable");
  if (access === "not_granted" && !localStorage.getItem(EXPLAINED_KEY)) {
    notes.set(p.id, {
      kind: "permission",
      text: "To take a screenshot, Yoke needs Screen Recording permission. macOS will ask you once; Yoke only captures the part of the screen you drag out, and only when you click this button.",
    });
    render();
    return;
  }
  if (access === "not_granted") await askThenCapture(p);
  else await capture(p);
}

/** Ask macOS for Screen Recording, which puts Yoke in System Settings' list; capture only with it. */
async function askThenCapture(p: Project) {
  const access = await call<string>("screenshot_request_access").catch(() => "not_granted");
  if (access !== "not_granted") return capture(p);
  // Without the permission the capture is only the desktop picture: don't take it.
  notes.set(p.id, { kind: "denied", text: DENIED });
  render();
}

async function capture(p: Project) {
  notes.delete(p.id);
  try {
    const path = await call<string | null>("screenshot_take");
    if (path) await add(p, path);
    else render();
  } catch (e) {
    const err = e as UiError;
    // Without the permission macOS hands back the desktop picture; the backend threw it away.
    notes.set(p.id, err.kind === "screen-denied" ? { kind: "denied", text: DENIED } : { kind: "error", text: `Couldn't take a screenshot: ${err.message}` });
    render();
  }
}

/** The composer's Attach file and Screenshot icons; `project` is the chat on screen. */
export function attachIcons(project: () => Project | null): HTMLButtonElement[] {
  const on = (f: (p: Project) => Promise<void>) => () => {
    const p = project();
    if (p) void f(p);
  };
  return [iconButton(Paperclip, "Attach a file", on(attachFile), "vc-tool"), iconButton(SquareDashed, "Take a screenshot", on(screenshot), "vc-tool")];
}

/** A guest's window attaches nothing: the host's files and screen aren't theirs to send. */
export function syncAttachIcons(icons: HTMLElement[]) {
  for (const b of icons) b.hidden = state.role === "guest";
}

/** What's attached to `p`'s next message, for inside the message box: a thumbnail for an image,
 *  a named chip for anything else. Null when nothing is. */
export function attachmentChips(p: Project): HTMLElement | null {
  const list = attached(p.id);
  if (!list.length) return null;
  const chips = list.map((f) => {
    const remove = iconButton(X, `Remove ${f.name}`, () => {
      files.set(p.id, attached(p.id).filter((x) => x !== f));
      render();
    }, "attach-x");
    if (f.thumb) return h("span", { class: "attach-chip attach-image", title: f.path }, h("img", { class: "attach-thumb", src: f.thumb, alt: f.name }), remove);
    return h("span", { class: "attach-chip", title: f.path }, h("span", { class: "attach-name" }, f.name), remove);
  });
  return h("div", { class: "attach-strip" }, ...chips);
}

/** Why attaching failed, or the Screen Recording card, for above the message box; null when there's none. */
export function attachmentNote(p: Project): HTMLElement | null {
  const note = notes.get(p.id);
  if (!note) return null;
  let noteEl: HTMLElement | null = null;
  if (note?.kind === "error") noteEl = h("p", { class: "attach-note error", role: "status" }, note.text);
  if (note?.kind === "denied") {
    noteEl = h(
      "div",
      { class: "attach-note permission", role: "status" },
      h("p", {}, note.text),
      h(
        "div",
        { class: "attach-actions" },
        button("Open System Settings", () => void call("screenshot_open_settings").catch(() => {}), "btn primary"),
        button("Not now", () => (notes.delete(p.id), render()), "btn"),
      ),
    );
  }
  if (note?.kind === "permission") {
    const go = () => {
      localStorage.setItem(EXPLAINED_KEY, "1");
      void askThenCapture(p);
    };
    noteEl = h(
      "div",
      { class: "attach-note permission", role: "status" },
      h("p", {}, note.text),
      h(
        "div",
        { class: "attach-actions" },
        button("Continue", go, "btn primary"),
        button("Open System Settings", () => void call("screenshot_open_settings").catch(() => {}), "btn"),
        button("Not now", () => (notes.delete(p.id), render()), "btn"),
      ),
    );
  }
  return noteEl;
}

/** Test hook: forget everything attached. */
export function resetAttachments() {
  files.clear();
  notes.clear();
}
