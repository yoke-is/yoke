// The composer's Attach file, Screenshot and Canvas icons, what is attached to the next message (inside
// the message box, images as thumbnails), and the notes above the box about attaching. Each
// project keeps its own, like its draft.
import { open } from "@tauri-apps/plugin-dialog";
import { heldIn, placeOf, spotOf } from "../threadOpen";
import { Paperclip, SquareDashed, X } from "lucide";
import { loadAdapter, type CanvasAdapter, type CanvasEditor } from "../canvas/adapter";
import { openInlineSketch, discardSketch, draftInProgress, dropSketches, sketchInProgress, type RemovedSketch, type SketchDraft, type SketchHistoryItem } from "./inlineSketch";
import { connectionsRunning } from "../stopSignal";
import { closeX } from "./closeX";
import { keepAttachedSketch } from "./keepInLibrary";
import { call, render, state } from "../app";
import { adding, withAttachments, type Attachment, type DraftAttachment, type RoomPicture } from "../attachLogic";
import { blobToBase64, PNG_URL, toBase64 } from "../base64";
import { button, h } from "../dom";
import { plainWords, type Project, type UiError } from "../logic";
import { CanvasIcon, iconButton } from "./icons";
import { attachmentTile } from "./attachmentTile";
import { UNPLACED, channelsWritten, currentChannel, trackUnplaced, wroteIn } from "./channelsPanel";
import { keepSketchSnapshot } from "./keepInLibrary";
import { isGuestIn } from "../role";
import { fitRoomImages, ROOM_PICTURES, TOO_MANY_PICTURES } from "../roomImage";

const files = new Map<string, DraftAttachment[]>();
/** What the strip says besides the files: why something failed, or the Screen Recording card. */
interface Note {
  kind: "error" | "denied";
  text: string;
}
const notes = new Map<string, Note>();
/** What a restart took out of each box, by name: said until each is attached there again, the
 *  message goes or the person dismisses it, whatever a note says meanwhile.
 *  One object per file, so two of the same name stay two. */
const lost = new Map<string, { name: string }[]>();
const why = (e: unknown) => plainWords(call, e, { from: "the project's Mac", failed: "something went wrong." });
const DENIED = "Turn on Screen Recording for Yoke, then reopen Yoke.";

const attached = (id: string) => files.get(id) ?? [];
/** An invited member's picture fitted again on a later paste, and the one it was first attached
 *  as, so a message sent before that paste still clears it. */
const firstAttached = new WeakMap<DraftAttachment, DraftAttachment>();
const first = (f: DraftAttachment) => firstAttached.get(f) ?? f;
/** Attached sketches whose channel nobody knows: an older kept draft, or one from the history. */
const unplaced = new WeakSet<DraftAttachment>();
const unplacedTracker = {
  attached: (id: string) => attached(id).some((f) => unplaced.has(first(f))),
  place: (id: string) => attached(id).forEach((f) => unplaced.delete(first(f))),
};

/** What `id`'s next message carries: the words, then what's attached, and the attachments it took. */
export function messageFor(id: string, text: string): Outgoing {
  const sent = attached(id);
  return { message: withAttachments(text, sent), sent, note: notes.get(id), lost: lost.get(id) };
}

/** A Viewer in a joined project only views it. */
export const viewing = (id: string) => isGuestIn(id) && state.joined?.access === "viewer";

export interface Outgoing {
  message: string;
  sent: DraftAttachment[];
  /** The note showing when the message was built; one raised since stays. */
  note?: Note;
  /** What was said to be lost by then. */
  lost?: { name: string }[];
}

/** The message went: what it carried is no longer pending; anything attached since stays. */
export function sentWith(id: string, { sent, note, lost: said }: Outgoing) {
  if (said) lost.set(id, (lost.get(id) ?? []).filter((f) => !said.includes(f)));
  if (note && notes.get(id) === note) notes.delete(id);
  const gone = new Set(sent.map(first));
  const left = attached(id).filter((f) => !gone.has(first(f)));
  if (left.length) files.set(id, left);
  else files.delete(id);
}

