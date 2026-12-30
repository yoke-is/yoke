// The room's live canvases on this Mac, loaded with the canvas code. The host
// keeps one CanvasRoom per project with a room; a guest keeps one for the room
// it joined. Parts arrive through Rust (room_canvas_take, guest_canvas_take)
// when it says some came in, and go out through room_canvas_send or
// guest_canvas_send. Only a canvas already added to its bead is shared: the
// host refuses any other, so a guest can't make files on the host's Mac.
import { loadAdapter } from "./adapter";
import { attachedCanvases } from "./canvasLogic";
import { CanvasRoom, mayOpenSoon, windowName, type El, type Files, type Incoming, type Part, type SharedCanvas } from "./canvasSync";
import { picture, sha256, type Call, type LivePanel } from "./panel";
import { Presence, type Seen } from "./presence";
import { plainWords, refusedWhilePreparing } from "../logic";
import { browserGuest } from "../platform";
import { canvasBrief, hasDrawing } from "./brief";

/** A guest's Send to agents, for the host's window to snapshot. */
export interface CanvasAsk {
  member: string;
  name: string;
  id: string;
  bead: string;
  canvas: string;
}

/** How long the host trusts what a bead's comments said about its canvases. */
const ADDED_MS = 5000;
const addedCache = new Map<string, { at: number; ids: Promise<string[]> }>();

const hosts = new Map<string, CanvasRoom>();
const guests = new Map<string, CanvasRoom>();
/** Who is on each room's canvases: the host's per project, the guest's for its room. */
const hostCursors = new Map<string, Presence>();
const guestCursors = new Map<string, Presence>();
/** How many times this Mac has left each room: work begun before a leave stops there. */
const guestGenerations = new Map<string, number>();
const guestGeneration = (id: string) => guestGenerations.get(id) ?? 0;
/** The joined rooms whose host was away when the guest's window last looked, so a canvas opened
 *  then starts knowing it. */
const hostsAway = new Set<string>();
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
 *  one never holds up the next save; the save already took the old picture away, and
 *  the host keeps a picture only while its scene is still the one in the file. */
async function saveShared(id: string, call: Call, doc: string, scene: string, empty: boolean) {
  const k = key(doc);
  await call("canvas_save", { id, ...k, scene, empty, linked: true });
  if (empty) return;
  void loadAdapter()
    .then((lib) => picture(lib, scene))
    .then(async (png) => png && call("canvas_picture", { id, ...k, png, of: await sha256(scene) }))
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
      (doc, scene, empty) =>
        saveShared(id, call, doc, scene, empty).catch((e) => {
          plainWords(call, e); // for its log line: the room words the failure itself
          throw e;
        }),
      problem,
      true,
      (bead) => added(id, call, bead),
      (doc) => call<string | null>("canvas_stamp", { id, ...key(doc) }),
    );
    hosts.set(id, r);
  }
  return r;
}

function hostPresence(id: string, call: Call): Presence {
  let p = hostCursors.get(id);
  if (!p) {
    p = new Presence((cursor) => call("room_canvas_cursor", { id, cursor }));
    hostCursors.set(id, p);
  }
  return p;
}

function guestPresence(id: string, call: Call): Presence {
  let presence = guestCursors.get(id);
  if (!presence) {
    const generation = guestGeneration(id);
    presence = new Presence(async (cursor) => {
      if (generation === guestGeneration(id)) await call("guest_canvas_cursor", { id, cursor });
    });
    guestCursors.set(id, presence);
  }
  return presence;
}

const MAC_NAME = "yoke.canvasWindow";
/** What this Mac's window goes by when it answers a host. Kept, since the owner may approve a Send
 *  hours later, after a restart here. In a browser two tabs would share it, and nobody can Send from
 *  one, so each takes a name of its own. */
function macName(): string {
  const fresh = windowName();
  if (browserGuest) return fresh;
  try {
    const kept = localStorage.getItem(MAC_NAME);
    if (kept && /^[a-zA-Z0-9]{8}$/.test(kept)) return kept;
    localStorage.setItem(MAC_NAME, fresh);
  } catch {
    // No storage: the name lasts as long as the window.
  }
  return fresh;
}

function guestRoom(id: string, call: Call): CanvasRoom {
  let room = guests.get(id);
  if (!room) {
    const generation = guestGeneration(id);
    room = new CanvasRoom({ send: async (parts) => {
      if (generation === guestGeneration(id)) await call("guest_canvas_send", { id, parts });
    } }, "guest", undefined, undefined, problem, !hostsAway.has(id));
    room.window = macName();
    guests.set(id, room);
  }
  return room;
}

