// The composer's Attach file, Screenshot and Canvas icons, what is attached to the next message (inside
// the message box, images as thumbnails), and the notes above the box about attaching. Each
// project keeps its own, like its draft.
import { used } from "../called";
import { open } from "@tauri-apps/plugin-dialog";
import { heldAt, placeOf } from "../threadOpen";
import { Paperclip, SquareDashed, X } from "lucide";
import { loadAdapter, type CanvasAdapter } from "../canvas/adapter";
import { openInlineSketch, discardSketch, draftInProgress, dropSketches, sketchInProgress, type RemovedSketch, type SketchDraft, type SketchHistoryItem } from "./inlineSketch";
import { connectionsRunning } from "../stopSignal";
import { keepAttachedSketch } from "./keepInLibrary";
import { keptInLibrary } from "./libraryView";
import { libraryRights, MAX_BYTES, soundType, type LibraryItem } from "../libraryLogic";
import { call, render, state } from "../app";
import { adding, withAttachments, type Attachment, type DraftAttachment, type RoomPicture } from "../attachLogic";
import { blobToBase64, PNG_URL, toBase64 } from "../base64";
import { h } from "../dom";
import { dmGroups, dmPeople, sketchSender, sketchSent } from "../sketchDm";
import { sendBox } from "../sketchSend";
import { toast } from "./toast";
import { plainWords, type Project, type UiError } from "../logic";
import { CanvasIcon, iconButton } from "./icons";
import { attachmentTile } from "./attachmentTile";
import { UNPLACED, channelsOf, currentChannel, trackUnplaced, wroteIn } from "./channelsPanel";
import { keepSketchSnapshot } from "./keepInLibrary";
import { isGuestIn, joinedIn, roleIn } from "../role";
import { browserGuest } from "../platform";
import { fitRoomImages, ROOM_PICTURES, TOO_MANY_PICTURES } from "../roomImage";
import { screenSettingsButton } from "../screenAccess";
import { channelGone, channelName, showChannel, waitingWords } from "./channelsPanel";

const files = new Map<string, DraftAttachment[]>();
/** What the strip says besides the files: why something failed, or the Screen Recording card. */
interface Note {
  kind: "error" | "denied";
  text: string;
}
const notes = new Map<string, Note>();
/** Why recordings dropped on the box weren't added. Apart from `notes`, so that a picture attached or
 *  failing beside one doesn't hide it, nor the other way round. */
const soundNotes = new Map<string, Note>();
const why = (e: unknown) => plainWords(call, e, { from: "the project's Mac", failed: "something went wrong." });
const DENIED = "Turn on Screen Recording for Yoke, then reopen Yoke.";

const attached = (id: string) => files.get(id) ?? [];
/** An invited member's picture fitted again on a later paste, and the one it was first attached
 *  as, so a message sent before that paste still clears it. */
const firstAttached = new WeakMap<DraftAttachment, DraftAttachment>();
const first = (f: DraftAttachment) => firstAttached.get(f) ?? f;
/** The channel each attached sketch was drawn in, or the one chosen for it since; `UNPLACED` when
 *  nobody knows: a draft or a past sketch kept before its channel was. */
const sketchChannels = new WeakMap<DraftAttachment, string>();
/** Whether `f` is a sketch nobody knows the channel of, written in none until the person chooses where it goes. */
export const isUnplaced = (f: DraftAttachment) => sketchChannels.get(first(f)) === UNPLACED;
const unplacedTracker = {
  attached: (id: string) => attached(id).some(isUnplaced),
  place: (id: string, channel: string) => attached(id).forEach((f) => sketchChannels.has(first(f)) && sketchChannels.set(first(f), channel)),
};

/** Whether project `id`'s message box, in its channel or any of its threads, holds the file `path`,
 *  which the Library kept a copy of. A sketch attached for another Mac has a path there, so it goes by its id. */
export function inMessageBox(id: string, path: string): boolean {
  return [...files].some(([held, list]) => held.split("\0")[0] === id
    && list.some((f) => f.path !== undefined && (f.path === path || (!!f.sketch && path.endsWith(`/Sketch-${f.sketch}.png`)))));
}