/** After a restart: what was attached in `id`'s box has to be attached again. */
export const noteLost = (id: string, names: string[]) => void lost.set(id, names.map((name) => ({ name })));
export const lostIn = (id: string): readonly string[] => (lost.get(id) ?? []).map((f) => f.name);
function attachedAgain(id: string, now: DraftAttachment[]) {
  for (const { name } of now) {
    const had = lost.get(id) ?? [];
    const it = had.find((f) => f.name === name);
    if (it) lost.set(id, had.filter((f) => f !== it));
  }
}

/** For the message box, which has attachments of its own in each channel and thread. */
export function swapAttachments(swap: <T>(map: Map<string, T>) => void) {
  swap(files);
  swap(notes);
  swap(lost);
}

export function dropAttachments(keep: Set<string>) {
  dropSketches(keep);
  for (const id of files.keys()) if (!keep.has(id.split("\0")[0])) files.delete(id);
  for (const id of notes.keys()) if (!keep.has(id.split("\0")[0])) notes.delete(id);
  for (const id of lost.keys()) if (!keep.has(id.split("\0")[0])) lost.delete(id);
}

/** The channel on screen, and the thread the box writes in, when the person asked for something:
 *  attaching takes a while, and the chat can show another by then. */
interface Spot { channel: string; thread: string; /** The channel whose box takes it, when not the one it is for. */ box?: string }
const heldFor = (p: Project, to: Spot) => heldIn(p.id, to.thread, to.box ?? to.channel);
const here = (p: Project): Spot => ({ channel: currentChannel(p.id), thread: placeOf(p.id) });
/** Where the box at `to` keeps what is attached, which is about to change. */
function holding(p: Project, to: Spot): string {
  const id = heldFor(p, to);
  wroteIn(id, to.channel);
  return id;
}

/** Attach `path` to the project's next message from `to`; throws when it can't be. In a joined
 *  project the picture goes inside the message, as a pasted one does. */
async function attach(p: Project, path: string, to: Spot, name?: string, onPasteChain = false, unknownChannel = false) {
  const a = await call<Attachment>("chat_attach", { id: p.id, path });
  if (isGuestIn(p.id)) return keepInRoom(p, a, name ?? a.name, to, onPasteChain, unknownChannel);
  keepAttachment(p, name ? { ...a, name } : a, to);
}

/** Attach `a`'s picture as it travels in a joined project's room: inside the message, fitted with
 *  the others to one room message, as a pasted one is. Nothing is attached once the project is
 *  gone or this window no longer joins it. */
async function keepInRoom(p: Project, a: Pick<Attachment, "image">, name: string, to: Spot, onPasteChain = false, unknownChannel = false) {
  if (!a.image) throw new Error("Only pictures can be attached in a project you joined.");
  const picture = { name, thumb: "", image: "", source: a.image };
  if (unknownChannel) unplaced.add(picture);
  const still = () => state.projects.some(({ id }) => id === p.id) && isGuestIn(p.id);
  // Pictures from a paste and from here are fitted one batch at a time, on the paste chain; a call
  // already running on it fits now, as waiting on the chain would wait on itself.
  if (onPasteChain) return keepRoomPictures(p, [picture], still, to);
  pasting = pasting.catch(() => {}).then(() => keepRoomPictures(p, [picture], still, to));
  return pasting;
}

function keepAttachment(p: Project, attachment: DraftAttachment, to: Spot) {
  const id = holding(p, to);
  files.set(id, adding(attached(id), attachment));
  attachedAgain(id, [attachment]);
  notes.delete(id);
  render();
}

function attachError(p: Project, error: unknown, to: Spot) {
  notes.set(heldFor(p, to), { kind: "error", text: `Couldn't attach that: ${why(error)}` });
  render();
}

async function add(p: Project, path: string, to: Spot) {
  try {
    await attach(p, path, to);
  } catch (e) {
    attachError(p, e, to);
  }
}

const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];