/** The host closed project `id`'s room: its canvases are no longer shared, and a
 *  room opened later starts again from the files. */
export function hostClosed(id: string) {
  hosts.get(id)?.close();
  hosts.delete(id);
  hostCursors.get(id)?.dispose();
  hostCursors.delete(id);
}

/** Take in the parts, cursors and Sends to agents guests sent for project `id`'s canvases. */
export async function hostTake(id: string, call: Call) {
  const { parts, cursors, asks = [] } = await call<{ parts: Incoming[]; cursors: Seen[]; asks?: CanvasAsk[] }>("room_canvas_take", { id });
  try {
    if (cursors.length) hostPresence(id, call).receive(cursors);
    if (parts.length) await hostRoom(id, call).receive(parts);
  } finally {
    // Each ask is answered, so none waits on parts that couldn't be taken in.
    // Side by side: one may wait minutes for its canvas.
    await Promise.all(asks.map((a) => answerAsk(id, call, a)));
  }
}

const why = (e: unknown) => (e && typeof e === "object" && "message" in e ? String((e as { message: unknown }).message) : String(e));

/** Snapshot the canvas a guest asked to send from this Mac's live copy (parts that came
 *  with the ask are already in it), and hand it to Rust to freeze and ticket as the guest. */
export async function answerAsk(id: string, call: Call, a: CanvasAsk) {
  const ask = { id, member: a.member, ask: a.id };
  // Offered again while a slow snapshot of it is still being taken: one is enough.
  const key = `${id}/${a.member}/${a.id}`;
  if (answering.has(key)) return;
  answering.add(key);
  const room = hostRoom(id, call);
  const until = Date.now() + OPENING_MS;
  try {
    let e: unknown = null;
    do {
      if (e) await new Promise((done) => setTimeout(done, OPEN_AGAIN_MS));
      // Its project stopped being shared meanwhile, and the Send went with it.
      if (hosts.get(id) !== room) return;
      e = await inTurn(`${id}/${a.bead}/${a.canvas}`, () => snapshot(room, call, ask, a)).then(() => null, (x: unknown) => x);
      // Once an edit was lost there is no point in waiting, but until its agents are checked the
      // project refuses the answer too.
    } while (e && mayOpenSoon(e) && (refusedWhilePreparing(e) || !room.lost.has(`${a.bead}/${a.canvas}`)) && Date.now() < until);
    if (e) throw e;
  } catch (e) {
    // Everything was stopped first, whatever it then failed for: guests can't answer meanwhile. It stays
    // in Rust, which offers it again at Resume.
    if ((e as { kind?: string } | null)?.kind === "stopped") return;
    if ((await call<{ stopped: boolean } | null>("stop_state").catch(() => null))?.stopped) return;
    // Rust already told the guest when it got as far as freezing it; this covers the rest.
    await call("room_canvas_refuse", { ...ask, error: `the owner's Yoke couldn't send it: ${why(e)}` }).catch(() => {});
  } finally {
    answering.delete(key);
  }
}

/** The last try to send each canvas, until it is over. */
const turns = new Map<string, Promise<void>>();

/** Run `f` once every earlier try with this canvas is over. Side by side, two would mostly start saving in
 *  the same second, to one folder, and Rust refuses the later. */
function inTurn(canvas: string, f: () => Promise<void>): Promise<void> {
  const mine = (turns.get(canvas) ?? Promise.resolve()).then(f);
  const over = mine.catch(() => {}).then(() => {
    if (turns.get(canvas) === over) turns.delete(canvas);
  });
  turns.set(canvas, over);
  return mine;
}

/** The Mac a guest pressed Send on, which its Yoke puts at the end of the Send's id. */
const SENT_FROM = /^g[0-9a-f]+-([a-zA-Z0-9]+)$/;

