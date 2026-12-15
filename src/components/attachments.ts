// The composer's Attach file, Screenshot and Canvas icons, what is attached to the next message (inside
// the message box, images as thumbnails), and the notes above the box about attaching. Each
// project keeps its own, like its draft.
import { open } from "@tauri-apps/plugin-dialog";
import { Paperclip, SquareDashed, X } from "lucide";
import { loadAdapter, type CanvasAdapter, type CanvasEditor } from "../canvas/adapter";
import { openInlineSketch, discardSketch, draftInProgress, dropSketches, sketchInProgress, type SketchDraft } from "./inlineSketch";
import { connectionsRunning } from "../stopSignal";
import { closeX } from "./closeX";
import { call, render, state } from "../app";
import { adding, withAttachments, type Attachment } from "../attachLogic";
import { blobToBase64 } from "../base64";
import { button, h } from "../dom";
import type { Project } from "../logic";
import type { UiError } from "../logic";
import { CanvasIcon, iconButton } from "./icons";
import { attachmentTile } from "./attachmentTile";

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
  dropSketches(keep);
  for (const id of files.keys()) if (!keep.has(id)) files.delete(id);
  for (const id of notes.keys()) if (!keep.has(id)) notes.delete(id);
}

/** Attach `path` to the project's next message; throws when it can't be. */
async function attach(p: Project, path: string) {
  const a = await call<Attachment>("chat_attach", { id: p.id, path });
  files.set(p.id, adding(attached(p.id), a));
  notes.delete(p.id);
  render();
}

