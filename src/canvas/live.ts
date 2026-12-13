// The room's live canvases on this Mac, loaded with the canvas code. The host
// keeps one CanvasRoom per project with a room; a guest keeps one for the room
// it joined. Parts arrive through Rust (room_canvas_take, guest_canvas_take)
// when it says some came in, and go out through room_canvas_send or
// guest_canvas_send. Only a canvas already added to its bead is shared: the
// host refuses any other, so a guest can't make files on the host's Mac.
import { loadAdapter } from "./adapter";
import { attachedCanvases } from "./canvasLogic";
import { CanvasRoom, type El, type Files, type Incoming, type Part, type SharedCanvas } from "./canvasSync";
import { picture, type Call, type LivePanel } from "./panel";

/** How long the host trusts what a bead's comments said about its canvases. */
const ADDED_MS = 5000;
const addedCache = new Map<string, { at: number; ids: Promise<string[]> }>();
/** Counts the room's saves of each canvas, so a picture knows when its scene is no longer the latest. */
const pictureTurn = new Map<string, number>();
let turns = 0;

const hosts = new Map<string, CanvasRoom>();
let guest: CanvasRoom | null = null;
/** What the guest's window last saw, so a canvas opened while the host is away starts knowing it. */
let hostOnline = true;
const listeners = new Set<(message: string) => void>();
const problem = (message: string) => listeners.forEach((f) => f(message));

/** `bead/canvas` as its parts. */
function key(doc: string): { bead: string; canvas: string } {
  const at = doc.indexOf("/");
  return { bead: doc.slice(0, at), canvas: doc.slice(at + 1) };
}

/** The canvases added to `bead` of project `id`: the ones its comments name. Read
 *  at most every few seconds, so a stream of parts for a canvas it lacks costs one read. */
function added(id: string, call: Call, bead: string): Promise<string[]> {
  const k = `${id}/${bead}`;
  const hit = addedCache.get(k);
  if (hit && Date.now() - hit.at < ADDED_MS) return hit.ids;
  const ids = call<{ comments: { text: string }[] }>("bead_show", { id, bead }).then((d) => attachedCanvases(bead, d.comments));
  // Past this many beads the oldest answer goes; it's read again when next asked.
  addedCache.delete(k);
  if (addedCache.size >= 200) addedCache.delete(addedCache.keys().next().value!);
  addedCache.set(k, { at: Date.now(), ids });
  ids.catch(() => addedCache.get(k)?.ids === ids && addedCache.delete(k));
  return ids;
}

/** A canvas was just added to `bead`: read its comments afresh next time. */
export function forgetAdded(id: string, bead: string) {
  addedCache.delete(`${id}/${bead}`);
}

/** Save a canvas no tab shows. Its picture for agents follows on its own, so a slow
 *  one never holds up the next save; the save already took the old picture away. */
async function saveShared(id: string, call: Call, doc: string, scene: string, empty: boolean) {
  const k = key(doc);
  const at = `${id}/${doc}`;
  // From one counter for every canvas, so a turn never repeats after a closed room forgets its own.
  const turn = ++turns;
  pictureTurn.set(at, turn);
  await call("canvas_save", { id, ...k, scene, empty, linked: true });
  if (empty) return;
  const latest = () => pictureTurn.get(at) === turn;
  void loadAdapter()
    .then((lib) => (latest() ? picture(lib, scene) : null))
    // A picture of a scene saved over since would sit beside the newer one.
    .then((png) => png && latest() && call("canvas_picture", { id, ...k, png }))
    .catch(() => {});
}

function hostRoom(id: string, call: Call): CanvasRoom {
  let r = hosts.get(id);
  if (!r) {
    r = new CanvasRoom(
      { send: (parts) => call("room_canvas_send", { id, parts }) },
      "host",
      async (doc) => {
        const k = key(doc);
        if (!(await added(id, call, k.bead)).includes(k.canvas)) throw new Error("that canvas isn't added to its task");
        return call<string | null>("canvas_load", { id, ...k });
      },
      (doc, scene, empty) => saveShared(id, call, doc, scene, empty),
      problem,
      true,
      (bead) => added(id, call, bead),
    );
    hosts.set(id, r);
  }
  return r;
}

function guestRoom(call: Call): CanvasRoom {
  guest ??= new CanvasRoom({ send: (parts) => call("guest_canvas_send", { parts }) }, "guest", undefined, undefined, problem, hostOnline);
  return guest;
}

/** The host closed project `id`'s room: its canvases are no longer shared, and a
 *  room opened later starts again from the files. */
export function hostClosed(id: string) {
  hosts.delete(id);
  for (const k of [...pictureTurn.keys()]) if (k.startsWith(`${id}/`)) pictureTurn.delete(k);
}

/** Take in the parts guests sent for project `id`'s canvases. */
export async function hostTake(id: string, call: Call) {
  const parts = await call<Incoming[]>("room_canvas_take", { id });
  if (parts.length) await hostRoom(id, call).receive(parts);
}

/** Take in the parts the host sent; after a reconnect, sync every open canvas. */
export async function guestTake(call: Call) {
  const { parts, resync } = await call<{ parts: Part[]; resync: boolean }>("guest_canvas_take");
  if (resync) guest?.resync();
  if (parts.length) await guestRoom(call).receive(parts);
}

export function guestHostOnline(on: boolean) {
  hostOnline = on;
  guest?.setHostOnline(on);
}

function panel(room: CanvasRoom, doc: string, saves: boolean): LivePanel {
  let canvas: SharedCanvas | null = null;
  let shown = false;
  return {
    saves,
    async initial() {
      canvas = await room.open(doc);
      room.show(doc, true);
      shown = true;
      return canvas.elements.size || canvas.files.size ? canvas.text() : null;
    },
    link: {
      edit: (elements, files) => canvas?.edit(elements as El[], files as Files),
      onRemote: (f) => {
        if (!canvas) return () => {};
        const stop = canvas.onRemote(f);
        // What arrived after `initial` read the canvas but before the editor listened: the
        // whole canvas, which the editor merges by version, so what it already shows stays.
        const { elements, files } = canvas.scene();
        if (elements.length || Object.keys(files).length) f(elements, files);
        return stop;
      },
    },
    problems(f) {
      listeners.add(f);
      return () => listeners.delete(f);
    },
    close() {
      if (shown) room.show(doc, false);
      shown = false;
    },
  };
}

/** A tab on the host's Mac showing canvas `canvas` of `bead`, added to it, in a project with a room. */
export function hostPanel(id: string, call: Call, bead: string, canvas: string): LivePanel {
  return panel(hostRoom(id, call), `${bead}/${canvas}`, true);
}

/** A canvas tab on a guest's Mac. */
export function guestPanel(call: Call, bead: string, canvas: string): LivePanel {
  return panel(guestRoom(call), `${bead}/${canvas}`, false);
}

/** On a guest's Mac: the canvases added to `bead`, as the host says, or null when it didn't answer. */
export function guestCanvases(call: Call, bead: string): Promise<string[] | null> {
  return guestRoom(call).canvases(bead);
}