/** What `id`'s next message carries: the words, then what's attached, and the attachments it took. */
export function messageFor(id: string, text: string, exclude: readonly DraftAttachment[] = []): Outgoing {
  const sent = attached(id).filter((f) => !exclude.includes(f));
  return { message: withAttachments(text, sent), sent, note: notes.get(id), soundNote: soundNotes.get(id) };
}

/** A Viewer in a joined project only views it. */
export const viewing = (id: string) => isGuestIn(id) && joinedIn(id)?.access === "viewer";

export interface Outgoing {
  message: string;
  sent: DraftAttachment[];
  /** The note showing when the message was built; one raised since stays. */
  note?: Note;
  soundNote?: Note;
}

/** The message went: what it carried is no longer pending; anything attached since stays. */
export function sentWith(id: string, { sent, note, soundNote }: Outgoing) {
  if (soundNote && soundNotes.get(id) === soundNote) soundNotes.delete(id);
  if (note && notes.get(id) === note) notes.delete(id);
  const gone = new Set(sent.map(first));
  const left = attached(id).filter((f) => !gone.has(first(f)));
  if (left.length) files.set(id, left);
  else files.delete(id);
}

/** For the message box, which has attachments of its own in each thread. */
export function swapAttachments(swap: <T>(map: Map<string, T>) => void) {
  swap(files);
  swap(notes);
  swap(soundNotes);
}

export function dropAttachments(keep: Set<string>) {
  dropSketches(keep);
  for (const id of files.keys()) if (!keep.has(id.split("\0")[0])) files.delete(id);
  for (const map of [notes, soundNotes]) for (const id of map.keys()) if (!keep.has(id.split("\0")[0])) map.delete(id);
}

/** The channel on screen, and the thread the box writes in, when the person asked for something:
 *  attaching takes a while, and the chat can show another by then. A sketch whose channel nobody
 *  knows has `UNPLACED` for one. */
export interface Spot { channel: string; thread: string }
const here = (p: Project): Spot => ({ channel: currentChannel(p.id), thread: placeOf(p.id) });
/** Where the box at `to` keeps what is attached, which is about to change. */
function holding(p: Project, to: Spot): string {
  const id = heldAt(p.id, to.thread);
  // One that nobody knows says nothing of where the message was written: Send asks about it.
  if (to.channel !== UNPLACED) wroteIn(id, to.channel);
  return id;
}

/** Attach `path` to the project's next message from `to`; throws when it can't be. In a joined
 *  project the picture goes inside the message, as a pasted one does. */
async function attach(p: Project, path: string, to: Spot, name?: string, onPasteChain = false) {
  const a = await call<Attachment>("chat_attach", { id: p.id, path });
  if (isGuestIn(p.id)) return keepInRoom(p, a, name ?? a.name, to, onPasteChain);
  keepAttachment(p, name ? { ...a, name } : a, to);
}

/** Attach `a`'s picture as it travels in a joined project's room: inside the message, fitted with
 *  the others to one room message, as a pasted one is. Nothing is attached once the project is
 *  gone or this window no longer joins it. */
async function keepInRoom(p: Project, a: Pick<Attachment, "image">, name: string, to: Spot, onPasteChain = false) {
  if (!a.image) throw new Error("Only pictures can be attached in a project you joined.");
  const picture = { name, thumb: "", image: "", source: a.image };
  if (to.channel === UNPLACED) sketchChannels.set(picture, UNPLACED);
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
  notes.delete(id);
  render();
}

function attachError(p: Project, error: unknown, to: Spot) {
  notes.set(heldAt(p.id, to.thread), { kind: "error", text: `Couldn't attach that: ${why(error)}` });
  render();
}

async function add(p: Project, path: string, to: Spot) {
  try {
    await attach(p, path, to);
  } catch (e) {
    attachError(p, e, to);
  }
}

export const isPng = (f: File) => f.type === "image/png" || /\.png$/i.test(f.name);
const MAX_PNG = 20 * 1024 * 1024;
const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];

/** A host gives their agents a readable path. An invited member sends the image in the room.
 *  One paste at a time: an invited member's pictures are fitted again together on each. */