async function add(p: Project, path: string) {
  try {
    await attach(p, path);
  } catch (e) {
    notes.set(p.id, { kind: "error", text: `Couldn't attach that: ${(e as UiError).message}` });
    render();
  }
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

let canvasAdapter: () => Promise<CanvasAdapter> = loadAdapter;
/** Test hook: the canvas editor the Canvas dialog draws with. */
export function useCanvasAdapter(a: () => Promise<CanvasAdapter>) {
  canvasAdapter = a;
}

/** Draw on a canvas; Done attaches the drawing to `p`'s next message, Cancel (or Escape) drops it after asking.
 *  `start` is a scene to draw over (a picture to annotate) in place of a blank canvas; a sketch
 *  already under way is kept and shown instead. True when the canvas is opening on `start` (the inline
 *  sketch reports a later failure to load in its own status line). */
export async function draw(p: Project, start?: string): Promise<boolean> {
  if(state.role !== "host") {
    notes.set(p.id,{kind:"error",text:"Only the host can attach sketches."});render();return false;
  }
  if (document.querySelector(".composer-wrap")) {
    // `image` is kept once attached, so a retry after the editable half failed attaches only that half.
    let frozen: { key: string; path: string; image?: Attachment } | null = null;
    const load = () => call<SketchDraft | null>("sketch_draft", { id: p.id, draft: null, clear: false });
    let seed: SketchDraft | null = null;
    if (start !== undefined) {
      // A saved draft this window can't read is still someone's sketch: keep it.
      // Asked again after the read: the open sketch may have been drawn on meanwhile.
      const kept = sketchInProgress(p.id) || await load().then(draftInProgress).catch(() => true) || sketchInProgress(p.id);
      if (!kept) discardSketch(p.id);
      if (kept) notes.set(p.id, { kind: "error", text: "Attach or clear the sketch you started first, then annotate the image." });
      else seed = { scene: start, note: "" };
    }
    openInlineSketch(p.id, {
      load: () => (seed ? Promise.resolve(seed) : load()),
      seeded: !!seed,
      save: draft => call("sketch_draft", { id: p.id, draft, clear: draft === null }),
      adapter: () => canvasAdapter(),
      changed: render,
      running: () => connectionsRunning(),
      attach: async (draft, png) => {
        if(state.role !== "host")throw new Error("Only the host can attach sketches.");
        const key = JSON.stringify(draft);
        if (frozen?.key !== key) frozen = { key, path: await call<string>("drawing_save", { png: await blobToBase64(png), scene: draft.scene }) };
        if (!connectionsRunning()) throw new Error("stopped");
        const image = frozen.image ??= await call<Attachment>("chat_attach", { id: p.id, path: frozen.path });
        if (!connectionsRunning()) throw new Error("stopped");
        const editable = await call<Attachment>("chat_attach", { id: p.id, path: frozen.path.replace(/\.png$/, ".excalidraw") });
        image.name = draft.note.trim() || "Sketch feedback";
        files.set(p.id, adding(adding(attached(p.id), image), editable));
        notes.delete(p.id);
        render();
      },
    });
    return !!seed;
  }
  if (document.querySelector(".draw-scrim")) return false;
  // canvas-host: drag-to-ask leaves the drawing to the canvas.
  const host = h("div", { class: "draw-host canvas-host" });
  const status = h("p", { class: "draw-status", role: "status" });
  const done = button("Done", () => void finish(), "btn primary") as HTMLButtonElement;
  done.disabled = true;
  const cancel = button("Cancel", () => leave(), "btn");
  const dialog = h(
    "div",
    { class: "whats-new dialog draw-dialog", role: "dialog", "aria-modal": "true", "aria-label": "Canvas" },
    closeX(() => leave()),
    h("h2", {}, "Canvas"),
    host,
    h("div", { class: "draw-foot" }, status, cancel, done),
  );
  const scrim = h("div", { class: "whats-new-scrim draw-scrim" }, dialog);
  let editor: CanvasEditor | null = null;
  let busy = false;
  let drawn = false;
  /** The picture already saved on this Mac for the drawing as it stands; an attach that failed retries it. */
  let saved: string | null = null;
  /** Counts edits, so a picture saved while the drawing changed isn't kept as this drawing's. */
  let edits = 0;
  /** Asked once whether to throw a drawing away; the next Cancel, close or Escape does. */
  let confirming = false;
  const onKey = (e: KeyboardEvent) => {
    // Escape inside the canvas, or in one of its own popups, belongs to the canvas (it ends a tool).
    const t = e.target as Element | null;
    if (e.key !== "Escape" || e.repeat || e.defaultPrevented || host.contains(t) || t?.closest?.(".excalidraw, .excalidraw-modal-container")) return;
    leave();
  };
  /** Cancel, the close button and Escape: a drawing is thrown away only when asked twice. */
  function leave() {
    // While it is being attached, the drawing isn't Cancel's to throw away.
    if (busy) return;
    if (drawn && !confirming) {
      confirming = true;
      status.textContent = "Throw this drawing away?";
      cancel.textContent = "Discard";
      return;
    }
    close();
  }
  function changed(empty: boolean) {
    drawn = !empty;
    saved = null;
    edits += 1;
    done.disabled = busy || empty;
    if (confirming) {
      confirming = false;
      status.textContent = "";
      cancel.textContent = "Cancel";
    }
  }
  function close() {
    if (busy) return;
    document.removeEventListener("keydown", onKey, true);
    editor?.destroy();
    scrim.remove();
  }
  async function finish() {
    if (!editor || busy) return;
    busy = true;
    done.disabled = cancel.disabled = true;
    status.textContent = "Attaching…";
    const at = edits;
    try {
      let path = saved;
      if (path === null) {
        path = await call<string>("drawing_save", { png: await blobToBase64(await editor.toPng()) });
        if (edits === at) saved = path;
      }
      // The drawing stays open until it is attached: a project on another Mac can fail to take it.
      await attach(p, path);
      busy = false;
      if (edits === at) return close();
      // Drawn on while it was being attached: what went is the drawing as Done found it, and the
      // newer strokes stay here to attach too, or to throw away.
      saved = null;
      done.disabled = !drawn;
      cancel.disabled = false;
      status.textContent = "Attached it as it was when you pressed Done. Your later changes are still here.";
    } catch (e) {
      busy = false;
      done.disabled = !drawn;
      cancel.disabled = false;
      status.textContent = `Couldn't attach the drawing: ${(e as UiError).message ?? String(e)}`;
    }
  }
  document.addEventListener("keydown", onKey, true);
  document.body.append(scrim);
  status.textContent = "Opening the canvas…";
  try {
    const adapter = await canvasAdapter();
    if (!scrim.isConnected) return false;
    status.textContent = "";
    editor = adapter.mount(host, start ?? null, (scene) => changed(scene.empty));
    if (start !== undefined) changed(false);
    return start !== undefined;
  } catch (e) {
    status.textContent = `Couldn't open the canvas: ${(e as Error).message ?? String(e)}`;
    return false;
  }
}

/** The composer's Attach file, Screenshot and Canvas icons; `project` is the chat on screen. */
export function attachIcons(project: () => Project | null): HTMLButtonElement[] {
  const on = (f: (p: Project) => Promise<unknown>) => () => {
    const p = project();
    if (p) void f(p);
  };
  return [
    iconButton(Paperclip, "Attach a file", on(attachFile), "vc-tool"),
    iconButton(SquareDashed, "Take a screenshot", on(screenshot), "vc-tool"),
    iconButton(CanvasIcon, "Draw on a canvas", on(draw), "vc-tool"),
  ];
}

/** A guest's window attaches nothing: the host's files and screen aren't theirs to send. */
export function syncAttachIcons(icons: HTMLElement[]) {
  for (const b of icons) b.hidden = state.role === "guest";
}

/** What's attached to `p`'s next message, for inside the message box: a thumbnail for an image
 *  or a PDF (its first page), which opens it large, and a named chip for anything else. Null when nothing is. */
export function attachmentChips(p: Project): HTMLElement | null {
  const list = attached(p.id);
  if (!list.length) return null;
  const chips = list.map((f) => {
    const remove = iconButton(X, `Remove ${f.name}`, () => {
      files.set(p.id, attached(p.id).filter((x) => x !== f));
      render();
    }, "attach-x");
    if (f.thumb) return attachmentTile({ name: f.name, picture: f.thumb, large: f.image, pdf: /\.pdf$/i.test(f.path), path: f.path, remove });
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
  dropSketches(new Set());
  files.clear();
  notes.clear();
}