/** A host gives their agents a readable path. An invited member sends the image in the room.
 *  One paste at a time: an invited member's pictures are fitted again together on each. */
let pasting = Promise.resolve();
export function attachPngFiles(p: Project, picked: File[]): Promise<void> {
  const to = here(p);
  pasting = pasting.catch(() => {}).then(() => attachPngFilesNow(p, picked, to));
  return pasting;
}

async function attachPngFilesNow(p: Project, picked: File[], to: Spot) {
  const guest = isGuestIn(p.id);
  const stillInProject = () => state.projects.some(({ id }) => id === p.id) && isGuestIn(p.id) === guest;
  let failed: { error: unknown } | undefined;
  const added: RoomPicture[] = [];
  for (const file of picked) {
    if (!stillInProject()) return;
    try {
      // Match the native PNG save limit before copying bytes out of the browser.
      if (file.size > 20 * 1024 * 1024) throw new Error("Screenshots can be up to 20 MB.");
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (!PNG_SIGNATURE.every((byte, i) => bytes[i] === byte)) throw new Error("That screenshot isn't a readable PNG.");
      if (!stillInProject()) return;
      const png = toBase64(bytes);
      const name = file.name || "Screenshot.png";
      if (guest) added.push({ name, thumb: "", image: "", source: PNG_URL + png });
      else {
        const path = await call<string>("drawing_save", { png });
        if (!stillInProject()) return;
        await attach(p, path, to, name, true);
      }
    } catch (e) {
      failed = { error: e };
    }
  }
  if (added.length && stillInProject()) {
    try {
      await keepRoomPictures(p, added, stillInProject, to);
    } catch (e) {
      // One note at a time: a file that couldn't be read is named over the five-picture limit.
      failed ??= { error: e };
    }
  }
  if (failed && stillInProject()) attachError(p, failed.error, to);
}

/** Every picture goes in the one room message, so all of an invited member's, kept and `added`,
 *  are fitted again to their share of it, once per paste. Past ROOM_PICTURES the rest are refused. */
async function keepRoomPictures(p: Project, added: RoomPicture[], stillInProject: () => boolean, to: Spot) {
  const kept = attached(heldFor(p, to)).filter((f): f is RoomPicture => f.path === undefined);
  const taken = added.slice(0, Math.max(0, ROOM_PICTURES - kept.length));
  const pictures = [...kept, ...taken];
  if (taken.length) {
    const fitted = await fitRoomImages(pictures.map((f) => f.source ?? f.image));
    if (!stillInProject()) return;
    const refit = new Map(pictures.map((f, i) => {
      const again = { ...f, thumb: fitted[i], image: fitted[i] };
      firstAttached.set(again, first(f));
      return [f, again];
    }));
    const id = holding(p, to);
    // One removed while fitting stays removed.
    files.set(id, [...attached(id).map((f) => (f.path === undefined && refit.get(f)) || f), ...taken.map((f) => refit.get(f)!)]);
    attachedAgain(id, taken);
    notes.delete(id);
    render();
  }
  if (taken.length < added.length) throw new Error(TOO_MANY_PICTURES);
}

export async function attachFile(p: Project) {
  const to = here(p);
  if (notes.get(p.id)?.kind === "error") {
    notes.delete(p.id);
    render();
  }
  const picked = await open({ multiple: true, directory: false });
  const paths = picked === null ? [] : Array.isArray(picked) ? picked : [picked];
  for (const path of paths) await add(p, path, to);
}

/** Take a screenshot of any app for `p`. Without Screen Recording, macOS is asked for it (which
 *  lists Yoke in System Settings) and nothing is captured: it would be only the desktop picture. */
let capturing = false;
export async function screenshot(p: Project) {
  // One crosshair at a time: ⌘⇧2 or the button pressed again while dragging does nothing.
  if (capturing) return;
  capturing = true;
  const to = here(p);
  try {
    const access = await call<string>("screenshot_access").catch(() => "unavailable");
    if (access !== "not_granted") return await capture(p, to);
    const asked = await call<string>("screenshot_request_access").catch(() => "not_granted");
    if (asked !== "not_granted") return await capture(p, to);
    notes.set(heldFor(p, to), { kind: "denied", text: DENIED });
    render();
  } finally {
    capturing = false;
  }
}