async function snapshot(room: CanvasRoom, call: Call, ask: { id: string; member: string; ask: string }, a: CanvasAsk) {
  const doc = `${a.bead}/${a.canvas}`;
  const canvas = await room.open(doc);
  const mayLack = () => {
    if (room.lost.has(doc)) throw new Error("some of what was drawn while it couldn't read the canvas may be missing. Check the canvas, then send it again");
  };
  mayLack();
  // What the sender drew last may not be here: a restart or a Stop drops edits this window hadn't taken in.
  if (!(await room.caughtUp(doc, a.member, SENT_FROM.exec(a.id)?.[1]))) throw new Error("your Yoke didn't confirm your latest drawing in time. Check the canvas, then send it again");
  // Guests who asked for it while it couldn't be opened may have drawn more: that comes first.
  while (room.unsynced.has(doc) && !room.lost.has(doc)) await new Promise((done) => setTimeout(done, 500));
  mayLack();
  const scene = canvas.text();
  if (!hasDrawing(scene)) throw new Error("there's nothing on the canvas to send");
  const brief = canvasBrief(scene, a.bead, a.canvas);
  if (!brief) throw new Error("the canvas couldn't be put into words for agents");
  const png = await loadAdapter()
    .then((lib) => picture(lib, scene))
    .catch(() => null);
  await call("room_canvas_send_for", { ...ask, scene, png, brief });
}

/** Guests' Sends this window is snapshotting now. */
const answering = new Set<string>();

/** How long a Send tries again while its project can't be read: at launch and at Resume its Mac can
 *  take minutes to answer. */
const OPENING_MS = 10 * 60_000;
const OPEN_AGAIN_MS = 10_000;

/** Take in the parts the host sent; after a reconnect, sync every open canvas. */
export async function guestTake(id: string, call: Call) {
  const generation = guestGeneration(id);
  const { parts, resync, cursors } = await call<{ parts: Part[]; resync: boolean; cursors: Seen[] }>("guest_canvas_take", { id });
  if (generation !== guestGeneration(id)) return;
  if (resync) guests.get(id)?.resync();
  if (cursors.length) guestPresence(id, call).receive(cursors);
  if (parts.length) await guestRoom(id, call).receive(parts);
}

/** This Mac left room `id`: joined again later, it starts afresh. */
export function guestLeft(id: string) {
  guestGenerations.set(id, guestGeneration(id) + 1);
  guests.get(id)?.close();
  guestCursors.get(id)?.dispose();
  guests.delete(id);
  guestCursors.delete(id);
  hostsAway.delete(id);
  viewers.delete(id);
}

export function guestHostOnline(id: string, on: boolean) {
  if (on) hostsAway.delete(id);
  else hostsAway.add(id);
  guests.get(id)?.setHostOnline(on);
}

function panel(room: CanvasRoom, cursors: Presence, doc: string, saves: boolean, viewer = () => false): LivePanel {
  const viewOnly = viewer();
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
      viewOnly,
      // Read at each edit: a guest made a Viewer while the canvas is open changes nothing from then on.
      edit: (elements, files) => (viewOnly || viewer() ? undefined : canvas?.edit(elements as El[], files as Files)),
      onRemote: (f) => {
        if (!canvas) return () => {};
        const stop = canvas.onRemote(f);
        // What arrived after `initial` read the canvas but before the editor listened: the
        // whole canvas, which the editor merges by version, so what it already shows stays.
        const { elements, files } = canvas.scene();
        if (elements.length || Object.keys(files).length) f(elements, files);
        return stop;
      },
      presence: {
        move: (x, y, sel) => cursors.move(doc, x, y, sel),
        away: () => cursors.leave(doc),
        onPeers(f) {
          f(cursors.peers(doc));
          return cursors.onPeers(doc, f);
        },
      },
    },
    flush: () => room.flushNow(doc),
    window: room.window,
    problems(f) {
      listeners.add(f);
      return () => listeners.delete(f);
    },
    close() {
      if (shown) room.show(doc, false);
      shown = false;
      cursors.leave(doc);
    },
  };
}

/** A tab on the host's Mac showing canvas `canvas` of `bead`, added to it, in a project with a room. */
export function hostPanel(id: string, call: Call, bead: string, canvas: string): LivePanel {
  return panel(hostRoom(id, call), hostPresence(id, call), `${bead}/${canvas}`, true);
}

/** The joined rooms this guest is a Viewer in: their canvases show the room's edits and take none. */
const viewers = new Set<string>();
export function guestViewer(id: string, on: boolean) {
  if (on) viewers.add(id);
  else viewers.delete(id);
}

/** A canvas tab on a guest's Mac. */
export function guestPanel(id: string, call: Call, bead: string, canvas: string): LivePanel {
  return panel(guestRoom(id, call), guestPresence(id, call), `${bead}/${canvas}`, false, () => viewers.has(id));
}

/** On a guest's Mac: the canvases added to `bead`, as the host says, or null when it didn't answer. */
export function guestCanvases(id: string, call: Call, bead: string): Promise<string[] | null> {
  return guestRoom(id, call).canvases(bead);
}