let pasting = Promise.resolve();
export function attachPngFiles(p: Project, picked: File[], to = here(p), refused = (e: unknown) => attachError(p, e, to)): Promise<void> {
  pasting = pasting.catch(() => {}).then(() => attachPngFilesNow(p, picked, to, refused));
  return pasting;
}

async function attachPngFilesNow(p: Project, picked: File[], to: Spot, refused: (e: unknown) => void) {
  const guest = isGuestIn(p.id);
  const stillInProject = () => state.projects.some(({ id }) => id === p.id) && isGuestIn(p.id) === guest;
  let failed: { error: unknown } | undefined;
  const added: RoomPicture[] = [];
  for (const file of picked) {
    if (!stillInProject()) return;
    try {
      // Match the native PNG save limit before copying bytes out of the browser.
      if (file.size > MAX_PNG) throw new Error("Screenshots can be up to 20 MB.");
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
  if (failed && stillInProject()) refused(failed.error);
}

/** Attach files dropped on the message box as Attach a file does, by the paths macOS gave for the drop.
 *  A PNG goes as a pasted one: a screenshot dragged as it is taken is gone from its path soon after.
 *  In a joined project any picture goes inside the message, so its path isn't asked for. */
export async function attachDropped(p: Project, dropped: File[]) {
  const to = here(p);
  const pasted = (f: File) => isPng(f) && f.size <= MAX_PNG;
  const others = dropped.filter((f) => !pasted(f));
  const guest = isGuestIn(p.id);
  // Asked at once: the paths are kept only for a moment.
  const asked = others.length && !guest ? call<(string | null)[]>("dropped_paths", { id: p.id, names: others.map((f) => f.name) }).catch(() => []) : [];
  notes.delete(heldAt(p.id, to.thread));
  const failed: string[] = [];
  const refuse = (f: File, e: unknown) => void failed.push(`Couldn't attach ${f.name}: ${why(e)}`);
  // One at a time, so each that is refused is named.
  for (const f of dropped.filter(pasted)) await attachPngFiles(p, [f], to, (e) => refuse(f, e));
  const paths = await asked;
  for (const [i, f] of others.entries()) {
    const path = paths[i];
    try {
      if (guest) {
        const picture = f.type.startsWith("image/");
        if (picture && f.size > MAX_PNG) throw new Error("Pictures can be up to 20 MB.");
        await keepInRoom(p, { image: picture ? `data:${f.type};base64,${await blobToBase64(f)}` : undefined }, f.name, to);
      } else if (path) await attach(p, path, to);
      else throw new Error("Yoke can't tell where it is on this Mac. Save it, then use Attach a file.");
    } catch (e) {
      refuse(f, e);
    }
  }
  const text = failed.join(" ");
  if (text) notes.set(heldAt(p.id, to.thread), { kind: "error", text });
  render();
}

/** Every picture goes in the one room message, so all of an invited member's, kept and `added`,
 *  are fitted again to their share of it, once per paste. Past ROOM_PICTURES the rest are refused. */
async function keepRoomPictures(p: Project, added: RoomPicture[], stillInProject: () => boolean, to: Spot) {
  const kept = attached(heldAt(p.id, to.thread)).filter((f): f is RoomPicture => f.path === undefined);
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
    notes.delete(id);
    render();
  }
  if (taken.length < added.length) throw new Error(TOO_MANY_PICTURES);
}

/** Put the recordings among `picked` in the Library, one at a time, and have `mention` name each kept
 *  one in the message box they were dropped on. False when none of them is a recording. */
export function addRecordings(p: Project, picked: File[], mention: (item: LibraryItem, to: Spot) => void): boolean {
  const sounds = picked.flatMap((file) => {
    const mime = soundType(file);
    return mime ? [{ file, mime }] : [];
  });
  if (!sounds.length) return false;
  void keepRecordings(p, sounds, mention, here(p));
  return true;
}

async function keepRecordings(p: Project, sounds: { file: File; mime: string }[], mention: (item: LibraryItem, to: Spot) => void, to: Spot) {
  const say = (problems: string[]) => {
    const id = heldAt(p.id, to.thread);
    if (problems.length) soundNotes.set(id, { kind: "error", text: problems.join(" ") });
    else soundNotes.delete(id);
    render();
  };
  if (browserGuest || !libraryRights(roleIn(p.id), joinedIn(p.id)?.access).add) return say(["You can't add recordings to this project's Library."]);
  // Everyone in the project sees its Library, whoever the channel is for.
  const channel = channelsOf(p.id).channels.find((c) => c.id === to.channel);
  // One taken away while on screen may have been private.
  if (!channel) return say(["This channel isn't yours to write in any more, so the recording wasn't added. Open another channel and drop it there."]);
  if (channel.people) {
    return say([`Recordings are kept in the Library, which everyone in the project can see, so one can't be added from a private channel.${isGuestIn(p.id) ? "" : " Use Attach a file instead."}`]);
  }
  say([]);
  // A message gives an agent the file of an item it names only from the host, to an agent on this Mac.
  const unread = isGuestIn(p.id) ? " Naming it in your message doesn't give the agents the file, so they may not be able to open it."
    : p.kitchen.host !== "local" ? ` This project's agents are on ${p.kitchen.host} and can't open it there: use Attach a file to send it to them.` : "";
  const problems: string[] = [];
  for (const { file, mime } of sounds) {
    if (file.size > MAX_BYTES) {
      problems.push(`${file.name} is too big for the Library (25 MB at most).`);
      continue;
    }
    toast(`Adding ${file.name} to the Library…`, { plain: true });
    try {
      const item = await call<LibraryItem>("library_add", { id: p.id, item: { kind: "file", title: file.name, mime, data: await blobToBase64(file) } });
      if (!state.projects.some(({ id }) => id === p.id)) return;
      keptInLibrary(p.id, item);
      mention(item, to);
      toast(`Added ${item.title} to the Library.${unread}`, { plain: true });
    } catch (e) {
      problems.push(`Couldn't add ${file.name}: ${why(e)}`);
    }
  }
  if (!problems.length || !state.projects.some(({ id }) => id === p.id)) return;
  // A reason another drop gave meanwhile stays.
  const since = soundNotes.get(heldAt(p.id, to.thread));
  say(since ? [since.text, ...problems] : problems);
}

export async function attachFile(p: Project) {
  const to = here(p);
  const told = soundNotes.delete(p.id);
  if (notes.get(p.id)?.kind === "error") {
    notes.delete(p.id);
    render();
  } else if (told) render();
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
    notes.set(heldAt(p.id, to.thread), { kind: "denied", text: DENIED });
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
      heldAt(p.id, to.thread),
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
  if (!at) return;
  sketchedIn.set(id, { ...at, thread });
  // An error already noted there isn't this sketch's, which would show it as its own.
  const box = heldAt(id, thread);
  if (notes.get(box)?.kind === "error") notes.delete(box);
}
/** What a sketch is called, attached or kept in the Library. */
const sketchName = (draft: SketchDraft) => draft.note.trim() || UNNAMED;

let canvasAdapter: () => Promise<CanvasAdapter> = loadAdapter;
/** Test hook: the canvas editor a sketch is drawn with. */
export function useCanvasAdapter(a: () => Promise<CanvasAdapter>) {
  canvasAdapter = a;
}

/** Whether `f` is the picture or the drawing of sketch `sketch`. */
const isSketch = (f: DraftAttachment, sketch: string) => !!f.path?.includes(`Sketch-${sketch}.`);

/** Open the attached sketch `sketch` in the editor again, with its drawing and its note (`name`).
 *  Attaching the new version takes the place of the old one when that is still in the composer. */
export async function editSketch(p: Project, sketch: string, name: string) {
  const { channel, thread } = here(p);
  try {
    const scene = await call<string>("sketch_scene", { id: p.id, sketch });
    await draw(p, scene, channel, { sketch, note: name === UNNAMED ? "" : name, thread });
  } catch (e) {
    notes.set(heldAt(p.id, thread), { kind: "error", text: `Couldn't open that sketch: ${why(e)}` });
    render();
  }
}

/** Draw on a canvas over the whole window, to send in `p`'s chat or to people in it.
 *  `start` is a scene to draw over (a picture to annotate) in place of a blank canvas; a sketch
 *  already under way is kept and shown instead. True when the canvas is opening on `start` (the inline
 *  sketch reports a later failure to load in its own status line). `from`: the attached sketch
 *  `start` is the drawing of, its note, and the thread whose box it was opened in. */
export async function draw(p: Project, start?: string, channel = currentChannel(p.id), from?: { sketch: string; note: string; thread: string }): Promise<boolean> {
  // The list of threads has no message box to draw over: the channel behind it does.
  const unboxed = !document.querySelector(".composer-wrap");
  const to = { channel, thread: from?.thread ?? (unboxed ? "" : placeOf(p.id)) };
  if (viewing(p.id)) {
    notes.set(p.id, { kind: "error", text: "Viewers can't attach sketches." });
    render();
    return false;
  }
  if (unboxed) showChannel(p.id, channel);
  // The sketch shows an error noted while it is open, not one from before it.
  const box = heldAt(p.id, to.thread);
  if (notes.get(box)?.kind === "error") notes.delete(box);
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
  else if (unboxed || placeOf(p.id) === to.thread) moveSketch(p.id, to.thread);
  let seed: SketchDraft | null = null;
  if (start !== undefined) {
    // A saved draft this window can't read is still someone's sketch: keep it.
    // Asked again after the read: the open sketch may have been drawn on meanwhile.
    const kept = sketchInProgress(p.id) || await load().then(draftInProgress).catch(() => true) || sketchInProgress(p.id);
    if (!kept) discardSketch(p.id);
    if (kept) notes.set(heldAt(p.id, to.thread), { kind: "error", text: `Send the sketch you started first, or clear it and its note, then ${from ? "edit this one" : "sketch on the image"}.` });
    else seed = { scene: start, note: from?.note ?? "" };
    // A new version of an attached sketch is for the same channel, wherever the chat is now, or for
    // one nobody knows.
    const old = seed && from && attached(heldAt(p.id, to.thread)).find((f) => isSketch(f, from.sketch));
    const was = old ? sketchChannels.get(first(old)) : undefined;
    if (was !== undefined) drewIn(p.id, was);
  }
  /** The attached sketch the next Attach takes the place of: only the one this editor opened on. */
  let replaces = seed ? from?.sketch : undefined;
  const sendDm = sketchSender(p);
  openInlineSketch(p.id, {
    load: () => (seed ? Promise.resolve(seed) : reopen()),
    seeded: !!seed,
    save: draft => {
      const drawnIn = sketchedIn.get(p.id)?.channel;
      const kept: KeptDraft | null = draft && drawnIn && drawnIn !== UNPLACED ? { ...draft, channel: drawnIn } : draft;
      return call("sketch_draft", { id: p.id, draft: kept, clear: draft === null });
    },
    past: () => { void import("./libraryView").then(({ openSketchLibrary }) => openSketchLibrary(p.id)); },
    history: {
      list: () => call<SketchHistoryItem[]>("sketch_history", { id: p.id }),
      keep: async (keep, thumb) => call<{ id: string }>("sketch_history_keep", { id: p.id, keep, thumb: await blobToBase64(thumb) }),
      scene: entry => call<string>("sketch_history_scene", { id: p.id, entry }),
      remove: entry => call("sketch_history_remove", { id: p.id, entry }),
      restore: entry => call("sketch_history_restore", { id: p.id, entry }),
      removed: () => call<RemovedSketch[]>("sketch_history_removed", { id: p.id }),
    },
    channel: () => sketchedIn.get(p.id)?.channel || undefined,
    reopened: (item) => {
      replaces = undefined;
      drewIn(p.id, item.channel ?? UNPLACED);
    },
    snapshot: (draft, png) => keepSketchSnapshot(p.id, sketchName(draft), png),
    adapter: () => canvasAdapter(),
    changed: render,
    // Back to where the sketch was started, though the chat may show another channel by now.
    // Not from a thread: the picture is in its box, which another channel would close.
    attached: (draft) => {
      const from = sketchedIn.get(p.id) ?? to;
      if (!from.thread && from.channel !== currentChannel(p.id) && !channelGone(p.id, from.channel)) showChannel(p.id, from.channel);
      const box = heldAt(p.id, from.thread);
      // One whose channel nobody knows waits in the message box while that asks where it goes.
      if (unplacedTracker.attached(box) && waitingWords(p.id)) return;
      // A sketch is a picture and its drawing, or the picture alone in a joined project.
      const alone = attached(box).length === (isGuestIn(p.id) ? 1 : 2);
      if (!alone || !sendBox(p.id, from.thread, draft.note.trim())) toast("Your sketch is waiting in its message box. Press Send there when it's ready.");
    },
    dm: {
      people: () => dmPeople(p),
      groups: (people) => dmGroups(p, people),
      send: (draft, png, people) => sendDm(draft, sketchName(draft), png, people),
      sent: (people) => sketchSent(p, people),
    },
    place: () => {
      const from = sketchedIn.get(p.id) ?? to;
      // A thread's box is the channel's on screen, wherever the sketch was drawn.
      const at = from.thread ? currentChannel(p.id) : from.channel;
      return channelGone(p.id, at) ? null : `${from.thread ? "a thread in " : ""}#${channelName(p.id, at)}`;
    },
    problem: () => {
      const note = notes.get(p.id);
      return note?.kind === "error" ? note.text : null;
    },
    closed: () => document.querySelector<HTMLElement>(".composer-wrap .vc-text")?.focus(),
    running: () => connectionsRunning(),
    attach: async (draft, png) => {
      if (viewing(p.id)) throw new Error("Viewers can't attach sketches.");
      const key = JSON.stringify(draft);
      if (frozen?.key !== key) frozen = { key, path: await call<string>("drawing_save", { png: await blobToBase64(png), scene: draft.scene }) };
      if (!connectionsRunning()) throw new Error("stopped");
      // A joined project takes the picture alone, inside the message; the editable sketch stays on this Mac.
      const drawnIn = sketchedIn.get(p.id) ?? to;
      if (isGuestIn(p.id)) {
        await attach(p, frozen.path, drawnIn, sketchName(draft));
        used("sketch_attached");
        return;
      }
      const image = frozen.image ??= await call<Attachment>("chat_attach", { id: p.id, path: frozen.path });
      if (!connectionsRunning()) throw new Error("stopped");
      const editable = await call<Attachment>("chat_attach", { id: p.id, path: frozen.path.replace(/\.png$/, ".excalidraw") });
      image.name = sketchName(draft);
      image.sketch = /Sketch-([^/]+)\.png$/.exec(frozen.path)?.[1];
      [image, editable].forEach((f) => sketchChannels.set(f, drawnIn.channel));
      const id = holding(p, { ...drawnIn, thread: sketchPlace(p.id) });
      const old = (f: DraftAttachment) => !!replaces && isSketch(f, replaces);
      const at = attached(id).findIndex(old);
      const kept = attached(id).filter((f) => !old(f));
      files.set(id, at < 0 ? adding(adding(kept, image), editable) : [...kept.slice(0, at), image, editable, ...kept.slice(at)]);
      notes.delete(id);
      render();
      if (image.sketch) keepAttachedSketch(p.id, image.sketch, image.name);
    },
  });
  return !!seed;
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
  const sound = soundNotes.get(p.id);
  const soundEl = sound ? h("p", { class: "attach-note error", role: "status" }, sound.text) : null;
  if (!note) return soundEl;
  let noteEl: HTMLElement | null = null;
  if (note?.kind === "error") noteEl = h("p", { class: "attach-note error", role: "status" }, note.text);
  if (note?.kind === "denied") {
    noteEl = h(
      "div",
      { class: "attach-note permission", role: "status" },
      h("p", {}, note.text),
      screenSettingsButton(call),
      iconButton(X, "Not now", () => (notes.delete(p.id), render()), "attach-x"),
    );
  }
  return soundEl ? h("div", {}, soundEl, noteEl) : noteEl;
}

/** Test hook: forget everything attached. */
export function resetAttachments() {
  dropSketches(new Set());
  files.clear();
  notes.clear();
  soundNotes.clear();
}
