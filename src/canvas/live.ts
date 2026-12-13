// The room's live canvases on this Mac, loaded with the canvas code. The host
// keeps one CanvasRoom per project with a room; a guest keeps one for the room
// it joined. Parts arrive through Rust (room_canvas_take, guest_canvas_take)
// when it says some came in, and go out through room_canvas_send or
// guest_canvas_send.
import { CanvasRoom, type El, type Files, type Incoming, type Part, type SharedCanvas } from "./canvasSync";
import type { Call, LivePanel } from "./panel";

const hosts = new Map<string, CanvasRoom>();
let guest: CanvasRoom | null = null;
/** What the guest's window last saw, so a canvas opened while the host is away starts knowing it. */
let hostOnline = true;
const listeners = new Set<(message: string) => void>();
const problem = (message: string) => listeners.forEach((f) => f(message));

function hostRoom(id: string, call: Call): CanvasRoom {
  let r = hosts.get(id);
  if (!r) {
    r = new CanvasRoom(
      { send: (parts) => call("room_canvas_send", { id, parts }) },
      "host",
      (bead) => call<string | null>("canvas_load", { id, bead }),
      // `linked: false` has Rust read the bead and link only what is missing.
      async (bead, scene, empty) => void (await call("canvas_save", { id, bead, scene, empty, linked: false })),
      problem,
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

function panel(room: CanvasRoom, bead: string, saves: boolean): LivePanel {
  let canvas: SharedCanvas | null = null;
  let shown = false;
  return {
    saves,
    async initial() {
      canvas = await room.open(bead);
      room.show(bead, true);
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
      if (shown) room.show(bead, false);
      shown = false;
    },
  };
}

/** A canvas tab on the host's Mac for a project with a room. */
export function hostPanel(id: string, call: Call, bead: string): LivePanel {
  return panel(hostRoom(id, call), bead, true);
}

/** A canvas tab on a guest's Mac. */
export function guestPanel(call: Call, bead: string): LivePanel {
  return panel(guestRoom(call), bead, false);
}