async function capture(p: Project, to: Spot) {
  notes.delete(p.id);
  try {
    const path = await call<string | null>("screenshot_take");
    if (path) await add(p, path, to);
    else render();
  } catch (e) {
    const err = e as UiError;
    // Without the permission macOS hands back the desktop picture; the backend threw it away.
    notes.set(
      heldFor(p, to),
      err.kind === "screen-denied" ? { kind: "denied", text: DENIED } : { kind: "error", text: err.kind === "stopped" ? err.message : `Couldn't take a screenshot: ${why(err)}` },
    );
    render();
  }
}

/** What a sketch without a note is called. */
const UNNAMED = "Sketch feedback";
/** A sketch's draft as this Mac keeps it, with the chat channel it was drawn in. */
type KeptDraft = SketchDraft & { channel?: string };
/** Where each project's open sketch was started. */
const sketchedIn = new Map<string, Spot>();
/** The thread whose message box shows project `id`'s sketch. */
export const sketchPlace = (id: string) => sketchedIn.get(id)?.thread ?? "";
/** `channel` is the one `id`'s sketch was drawn in, wherever the box that shows it is. */
const drewIn = (id: string, channel: string) => void sketchedIn.set(id, { channel, thread: sketchPlace(id) });
export function moveSketch(id: string, thread: string) {
  const at = sketchedIn.get(id);
  if (at) sketchedIn.set(id, { ...at, thread });
}
/** What a sketch is called, attached or kept in the Library. */
const sketchName = (draft: SketchDraft) => draft.note.trim() || UNNAMED;

let canvasAdapter: () => Promise<CanvasAdapter> = loadAdapter;
/** Test hook: the canvas editor the Canvas dialog draws with. */
export function useCanvasAdapter(a: () => Promise<CanvasAdapter>) {
  canvasAdapter = a;
}

/** Where each of project `id`'s boxes, one per channel and thread, keeps what is attached. */
const boxesOf = (id: string) => [...files.keys()].filter((key) => key.split("\0")[0] === id);
/** Whether a message on its way carries `f`, which comes back with it if it isn't sent. */
let onItsWay = (_: DraftAttachment) => false;
export const trackSending = (carried: typeof onItsWay) => void (onItsWay = carried);
/** Whether `f` is the picture or the drawing of sketch `sketch`. */
const isSketch = (f: DraftAttachment, sketch: string) => !!f.path?.includes(`Sketch-${sketch}.`);

/** The channel whose box, or whose thread's, attached sketch `sketch` waits in: the chat can be in
 *  another by now. */
function channelOfSketch(p: Project, sketch: string): string | undefined {
  const box = boxesOf(p.id).find((key) => attached(key).some((f) => isSketch(f, sketch)));
  if (box === undefined) return undefined;
  const spot = box === p.id ? spotOf(p.id) : box.slice(p.id.length + 1);
  return spot.startsWith("#") ? spot.slice(1) : channelsWritten(box)[0];
}

/** Open the attached sketch `sketch` in the editor again, with its drawing and its note (`name`).
 *  Attaching the new version takes the place of the old one when that is still in the composer. */
export async function editSketch(p: Project, sketch: string, name: string) {
  const { thread } = here(p);
  const channel = channelOfSketch(p, sketch) ?? currentChannel(p.id);
  try {
    const scene = await call<string>("sketch_scene", { id: p.id, sketch });
    await draw(p, scene, channel, { sketch, note: name === UNNAMED ? "" : name, thread });
  } catch (e) {
    notes.set(heldFor(p, { channel, thread }), { kind: "error", text: `Couldn't open that sketch: ${why(e)}` });
    render();
  }
}

/** Draw on a canvas; Done attaches the drawing to `p`'s next message, Cancel (or Escape) drops it after asking.
 *  `start` is a scene to draw over (a picture to annotate) in place of a blank canvas; a sketch
 *  already under way is kept and shown instead. True when the canvas is opening on `start` (the inline
 *  sketch reports a later failure to load in its own status line). `from`: the attached sketch
 *  `start` is the drawing of, its note, and the thread whose box it was opened in. */
export async function draw(p: Project, start?: string, channel = currentChannel(p.id), from?: { sketch: string; note: string; thread: string }): Promise<boolean> {
  const to = { channel, thread: from?.thread ?? placeOf(p.id) };
  if (viewing(p.id)) {
    notes.set(p.id, { kind: "error", text: "Viewers can't attach sketches." });
    render();
    return false;
  }
  if (document.querySelector(".composer-wrap")) {
    // `image` is kept once attached, so a retry after the editable half failed attaches only that half.
    let frozen: { key: string; path: string; image?: Attachment } | null = null;
    // Told on the canvas's first use: only a sketch reopened here can be one whose channel nobody knows.
    trackUnplaced(unplacedTracker);
    const load = () => call<KeptDraft | null>("sketch_draft", { id: p.id, draft: null, clear: false });
    // A draft reopened from this Mac is for the channel it was drawn in, wherever the chat is now.
    const reopen = () => load().then((saved) => {
      if (draftInProgress(saved)) drewIn(p.id, saved!.channel ?? UNPLACED);
      return saved;
    });
    // A sketch already under way stays the channel's it was started in.
    if (!sketchInProgress(p.id) || !sketchedIn.has(p.id)) sketchedIn.set(p.id, to);
    // The one sketch comes to the box it was asked for in, while that is the one shown.
    else if (placeOf(p.id) === to.thread) moveSketch(p.id, to.thread);
    let seed: SketchDraft | null = null;
    if (start !== undefined) {
      // A saved draft this window can't read is still someone's sketch: keep it.
      // Asked again after the read: the open sketch may have been drawn on meanwhile.
      const kept = sketchInProgress(p.id) || await load().then(draftInProgress).catch(() => true) || sketchInProgress(p.id);
      if (!kept) discardSketch(p.id);
      if (kept) notes.set(heldFor(p, to), { kind: "error", text: `Attach the sketch you started first, or clear it and its note, then ${from ? "edit this one" : "annotate the image"}.` });
      else seed = { scene: start, note: from?.note ?? "" };
      // A new version of a sketch whose channel nobody knows is one too.
      if (seed && from && boxesOf(p.id).some((box) => attached(box).some((f) => isSketch(f, from.sketch) && unplaced.has(first(f))))) drewIn(p.id, UNPLACED);
    }
    /** The attached sketch the next Attach takes the place of: only the one this editor opened on. */
    let replaces = seed ? from?.sketch : undefined;
    openInlineSketch(p.id, {
      load: () => (seed ? Promise.resolve(seed) : reopen()),
      seeded: !!seed,
      save: draft => {
        const drawnIn = sketchedIn.get(p.id)?.channel;
        const kept: KeptDraft | null = draft && drawnIn && drawnIn !== UNPLACED ? { ...draft, channel: drawnIn } : draft;
        return call("sketch_draft", { id: p.id, draft: kept, clear: draft === null });
      },
      history: {
        list: () => call<SketchHistoryItem[]>("sketch_history", { id: p.id }),
        keep: async (keep, thumb) => call<{ id: string }>("sketch_history_keep", { id: p.id, keep, thumb: await blobToBase64(thumb) }),
        scene: entry => call<string>("sketch_history_scene", { id: p.id, entry }),
        remove: entry => call("sketch_history_remove", { id: p.id, entry }),
        restore: entry => call("sketch_history_restore", { id: p.id, entry }),
        removed: () => call<RemovedSketch[]>("sketch_history_removed", { id: p.id }),
      },
      reopened: () => {
        replaces = undefined;
        // The history doesn't say which channel a past sketch was drawn in.
        drewIn(p.id, UNPLACED);
      },
      snapshot: (draft, png) => keepSketchSnapshot(p.id, sketchName(draft), png),
      adapter: () => canvasAdapter(),
      changed: render,
      running: () => connectionsRunning(),
      attach: async (draft, png) => {
        if (viewing(p.id)) throw new Error("Viewers can't attach sketches.");
        const key = JSON.stringify(draft);
        if (frozen?.key !== key) frozen = { key, path: await call<string>("drawing_save", { png: await blobToBase64(png), scene: draft.scene }) };
        if (!connectionsRunning()) throw new Error("stopped");
        // A joined project takes the picture alone, inside the message; the editable sketch stays on this Mac.
        const drawnIn = sketchedIn.get(p.id) ?? to;
        const unknown = drawnIn.channel === UNPLACED;
        // One whose channel nobody knows counts as written in the channel on screen as it is
        // attached, and Send asks where it goes.
        // The box on screen, which shows the sketch, takes it wherever it was drawn.
        const writtenIn = (): Spot => ({ ...drawnIn, box: currentChannel(p.id), ...(unknown ? { channel: currentChannel(p.id) } : {}) });
        if (isGuestIn(p.id)) return await attach(p, frozen.path, writtenIn(), sketchName(draft), false, unknown);
        const image = frozen.image ??= await call<Attachment>("chat_attach", { id: p.id, path: frozen.path });
        if (!connectionsRunning()) throw new Error("stopped");
        const editable = await call<Attachment>("chat_attach", { id: p.id, path: frozen.path.replace(/\.png$/, ".excalidraw") });
        image.name = sketchName(draft);
        image.sketch = /Sketch-([^/]+)\.png$/.exec(frozen.path)?.[1];
        if (unknown) [image, editable].forEach((f) => unplaced.add(f));
        const id = holding(p, { ...writtenIn(), thread: sketchPlace(p.id) });
        const old = (f: DraftAttachment) => !!replaces && isSketch(f, replaces);
        const at = attached(id).findIndex(old);
        const kept = attached(id).filter((f) => !old(f));
        files.set(id, at < 0 ? adding(adding(kept, image), editable) : [...kept.slice(0, at), image, editable, ...kept.slice(at)]);
        // The box on screen can be another channel's than the one the old version is in.
        const left = (f: DraftAttachment) => old(f) && !onItsWay(f);
        for (const box of boxesOf(p.id)) if (box !== id && attached(box).some(left)) files.set(box, attached(box).filter((f) => !left(f)));
        attachedAgain(id, [image]);
        notes.delete(id);
        render();
        if (image.sketch) keepAttachedSketch(p.id, image.sketch, image.name);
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
      await attach(p, path, to);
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
      status.textContent = `Couldn't attach the drawing: ${why(e)}`;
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
    status.textContent = `Couldn't open the canvas: ${why(e)}`;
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
    const sketch = f.path === undefined ? undefined : f.sketch;
    if (f.thumb) return attachmentTile({ project: p.id, name: f.name, picture: f.thumb, large: f.image, pdf: !!f.path && /\.pdf$/i.test(f.path), path: f.path, remove, edit: sketch ? () => void editSketch(p, sketch, f.name) : undefined });
    return h("span", { class: "attach-chip", title: f.path ?? f.name }, h("span", { class: "attach-name" }, f.name), remove);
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
      button("Open System Settings", () => void call("screenshot_open_settings").catch(() => {}), "btn primary"),
      iconButton(X, "Not now", () => (notes.delete(p.id), render()), "attach-x"),
    );
  }
  return noteEl;
}

/** What a restart took out of the box, to attach again. */
export function lostNote(p: Project): HTMLElement | null {
  const names = lostIn(p.id);
  return names.length
    ? h("p", { class: "attach-note error", role: "status" }, `Yoke restarted, and attachments aren't kept. Attach again: ${names.join(", ")}`, iconButton(X, "Dismiss", () => (lost.delete(p.id), render()), "attach-x"))
    : null;
}

/** Test hook: forget everything attached. */
export function resetAttachments() {
  dropSketches(new Set());
  files.clear();
  notes.clear();
  lost.clear();
}
