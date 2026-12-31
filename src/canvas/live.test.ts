import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

// Pictures of a scene wait for the test to let them through.
const drawing = vi.hoisted(() => ({ held: new Map<string, () => void>(), asked: () => {} }));
vi.mock("./adapter", () => ({
  loadAdapter: async () => ({
    preview: (scene: string) => new Promise<Blob>((r) => {
      const before = drawing.held.get(scene);
      drawing.held.set(scene, () => (before?.(), r(new Blob([scene]))));
      drawing.asked();
    }),
  }),
}));
import { CanvasRoom, CHANGE_TOO_BIG, TOO_BIG, type El, type Incoming, type Part } from "./canvasSync";
import { guestPanel, guestTake, guestViewer, hostClosed, hostPanel } from "./live";

/** Let the pictures asked for through, once one is: the file is hashed first, which on a busy Mac can take over a second. */
async function draw() {
  if (!drawing.held.size) await new Promise<void>((asked) => (drawing.asked = asked));
  for (const go of drawing.held.values()) go();
  drawing.held.clear();
}

/** A bead whose comments name canvas `c1` as added to it. */
const added = { comments: [{ text: "Canvas: .yoke/canvas/yoke-1/c1.excalidraw (drawn in Yoke)" }] };

/** Guest m1's answers, as an older Yoke gives them, to the host asking in `parts` for what it lacks:
 *  nothing (an empty Yjs update). */
const nothingNew = (parts: Part[]): Incoming[] =>
  parts.filter((p) => p.op === "sync1").map((p) => ({ ...p, op: "sync2", id: `${p.id}x`, data: "AAA=", from: "m1", role: "collaborator" }));

describe("a guest's live canvas tab", () => {
  it("draws what the host sent after the tab read the canvas but before the editor was listening", async () => {
    const box: El = { id: "box", version: 1, versionNonce: 1, type: "rectangle", x: 0, y: 0, width: 10, height: 10 };
    const sent: Part[] = [];
    const deliveries: Promise<void>[] = [];
    const host = new CanvasRoom({ send: async (parts) => void sent.push(...parts) }, "host", async () => JSON.stringify({ type: "excalidraw", elements: [box], files: {} }));
    const call = (async (cmd: string, a: { parts?: Part[] } = {}) => {
      if (cmd === "guest_canvas_send") {
        const delivered = host.receive(a.parts!.map((p) => ({ ...p, from: "m1" })));
        deliveries.push(delivered);
        return delivered;
      }
      if (cmd === "guest_canvas_take") return { parts: sent.splice(0), resync: false, cursors: [] };
      throw new Error(cmd);
    }) as never;
    const tab = guestPanel("room", call, "yoke-1", "c1");
    // The tab reads the canvas before the host has answered: nothing yet.
    expect(await tab.initial()).toBeNull();
    // Receiving sync1 waits for the host's file hash; a timer tick need not finish it.
    // Wait for that reply before taking it, while the editor is still loading.
    expect(deliveries).toHaveLength(1);
    await Promise.all(deliveries);
    await guestTake("room", call);
    const drawn: unknown[] = [];
    tab.link.onRemote((elements) => drawn.push(...elements));
    expect(drawn).toEqual([box]);
  });

  it("as a Viewer, opens view-only and takes no edit, also one made after the tab opened as a Collaborator", async () => {
    const call = (async (cmd: string) => (cmd === "guest_canvas_take" ? { parts: [], resync: false, cursors: [] } : null)) as never;
    const box: El = { id: "box", version: 1, versionNonce: 1, type: "rectangle", x: 0, y: 0, width: 10, height: 10 };
    const scene = (tab: ReturnType<typeof guestPanel>) => {
      let els: unknown[] = [];
      tab.link.onRemote((e) => (els = e))();
      return els;
    };
    try {
      guestViewer("room", true);
      const viewing = guestPanel("room", call, "yoke-7", "c1");
      expect(viewing.link.viewOnly).toBe(true);
      await viewing.initial();
      viewing.link.edit([box], {});
      expect(scene(viewing)).toEqual([]);
      guestViewer("room", false);
      const editing = guestPanel("room", call, "yoke-8", "c1");
      expect(editing.link.viewOnly).toBe(false);
      await editing.initial();
      const box2: El = { ...box, id: "box2" };
      editing.link.edit([box2], {});
      expect(scene(editing)).toEqual([box2]);
      guestViewer("room", true);
      editing.link.edit([box], {});
      expect(scene(editing)).toEqual([box2]);
    } finally {
      guestViewer("room", false);
    }
  });

  it("on the host, a room closed and opened again starts from the file, not the old room's canvas", async () => {
    let file = JSON.stringify({ type: "excalidraw", elements: [{ id: "old", version: 1, versionNonce: 1, type: "rectangle", x: 0, y: 0, width: 10, height: 10 }], files: {} });
    const call = (async (cmd: string) => (cmd === "canvas_load" ? file : cmd === "bead_show" ? added : null)) as never;
    const first = hostPanel("p9", call, "yoke-1", "c1");
    expect(JSON.parse((await first.initial())!).elements.map((e: El) => e.id)).toEqual(["old"]);
    first.close();
    hostClosed("p9");
    // Edited without a room meanwhile.
    file = JSON.stringify({ type: "excalidraw", elements: [{ id: "new", version: 1, versionNonce: 1, type: "rectangle", x: 0, y: 0, width: 10, height: 10 }], files: {} });
    const again = hostPanel("p9", call, "yoke-1", "c1");
    expect(JSON.parse((await again.initial())!).elements.map((e: El) => e.id)).toEqual(["new"]);
  });

  it("a guest's canvas opened while the host is away asks again once the host is back", async () => {
    vi.resetModules();
    const live = await import("./live");
    const asked: Part[] = [];
    const call = (async (cmd: string, a: { parts?: Part[] } = {}) => {
      if (cmd === "guest_canvas_send") asked.push(...a.parts!.filter((p) => p.op === "sync1"));
      return null;
    }) as never;
    live.guestHostOnline("room", false);
    await live.guestPanel("room", call, "yoke-2", "c1").initial();
    expect(asked).toHaveLength(1);
    live.guestHostOnline("room", true);
    expect(asked).toHaveLength(2);
  });

  it("syncs every open canvas when the guest's connection comes back, whether or not the host looked away", async () => {
    vi.resetModules();
    const live = await import("./live");
    const asked: Part[] = [];
    let resync = false;
    const call = (async (cmd: string, a: { parts?: Part[] } = {}) => {
      if (cmd === "guest_canvas_send") asked.push(...a.parts!.filter((p) => p.op === "sync1"));
      if (cmd === "guest_canvas_take") return { parts: [], resync, cursors: [] };
      return null;
    }) as never;
    await live.guestPanel("room", call, "yoke-3", "c1").initial();
    expect(asked).toHaveLength(1);
    await live.guestTake("room", call);
    expect(asked).toHaveLength(1);
    resync = true;
    await live.guestTake("room", call);
    expect(asked).toHaveLength(2);
  });

  it("on the host, a canvas not added to its task is never loaded or written for a guest", async () => {
    vi.resetModules();
    const live = await import("./live");
    const cmds: string[] = [];
    const sent: Part[] = [];
    const call = async (cmd: string, a: { parts?: Part[] } = {}) => {
      cmds.push(cmd);
      if (cmd === "bead_show") return added;
      if (cmd === "room_canvas_send") sent.push(...a.parts!);
      if (cmd === "room_canvas_take") return { parts: fromGuest, cursors: [] };
      return null;
    };
    // A guest asks for, and edits, a canvas id the bead never had.
    const guest = new CanvasRoom({ send: async (parts) => void sent.push(...parts) }, "guest");
    const c = await guest.open("yoke-1/stray");
    c.edit([{ id: "x", version: 1, versionNonce: 1, type: "rectangle", x: 0, y: 0, width: 1, height: 1 }], {});
    await new Promise((r) => setTimeout(r, 300));
    const fromGuest = sent.splice(0).map((p) => ({ ...p, from: "m1" }));
    await live.hostTake("p1", call as never);
    await new Promise((r) => setTimeout(r, 1200));
    // The guest's sync1 and its update: one read of the bead between them.
    expect(fromGuest.length).toBeGreaterThan(1);
    expect(cmds.filter((c) => c === "bead_show")).toHaveLength(1);
    expect(cmds).not.toContain("canvas_load");
    expect(cmds).not.toContain("canvas_save");
    expect(sent).toEqual([]);
  });

  it("a guest learns from the host which canvases a task has, and hears nothing back as null", async () => {
    vi.resetModules();
    const live = await import("./live");
    const toGuest: Part[] = [];
    const host = new CanvasRoom({ send: async (parts) => void toGuest.push(...parts) }, "host", undefined, undefined, undefined, true, async (bead) =>
      bead === "yoke-1" ? ["c1", "c2"] : [],
    );
    const call = (async (cmd: string, a: { parts?: Part[] } = {}) => {
      if (cmd === "guest_canvas_send") await host.receive(a.parts!.map((p) => ({ ...p, from: "m1" })));
      if (cmd === "guest_canvas_take") return { parts: toGuest.splice(0), resync: false, cursors: [] };
      return null;
    }) as never;
    const asked = live.guestCanvases("room", call, "yoke-1");
    await new Promise((r) => setTimeout(r, 0));
    await live.guestTake("room", call);
    expect(await asked).toEqual(["c1", "c2"]);
    vi.useFakeTimers();
    const silent = (async () => null) as never;
    const unanswered = live.guestCanvases("room", silent, "yoke-9");
    await vi.advanceTimersByTimeAsync(8000);
    expect(await unanswered).toBeNull();
    vi.useRealTimers();
  });

  it("host and guest see each other's pointer on the canvas both have open, and a closed tab's goes at once", async () => {
    vi.resetModules();
    const live = await import("./live");
    const { SEND_MS } = await import("./presence");
    // Stands in for the Rust side: what each window sends, and what each takes in.
    const hostOut: unknown[] = [];
    const toGuest: unknown[] = [];
    const toHost: unknown[] = [];
    const hostCall = (async (cmd: string, a: { cursor?: { doc: string | null } } = {}) => {
      if (cmd === "room_canvas_cursor") return void hostOut.push(a.cursor);
      if (cmd === "room_canvas_take") return { parts: [], cursors: toHost.splice(0) };
      if (cmd === "bead_show") return added;
      if (cmd === "canvas_load") return null;
      return null;
    }) as never;
    const guestCall = (async (cmd: string, a: { cursor?: { doc: string | null } } = {}) => {
      if (cmd === "guest_canvas_cursor") return void toHost.push({ from: "m1", name: "Sam", cursor: a.cursor });
      if (cmd === "guest_canvas_take") return { parts: [], resync: false, cursors: toGuest.splice(0) };
      return null;
    }) as never;
    const hostTab = live.hostPanel("p1", hostCall, "yoke-1", "c1");
    const guestTab = live.guestPanel("room", guestCall, "yoke-1", "c1");
    const onHost: { name: string; x: number }[][] = [];
    const onGuest: { name: string; x: number; sel: string[] }[][] = [];
    const stopHost = hostTab.link.presence!.onPeers((p) => onHost.push(p));
    guestTab.link.presence!.onPeers((p) => onGuest.push(p));
    expect(onHost).toEqual([[]]);

    guestTab.link.presence!.move(10, 20, ["e1"]);
    await vi.waitFor(() => expect(toHost).toHaveLength(1));
    await live.hostTake("p1", hostCall);
    expect(onHost.at(-1)).toEqual([{ id: "m1", name: "Sam", x: 10, y: 20, sel: ["e1"] }]);

    hostTab.link.presence!.move(7, 8, []);
    await vi.waitFor(() => expect(hostOut).toHaveLength(1));
    toGuest.push({ from: "host", name: "Host", cursor: hostOut[0] });
    await live.guestTake("room", guestCall);
    expect(onGuest.at(-1)!.map((p) => [p.name, p.x])).toEqual([["Host", 7]]);
    // The host's pointer leaves the canvas: it goes from the guest's screen, and comes back when it moves.
    hostTab.link.presence!.away();
    await vi.waitFor(() => expect(hostOut.at(-1)).toMatchObject({ doc: null }));
    hostTab.link.presence!.move(7, 9, []);
    await vi.waitFor(() => expect(hostOut.at(-1)).toMatchObject({ doc: "yoke-1/c1", y: 9 }));

    // The guest closes its tab: its cursor leaves every canvas, and the host takes it down.
    guestTab.close();
    await new Promise((r) => setTimeout(r, SEND_MS + 20));
    expect(toHost.at(-1)).toMatchObject({ cursor: { doc: null } });
    await live.hostTake("p1", hostCall);
    expect(onHost.at(-1)).toEqual([]);
    stopHost();
    hostTab.close();
    live.hostClosed("p1");
  });

  it("on the host, a picture of a canvas the room saved names the scene it shows, so a stale one is refused", async () => {
    vi.resetModules();
    const live = await import("./live");
    const { sha256 } = await import("./panel");
    const saved: string[] = [];
    const pictures: { png: string; of: string }[] = [];
    let done = () => {};
    const sent = new Promise<void>((r) => (done = r));
    const incoming: Incoming[] = [];
    const call = async (cmd: string, a: { png?: string; of?: string; scene?: string } = {}) => {
      if (cmd === "bead_show") return added;
      if (cmd === "canvas_load") return null;
      if (cmd === "room_canvas_take") return { parts: incoming.splice(0), cursors: [] };
      if (cmd === "canvas_save") saved.push(a.scene!);
      if (cmd === "canvas_picture") {
        pictures.push({ png: atob(a.png!), of: a.of! });
        done();
      }
      return null;
    };
    const guest = new CanvasRoom({ send: async (parts) => void incoming.push(...parts.map((p) => ({ ...p, from: "m1" }))) }, "guest");
    const c = await guest.open("yoke-1/c1");
    c.edit([{ id: "x", version: 1, versionNonce: 1, type: "rectangle", x: 0, y: 0, width: 1, height: 1 }], {});
    await new Promise((r) => setTimeout(r, 300));
    await live.hostTake("p1", call as never);
    // The room saves a canvas no tab shows a second after its last edit; then its picture is drawn.
    await draw();
    await sent;
    expect(pictures).toHaveLength(1);
    expect(pictures[0].png).toBe(saved[0]);
    expect(pictures[0].of).toBe(await sha256(saved[0]));
  }, 15_000);

  it("on the host, a save of a canvas the room changed that fails puts its raw text in the app's log", async () => {
    vi.resetModules();
    const live = await import("./live");
    const logged: string[] = [];
    const told: string[] = [];
    const incoming: Incoming[] = [];
    const call = async (cmd: string, a: { line?: string } = {}) => {
      if (cmd === "bead_show") return added;
      if (cmd === "room_canvas_take") return { parts: incoming.splice(0), cursors: [] };
      if (cmd === "canvas_save") throw { kind: "io", message: "No space left on device (os error 28)" };
      if (cmd === "log_ui") logged.push(a.line!);
      return null;
    };
    live.hostPanel("p3", call as never, "yoke-1", "c1").problems((m) => told.push(m));
    const guest = new CanvasRoom({ send: async (parts) => void incoming.push(...parts.map((p) => ({ ...p, from: "m1" }))) }, "guest");
    const c = await guest.open("yoke-1/c1");
    c.edit([{ id: "x", version: 1, versionNonce: 1, type: "rectangle", x: 0, y: 0, width: 1, height: 1 }], {});
    await vi.waitFor(() => expect(incoming.some((p) => p.op === "update")).toBe(true));
    await live.hostTake("p3", call as never);
    // Still reported as failed, so the person is told and the save is tried again.
    await vi.waitFor(() => expect(told).toEqual(["Couldn't save a canvas of yoke-1: something went wrong. Try again, and use Report a problem if it keeps happening."]), { timeout: 3000 });
    expect(logged).toEqual(["the window left out: io: No space left on device (os error 28)"]);
    live.hostClosed("p3");
  }, 15_000);
});

describe("a guest's Send to agents, on the host", () => {
  const scene = (elements: El[]) => JSON.stringify({ type: "excalidraw", elements, files: {} });
  const box: El = { id: "box", version: 1, versionNonce: 1, type: "rectangle", x: 0, y: 0, width: 10, height: 10 };
  const ask = { member: "m1", name: "Sam", id: "a1", bead: "yoke-1", canvas: "c1" };

  function host(live: typeof import("./live"), id: string, file: string) {
    const calls: [string, Record<string, unknown>][] = [];
    const parts: Incoming[] = [];
    const call = async (cmd: string, a: Record<string, unknown> = {}) => {
      calls.push([cmd, a]);
      if (cmd === "room_canvas_take") return { parts: parts.splice(0), cursors: [], asks: [ask] };
      if (cmd === "room_canvas_send") {
        parts.push(...nothingNew(a.parts as Part[]));
        if (parts.length) void live.hostTake(id, call as never);
      }
      if (cmd === "canvas_load") return file;
      if (cmd === "bead_show") return added;
      return null;
    };
    return { calls, call: call as never };
  }

  it("snapshots the host's live copy and hands it to Rust as the guest's", async () => {
    vi.resetModules();
    const live = await import("./live");
    const h = host(live, "p7", scene([box]));
    const took = live.hostTake("p7", h.call);
    await draw();
    await took;
    const sent = h.calls.find((c) => c[0] === "room_canvas_send_for")![1];
    expect(sent).toMatchObject({ id: "p7", member: "m1", ask: "a1" });
    expect(JSON.parse(sent.scene as string).elements.map((e: El) => e.id)).toEqual(["box"]);
    expect(sent.brief).toContain("yoke-1");
    expect(sent.png).toEqual(expect.any(String));
    expect(h.calls.map((c) => c[0])).not.toContain("room_canvas_refuse");
  });

  it("tells the guest why when there's nothing on the canvas", async () => {
    vi.resetModules();
    const live = await import("./live");
    const h = host(live, "p8", scene([]));
    await live.hostTake("p8", h.call);
    expect(h.calls.map((c) => c[0])).not.toContain("room_canvas_send_for");
    expect(h.calls.find((c) => c[0] === "room_canvas_refuse")![1]).toEqual({
      id: "p8",
      member: "m1",
      ask: "a1",
      error: "the owner's Yoke couldn't send it: there's nothing on the canvas to send",
    });
  });
});

describe("a guest's Send to agents for a canvas the task hasn't added", () => {
  it("is refused on the host without loading it", async () => {
    vi.resetModules();
    const live = await import("./live");
    const calls: [string, Record<string, unknown>][] = [];
    const call = (async (cmd: string, a: Record<string, unknown> = {}) => {
      calls.push([cmd, a]);
      if (cmd === "room_canvas_take") return { parts: [], cursors: [], asks: [{ member: "m1", name: "Sam", id: "a1", bead: "yoke-1", canvas: "private" }] };
      if (cmd === "bead_show") return added;
      return null;
    }) as never;
    await live.hostTake("p6", call);
    expect(calls.map((c) => c[0])).not.toContain("canvas_load");
    expect(calls.map((c) => c[0])).not.toContain("room_canvas_send_for");
    expect(calls.find((c) => c[0] === "room_canvas_refuse")![1].error).toContain("isn't added to its task");
  });
});

describe("a guest's request for a canvas the task hasn't added", () => {
  afterEach(() => vi.useRealTimers());
  it("has the task read once more, then not again, and never loads the canvas", async () => {
    vi.resetModules();
    const live = await import("./live");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const parts: unknown[] = [];
    await new CanvasRoom({ send: async (p) => void parts.push(...p.map((x) => ({ ...x, from: "m1", role: "collaborator" }))) }, "guest").open("yoke-1/private");
    const calls: string[] = [];
    const call = (async (cmd: string) => {
      calls.push(cmd);
      if (cmd === "room_canvas_take") return { parts: parts.splice(0), cursors: [] };
      return cmd === "bead_show" ? added : null;
    }) as never;
    await live.hostTake("p9", call);
    expect(calls).toEqual(["room_canvas_take", "bead_show"]);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    live.hostClosed("p9");
    expect(calls.filter((c) => c !== "canvas_stamp")).toEqual(["room_canvas_take", "bead_show", "bead_show"]);
  });
});

describe("a guest's request for a canvas the host couldn't read", () => {
  afterEach(() => vi.useRealTimers());
  it("reads nothing while everything is stopped, and is answered after Resume", async () => {
    vi.resetModules();
    const live = await import("./live");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const parts: unknown[] = [];
    await new CanvasRoom({ send: async (p) => void parts.push(...p.map((x) => ({ ...x, from: "m1", role: "viewer" }))) }, "guest").open("yoke-1/c1");
    const mac = { locked: true, stopped: false };
    const calls: string[] = [];
    const sent: string[] = [];
    const call = (async (cmd: string, a: { parts?: Part[] } = {}) => {
      calls.push(cmd);
      if (cmd === "room_canvas_take") return { parts: parts.splice(0), cursors: [] };
      // Stop refuses this one; the task and the canvas can still be read.
      if (cmd === "canvas_stamp" && mac.stopped) throw { kind: "stopped", message: "Everything is stopped" };
      if (cmd === "bead_show" && mac.locked) throw { kind: "failed", message: "database is locked" };
      if (cmd === "room_canvas_send") sent.push(...a.parts!.map((p) => p.op));
      return cmd === "bead_show" ? added : null;
    }) as never;
    await live.hostTake("p10", call);
    expect(calls).toEqual(["room_canvas_take", "bead_show"]);
    mac.stopped = true;
    mac.locked = false;
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(calls).not.toContain("canvas_load");
    expect(calls.filter((c) => c === "bead_show")).toHaveLength(1);
    expect(sent).toEqual([]);
    mac.stopped = false;
    await vi.advanceTimersByTimeAsync(70_000);
    live.hostClosed("p10");
    expect(sent).toContain("sync2");
  });
});

describe("a guest's Send to agents while the project can't be read yet", () => {
  const ask = { member: "m1", name: "Sam", id: "a1", bead: "yoke-1", canvas: "c1" };
  const box = (id: string): El => ({ id, version: 1, versionNonce: 1, type: "rectangle", x: 0, y: 0, width: 5, height: 5 });
  const drawn = JSON.stringify({ type: "excalidraw", elements: [box("x")], files: {} });
  afterEach(async () => {
    vi.useRealTimers();
    // A save's own picture can still be asked for once its Send has gone.
    await new Promise((done) => setTimeout(done, 50));
    drawing.held.clear();
  });

  /** The window's answers to the guest, with canvases that open only while `mac.away` is null. */
  async function away(kind: string) {
    vi.resetModules();
    const live = await import("./live");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const mac = { away: { kind, message: "can't reach imac" } as { kind: string; message: string } | null, stopped: false, answers: true, asks: [ask] as unknown[], parts: [] as unknown[], sending: async (_: string) => {} };
    const answers: string[] = [];
    const scenes: string[] = [];
    const posted: string[] = [];
    const call = (async (cmd: string, a: { scene?: string; ask?: string; parts?: Part[] } = {}) => {
      if (cmd === "room_canvas_take") return { parts: mac.parts.splice(0), cursors: [], asks: mac.asks.splice(0) };
      if (cmd === "stop_state") return { stopped: mac.stopped };
      // Refused by the window itself while the project's agents are checked.
      if (mac.away && (cmd === "bead_show" || cmd === "canvas_load" || (kind === "preparing" && cmd === "room_canvas_refuse"))) throw mac.away;
      if (cmd === "bead_show") return added;
      if (cmd === "canvas_load") return drawn;
      if (cmd === "room_canvas_send_for") {
        scenes.push(a.scene!);
        await mac.sending(a.ask!);
      }
      if (cmd === "room_canvas_send") {
        posted.push(...a.parts!.map((p) => p.op));
        if (mac.answers && !mac.stopped) {
          mac.parts.push(...nothingNew(a.parts!));
          void Promise.resolve().then(() => live.hostTake("far", call));
        }
      }
      if (cmd === "room_canvas_send_for" || cmd === "room_canvas_refuse") answers.push(`${cmd} ${a.ask}`);
      return null;
    }) as never;
    /** The canvas opens from now on, and its pictures are drawn until `took` is done, or `seen` says so. */
    const back = async (took: Promise<void>, seen = () => false) => {
      mac.away = null;
      let done = false;
      void took.then(() => (done = true));
      while (!done && !seen()) {
        await vi.advanceTimersByTimeAsync(500);
        // Hashes and pictures take real time.
        await new Promise((next) => setImmediate(next));
        for (const go of drawing.held.values()) go();
        drawing.held.clear();
      }
    };
    return { live, mac, call, answers, scenes, posted, back };
  }

  /** The parts a guest who drew `ids` one after another sends, its request for the canvas first. */
  async function drew(...ids: string[]) {
    const parts: unknown[] = [];
    const guest = new CanvasRoom({ send: async (p) => void parts.push(...p.map((x) => ({ ...x, from: "m1", role: "collaborator" }))) }, "guest");
    const canvas = await guest.open("yoke-1/c1");
    for (const id of ids) {
      canvas.edit([...canvas.elements.values(), box(id)] as El[], {});
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(parts.length).toBeGreaterThan(ids.length);
    return parts;
  }

  const shapes = (scene: string) => (JSON.parse(scene) as { elements: El[] }).elements.map((e) => e.id).sort();

  for (const kind of ["unreachable", "timeout", "preparing"]) it(`goes once the canvas opens (${kind})`, async () => {
    const { live, call, answers, scenes, back } = await away(kind);
    const took = live.hostTake("far", call);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(answers).toEqual([]);
    await back(took);
    expect(answers).toEqual(["room_canvas_send_for a1"]);
    expect(shapes(scenes[0])).toEqual(["x"]);
  });

  it("goes with what a guest who asked for the canvas meanwhile had drawn", async () => {
    const { live, mac, call, answers, scenes, posted, back } = await away("unreachable");
    mac.answers = false;
    const [asked, ...edits] = await drew("y");
    mac.parts = [asked];
    const took = live.hostTake("far", call);
    // A Viewer's request says nothing of edits.
    mac.parts = [{ ...(asked as object), from: "m2", role: "viewer" }];
    await live.hostTake("far", call);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await back(took, () => posted.includes("sync1"));
    expect([posted.includes("sync1"), answers]).toEqual([true, []]);
    // The guest's answer to the host asking for what it lacks.
    mac.parts = edits.map((p) => ({ ...(p as object), op: "sync2" }));
    await live.hostTake("far", call);
    await back(took);
    expect(answers).toEqual(["room_canvas_send_for a1"]);
    expect(shapes(scenes[0])).toEqual(["x", "y"]);
  });

  it("is refused once when a guest who asked for the canvas meanwhile never answers", async () => {
    const { live, mac, call, answers, back } = await away("unreachable");
    // One the sender isn't: the Send says its own drawing is whole.
    mac.parts = (await drew("y")).slice(0, 1).map((p) => ({ ...(p as object), from: "m2" }));
    const took = live.hostTake("far", call);
    await vi.advanceTimersByTimeAsync(1_000);
    await back(took);
    expect(answers).toEqual(["room_canvas_refuse a1"]);
    // Not for good: the one sent a moment later goes.
    await vi.advanceTimersByTimeAsync(11_000);
    mac.asks = [{ ...ask, id: "a2" }];
    await back(live.hostTake("far", call));
    expect(answers.slice(1)).toEqual(["room_canvas_send_for a2"]);
  });

  it("is refused once the project's agents are checked when an edit was lost meanwhile", async () => {
    const { live, mac, call, answers, back } = await away("preparing");
    mac.parts = (await drew("y")).slice(1);
    const took = live.hostTake("far", call);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(answers).toEqual([]);
    await back(took);
    expect(answers).toEqual(["room_canvas_refuse a1"]);
  });

  it("is left for Resume when everything was stopped as an edit was lost", async () => {
    const { live, mac, call, answers } = await away("unreachable");
    mac.parts = (await drew("y")).slice(1);
    mac.stopped = true;
    await live.hostTake("far", call);
    expect(answers).toEqual([]);
  });

  it("is left for Resume when everything is stopped while it waits for a guest's answer", async () => {
    const { live, mac, call, answers, posted, back } = await away("unreachable");
    mac.answers = false;
    mac.parts = (await drew("y")).slice(0, 1);
    mac.asks = [];
    await live.hostTake("far", call);
    mac.away = null;
    mac.asks = [ask];
    const took = live.hostTake("far", call);
    await back(took, () => posted.includes("sync1"));
    expect([posted.includes("sync1"), answers]).toEqual([true, []]);
    mac.stopped = true;
    await back(took);
    expect(answers).toEqual([]);
    // Resume offers it again.
    await vi.advanceTimersByTimeAsync(11_000);
    mac.stopped = false;
    mac.answers = true;
    mac.asks = [ask];
    await back(live.hostTake("far", call));
    expect(answers).toEqual(["room_canvas_send_for a1"]);
  });

  it("is left for Resume when the canvas opens while everything is stopped, after an edit was lost", async () => {
    const { live, mac, call, answers, back } = await away("unreachable");
    mac.parts = (await drew("y")).slice(1);
    mac.asks = [];
    await live.hostTake("far", call);
    mac.stopped = true;
    mac.asks = [ask];
    await back(live.hostTake("far", call));
    expect(answers).toEqual([]);
  });

  it("goes only after another Send of the same canvas, taken with it or before it, has gone or failed", async () => {
    const { live, mac, call, back } = await away("unreachable");
    const log: string[] = [];
    mac.sending = async (id) => {
      log.push(`begin ${id}`);
      await new Promise((done) => setTimeout(done, 5_000));
      log.push(`end ${id}`);
      if (id === "a1") throw { kind: "failed", message: "It didn't go." };
    };
    mac.asks = [ask, { ...ask, id: "b1" }];
    const first = live.hostTake("far", call);
    await vi.advanceTimersByTimeAsync(1_000);
    mac.asks = [{ ...ask, id: "a2" }];
    const second = live.hostTake("far", call);
    await back(Promise.all([first, second]).then(() => {}));
    expect(log).toHaveLength(6);
    for (let i = 0; i < 6; i += 2) expect(log[i + 1]).toBe(log[i].replace("begin", "end"));
  });

  for (const kind of ["unreachable", "failed"]) it(`is refused at once when an edit before it was lost (${kind})`, async () => {
    const { live, mac, call, answers } = await away(kind);
    mac.parts = (await drew("y")).slice(1);
    const took = live.hostTake("far", call);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(answers).toEqual(["room_canvas_refuse a1"]);
    await took;
  });

  it("is refused when the canvas opens after an edit was lost, until guests have had time to send it back", async () => {
    const { live, mac, call, answers, scenes, posted, back } = await away("unreachable");
    const edits = (await drew("y")).slice(1);
    mac.parts = [...edits];
    mac.asks = [];
    await live.hostTake("far", call);
    mac.asks = [ask, { ...ask, id: "b1" }];
    await back(live.hostTake("far", call));
    expect(answers.splice(0).sort()).toEqual(["room_canvas_refuse a1", "room_canvas_refuse b1"]);
    expect(posted).toContain("sync1");
    mac.parts = edits;
    mac.asks = [];
    await live.hostTake("far", call);
    await vi.advanceTimersByTimeAsync(11_000);
    mac.asks = [{ ...ask, id: "a2" }];
    await back(live.hostTake("far", call));
    expect(answers).toEqual(["room_canvas_send_for a2"]);
    expect(shapes(scenes[0])).toEqual(["x", "y"]);
  });

  it("is refused after ten minutes, however often it is offered again, and so is one beside it", async () => {
    const { live, mac, call, answers } = await away("unreachable");
    mac.asks = [ask, { ...ask, id: "a2" }];
    const took = live.hostTake("far", call);
    for (let i = 0; i < 4; i++) {
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      mac.asks.push(ask);
      await live.hostTake("far", call);
    }
    expect(answers).toEqual([]);
    await vi.advanceTimersByTimeAsync(2.5 * 60_000);
    await took;
    expect(answers.sort()).toEqual(["room_canvas_refuse a1", "room_canvas_refuse a2"]);
  });

  it("is left for Resume when everything is stopped by then", async () => {
    const { live, mac, call, answers } = await away("unreachable");
    const took = live.hostTake("far", call);
    mac.stopped = true;
    await vi.advanceTimersByTimeAsync(11 * 60_000);
    await took;
    expect(answers).toEqual([]);
  });

  it("is refused at once when the canvas can't be read at all, and dropped when sharing ends", async () => {
    const broken = await away("failed");
    await broken.live.hostTake("far", broken.call);
    expect(broken.answers).toEqual(["room_canvas_refuse a1"]);
    vi.useRealTimers();
    const ended = await away("unreachable");
    let done = false;
    void ended.live.hostTake("far", ended.call).then(() => (done = true));
    await vi.advanceTimersByTimeAsync(1_000);
    ended.live.hostClosed("far");
    await vi.advanceTimersByTimeAsync(10_000);
    expect([done, ended.answers]).toEqual([true, []]);
  });
});

describe("a guest's Send to agents when everything is stopped before it goes", () => {
  for (const [kind, refusals] of [["stopped", 0], ["failed", 1]] as const) it(`is ${refusals ? "refused" : "left for Resume"} (${kind})`, async () => {
    vi.resetModules();
    const live = await import("./live");
    const calls: string[] = [];
    const parts: Incoming[] = [];
    const call = (async (cmd: string, a: { parts?: Part[] } = {}) => {
      calls.push(cmd);
      if (cmd === "room_canvas_take") return { parts: parts.splice(0), cursors: [] };
      if (cmd === "room_canvas_send") {
        parts.push(...nothingNew(a.parts!));
        void live.hostTake("p7", call);
      }
      if (cmd === "canvas_load") return JSON.stringify({ type: "excalidraw", elements: [{ id: "x", version: 1, versionNonce: 1, type: "rectangle", x: 0, y: 0, width: 5, height: 5 }], files: {} });
      if (cmd === "bead_show") return added;
      if (cmd === "room_canvas_send_for") throw { kind, message: "It didn't go." };
      return null;
    }) as never;
    const answered = live.answerAsk("p7", call, { member: "m1", name: "Sam", id: "a1", bead: "yoke-1", canvas: "c1" });
    await draw();
    await answered;
    expect(calls).toContain("room_canvas_send_for");
    expect(calls.filter((c) => c === "room_canvas_refuse")).toHaveLength(refusals);
  });
});

describe("an ask offered again while the host is still snapshotting it", () => {
  it("is snapshotted once, and can be answered again once the first is done", async () => {
    vi.resetModules();
    const live = await import("./live");
    let finish: () => void = () => {};
    const sends: unknown[] = [];
    const parts: Incoming[] = [];
    const call = (async (cmd: string, a: { parts?: Part[] } = {}) => {
      if (cmd === "room_canvas_take") return { parts: parts.splice(0), cursors: [] };
      if (cmd === "room_canvas_send") {
        parts.push(...nothingNew(a.parts!));
        void live.hostTake("p5", call);
      }
      if (cmd === "canvas_load") return JSON.stringify({ type: "excalidraw", elements: [{ id: "x", version: 1, versionNonce: 1, type: "rectangle", x: 0, y: 0, width: 5, height: 5 }], files: {} });
      if (cmd === "bead_show") return added;
      if (cmd === "room_canvas_send_for") {
        sends.push(cmd);
        return new Promise<void>((r) => (finish = r));
      }
      return null;
    }) as never;
    const a = { member: "m1", name: "Sam", id: "a1", bead: "yoke-1", canvas: "c1" };
    const first = live.answerAsk("p5", call, a);
    await draw();
    await vi.waitFor(() => expect(sends).toHaveLength(1));
    await live.answerAsk("p5", call, a);
    expect(sends).toHaveLength(1);
    finish();
    await first;
    const again = live.answerAsk("p5", call, a);
    await draw();
    await vi.waitFor(() => expect(sends).toHaveLength(2));
    finish();
    await again;
  });
});

describe("a guest's Send to agents carries what its sender last drew", () => {
  const box = (id: string, extra: Partial<El> = {}): El => ({ id, version: 1, versionNonce: 1, type: "rectangle", x: 0, y: 0, width: 5, height: 5, ...extra });
  const ask = { member: "m1", name: "Sam", id: "a1", bead: "yoke-1", canvas: "c1" };
  const elements = (scene: string) => (JSON.parse(scene) as { elements: El[] }).elements;
  const shapes = (scene: string) => elements(scene).map((e) => e.id).sort();
  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await new Promise((done) => setTimeout(done, 50));
    drawing.held.clear();
  });

  /** A host's window as after a launch, its file holding `x`, and guests whose windows are real rooms. */
  async function setup() {
    vi.resetModules();
    const live = await import("./live");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    // The canvas file is hashed off this thread, for as long as a busy Mac takes: at once here, or this clock runs on meanwhile.
    vi.spyOn(crypto.subtle, "digest").mockImplementation(async (_, data) => new Uint8Array(createHash("sha256").update(data as Uint8Array).digest()).buffer);
    const s = { parts: [] as Incoming[], asks: [] as unknown[], load: async () => JSON.stringify({ type: "excalidraw", elements: [box("x")], files: {} }) as string | null };
    const scenes: string[] = [];
    const refused: string[] = [];
    const guests: { room: CanvasRoom; out: Incoming[]; problems: string[]; online: boolean }[] = [];
    const call = (async (cmd: string, a: { scene?: string; error?: string; parts?: Part[] } = {}) => {
      if (cmd === "room_canvas_take") return { parts: s.parts.splice(0), cursors: [], asks: s.asks.splice(0) };
      if (cmd === "bead_show") return added;
      if (cmd === "canvas_load") return s.load();
      if (cmd === "room_canvas_send") for (const g of guests) if (g.online) void g.room.receive(structuredClone(a.parts!));
      if (cmd === "room_canvas_send_for") scenes.push(a.scene!);
      if (cmd === "room_canvas_refuse") refused.push(a.error!);
      return null;
    }) as never;
    const join = (from: string, role: "collaborator" | "owner" = "collaborator") => {
      const out: Incoming[] = [];
      const problems: string[] = [];
      const g = { out, problems, online: true, room: new CanvasRoom({ send: async (p) => void out.push(...p.map((x): Incoming => ({ ...structuredClone(x), from, role }))) }, "guest", undefined, undefined, (m) => problems.push(m)) };
      guests.push(g);
      return g;
    };
    const take = () => live.hostTake("p1", call);
    /** Runs `ms`, handing the host what guests sent every 100 ms unless `held`. */
    const run = async (ms: number, held = false) => {
      for (let t = 0; t < ms; t += 100) {
        await vi.advanceTimersByTimeAsync(100);
        // Hashes and pictures take real time.
        await new Promise((next) => setImmediate(next));
        for (const go of drawing.held.values()) go();
        drawing.held.clear();
        if (held) continue;
        for (const g of guests) s.parts.push(...g.out.splice(0));
        if (s.parts.length) void take();
      }
    };
    /** m1 presses Send in window `g`, the first to join when not said. */
    const send = async (g = guests[0]) => {
      s.asks = [{ ...ask, drew: (await g.room.open("yoke-1/c1")).drew() }];
      void take();
    };
    /** Waits, the room's clock still, for `done`: a hash or a picture is slow on a busy Mac. */
    const until = async (done: () => boolean) => {
      const from = performance.now();
      while (!done() && performance.now() - from < 4_000) {
        await new Promise((next) => setImmediate(next));
        for (const go of drawing.held.values()) go();
        drawing.held.clear();
      }
    };
    /** Until `n` Sends have gone or been refused. */
    const answered = (n: number) => until(() => scenes.length + refused.length >= n);
    /** What guest `g` answers the host with, not yet handed to it. */
    const answer = async (g: (typeof guests)[0]) => {
      await until(() => g.out.some((p) => p.op === "sync2"));
      return g.out.splice(0).filter((p) => p.op === "sync2");
    };
    return { s, scenes, refused, join, take, run, send, answered, answer };
  }

  it("after the host's Yoke restarted and lost an edit it hadn't saved", async () => {
    const h = await setup();
    const m1 = h.join("m1");
    (await m1.room.open("yoke-1/c1")).edit([box("y")], {});
    await h.run(500, true);
    // Everything m1 sent went to the Yoke that quit.
    m1.out.length = 0;
    await h.send();
    await h.run(2_000);
    await h.answered(1);
    expect(h.refused).toEqual([]);
    expect(h.scenes.map(shapes)).toEqual([["x", "y"]]);
  });

  it("when the edit and the Send are taken while the canvas is first being opened", async () => {
    const h = await setup();
    const m1 = h.join("m1");
    (await m1.room.open("yoke-1/c1")).edit([box("y")], {});
    await h.run(500, true);
    let open!: () => void;
    const file = await h.s.load();
    h.s.load = () => new Promise((r) => (open = () => r(file)));
    h.s.parts = m1.out.splice(0).filter((p) => p.op === "update");
    void h.take();
    await h.run(200, true);
    await h.send();
    await h.run(200, true);
    open();
    await h.run(2_000);
    await h.answered(1);
    expect(h.refused).toEqual([]);
    expect(h.scenes.map(shapes)).toEqual([["x", "y"]]);
  });

  it.each([[false, "reached the owner"], [true, "was lost with the restart"]])("when an edit of the owner's never reached the sender before the owner's Yoke restarted, and the sender's own, lost: %s, %s", async (lost) => {
    const h = await setup();
    const m1 = h.join("m1");
    const canvas = await m1.room.open("yoke-1/c1");
    // The owner's Yoke before it restarted.
    const sent: Part[] = [];
    const before = new CanvasRoom({ send: async (p) => void sent.push(...p) }, "host", h.s.load);
    const own = await before.open("yoke-1/c1");
    const swap = async () => {
      await before.receive(m1.out.splice(0));
      await before.flushNow("yoke-1/c1");
      await m1.room.receive(structuredClone(sent.splice(0)));
    };
    await swap();
    await swap();
    own.edit([box("img")], {});
    await before.flushNow("yoke-1/c1");
    sent.length = 0;
    // These wait at m1 for the one that got lost, a delete of the first `x` among them.
    for (const version of [2, 3]) {
      own.edit([box("x", { version, x: version })], {});
      await swap();
    }
    expect(canvas.doc.store.pendingDs).toBeTruthy();
    m1.out.length = 0;
    canvas.edit([box("y")], {});
    await h.run(1_000, lost);
    if (lost) m1.out.length = 0;
    await h.send();
    await h.run(2_000);
    await h.answered(1);
    expect([h.scenes.map(shapes), h.refused]).toEqual([[["x", "y"]], []]);
  });

  it("when the sender is an Owner who holds a shape only as deleted, its newer versions waiting for a lost edit", async () => {
    // Yjs picks by random client ids: over twelve goes, the delete would win at least once.
    for (let i = 0; i < 12; i++) {
      const h = await setup();
      const m1 = h.join("m1", "owner");
      const canvas = await m1.room.open("yoke-1/c1");
      const sent: Part[] = [];
      // The owner's Yoke before it restarted.
      const before = new CanvasRoom({ send: async (p) => void sent.push(...p) }, "host", h.s.load);
      const own = await before.open("yoke-1/c1");
      const swap = async () => {
        await before.receive(m1.out.splice(0));
        await before.flushNow("yoke-1/c1");
        await m1.room.receive(structuredClone(sent.splice(0)));
      };
      await swap();
      await swap();
      own.edit([box("img")], {});
      await before.flushNow("yoke-1/c1");
      sent.length = 0;
      for (const version of [2, 3]) {
        own.edit([box("x", { version, x: version })], {});
        await swap();
      }
      expect(canvas.elements.has("x")).toBe(false);
      m1.out.length = 0;
      h.s.load = async () => JSON.stringify({ elements: [box("x", { version: 3, x: 3 })] });
      canvas.edit([box("y")], {});
      await h.run(300);
      await h.send();
      await h.run(1_000);
      await h.answered(1);
      expect([h.scenes.map((t) => elements(t).map((e) => `${e.id}@${e.x}`).sort()), h.refused]).toEqual([[["x@3", "y@0"]], []]);
      vi.useRealTimers();
    }
  });

  const NO_ANSWER = "the owner's Yoke couldn't send it: your Yoke didn't confirm your latest drawing in time. Check the canvas, then send it again";

  it("or is refused after 10 seconds when the sender is offline, whoever else answers", async () => {
    const h = await setup();
    const [m1, m2] = [h.join("m1"), h.join("m2")];
    m1.online = false;
    await h.send();
    await h.run(9_500);
    expect(m2.room).toBeTruthy();
    expect([h.scenes, h.refused]).toEqual([[], []]);
    await h.run(1_000);
    expect([h.scenes, h.refused]).toEqual([[], [NO_ANSWER]]);
    // Back, and sent again: it goes.
    m1.online = true;
    await h.send();
    await h.run(2_000);
    await h.answered(2);
    expect([h.scenes.length, h.refused.length]).toEqual([1, 1]);
  });

  it("when a batch of quick edits was too big to share, though the drawing isn't", async () => {
    const h = await setup();
    const m1 = h.join("m1");
    const canvas = await m1.room.open("yoke-1/c1");
    await h.run(500);
    // A drag: each step is a whole new version of the shape, and all go in one batch.
    const text = "t".repeat(900_000);
    for (let version = 1; version <= 10; version++) canvas.edit([box("y", { version, x: version, text })], {});
    // As the panel does at a press of Send.
    await m1.room.flushNow("yoke-1/c1");
    expect(m1.problems).toEqual([CHANGE_TOO_BIG]);
    await h.send();
    await h.run(2_000);
    await h.answered(1);
    expect(h.refused).toEqual([]);
    expect(h.scenes.map((t) => elements(t).map((e) => [e.id, e.x]))).toEqual([[["x", 0], ["y", 10]]]);
  });

  it("or is refused at once while an image on it is too big to share, and goes with the rest once that is deleted", async () => {
    const h = await setup();
    const m1 = h.join("m1");
    const canvas = await m1.room.open("yoke-1/c1");
    const img = box("img", { type: "image", fileId: "big" });
    canvas.edit([img], { big: { id: "big", dataURL: "d".repeat(1_100_000) } });
    await m1.room.flushNow("yoke-1/c1");
    canvas.edit([box("y")], {});
    // As the panel does at a press of Send.
    await m1.room.flushNow("yoke-1/c1");
    await h.send();
    await h.run(2_000);
    await h.answered(1);
    expect([m1.problems, h.scenes, h.refused]).toEqual([[expect.stringContaining(TOO_BIG)], [], ["the owner's Yoke couldn't send it: an image on the canvas hasn't come through. Images over 1 MB aren't shared live. Delete it or use a smaller one, then send it again"]]);
    // Another picked, then left unplaced: nobody sees it, so it doesn't hold up the Send or go with it.
    canvas.edit([{ ...img, version: 2, isDeleted: true }, box("picked", { type: "image", fileId: "none", width: 0, height: 0 })], {});
    await m1.room.flushNow("yoke-1/c1");
    await h.send();
    await h.run(2_000);
    await h.answered(2);
    expect(h.scenes.map((t) => elements(t).filter((e) => !e.isDeleted).map((e) => e.id).sort())).toEqual([["x", "y"]]);
  });

  it("and an answer to an earlier request doesn't count", async () => {
    const h = await setup();
    const m1 = h.join("m1");
    const canvas = await m1.room.open("yoke-1/c1");
    // The host asks m1 for what it lacks; the answer is still on its way when m1 draws more, which is lost.
    h.s.parts = m1.out.splice(0);
    void h.take();
    await h.run(500, true);
    const early = await h.answer(m1);
    expect(early.length).toBeGreaterThan(0);
    canvas.edit([box("y")], {});
    await h.run(500, true);
    m1.out.length = 0;
    m1.online = false;
    // It doesn't say what was drawn, so only the request tells.
    h.s.asks = [ask];
    void h.take();
    await h.run(300, true);
    h.s.parts = early;
    void h.take();
    await h.run(11_000, true);
    expect([h.scenes, h.refused]).toEqual([[], [NO_ANSWER]]);
  });

  it("and an answer in several pieces counts once its last piece is in", async () => {
    const h = await setup();
    const m1 = h.join("m1");
    const canvas = await m1.room.open("yoke-1/c1");
    const image = (id: string) => ({ [id]: { id, dataURL: id.repeat(300_000) } });
    for (const id of ["f1", "f2", "f3"]) canvas.edit([box(id)], image(id));
    await h.run(500, true);
    m1.out.length = 0;
    await h.send();
    await h.run(300, true);
    const answer = await h.answer(m1);
    const messages = [...new Set(answer.map((p) => p.id))];
    expect(messages.length).toBeGreaterThan(2);
    for (const id of messages) {
      expect([h.scenes, h.refused]).toEqual([[], []]);
      h.s.parts = answer.filter((p) => p.id === id);
      void h.take();
      await h.run(300, true);
    }
    await h.answered(1);
    expect(h.scenes.map(shapes)).toEqual([["f1", "f2", "f3", "x"]]);
  });

  it("and an answer missing a piece doesn't count", async () => {
    const h = await setup();
    const m1 = h.join("m1");
    const canvas = await m1.room.open("yoke-1/c1");
    const image = (id: string) => ({ [id]: { id, dataURL: id.repeat(300_000) } });
    for (const id of ["f1", "f2", "f3"]) canvas.edit([box(id)], image(id));
    await h.run(500, true);
    m1.out.length = 0;
    // It doesn't say what was drawn, so only the count of pieces tells.
    h.s.asks = [ask];
    void h.take();
    await h.run(300, true);
    const answer = await h.answer(m1);
    const lost = [...new Set(answer.map((p) => p.id))][1];
    h.s.parts = answer.filter((p) => p.id !== lost);
    void h.take();
    await h.run(11_000, true);
    expect([h.scenes, h.refused]).toEqual([[], [NO_ANSWER]]);
  });

  it("from the window that pressed Send, not another of the same person's that answers first", async () => {
    const h = await setup();
    const [idle, drew] = [h.join("m1"), h.join("m1")];
    await idle.room.open("yoke-1/c1");
    (await drew.room.open("yoke-1/c1")).edit([box("y")], {});
    await h.run(500, true);
    // Sent from the other one before.
    await h.send(idle);
    await h.run(2_000);
    await h.answered(1);
    h.scenes.length = 0;
    (await drew.room.open("yoke-1/c1")).edit([box("z")], {});
    await h.run(500, true);
    idle.out.length = drew.out.length = 0;
    await h.send(drew);
    await h.run(300, true);
    const late = await h.answer(drew);
    h.s.parts = await h.answer(idle);
    expect(h.s.parts.length).toBeGreaterThan(0);
    void h.take();
    await h.run(1_000, true);
    expect([h.scenes, h.refused]).toEqual([[], []]);
    h.s.parts = late;
    void h.take();
    await h.run(500, true);
    await h.answered(1);
    expect(h.scenes.map(shapes)).toEqual([["x", "y", "z"]]);
  });

  it.each([[false, "and goes when the host has what they drew"], [true, "and is refused when that was lost"]])("when its sender's Yoke restarts before the owner approves it, lost: %s, %s", async (lost) => {
    const h = await setup();
    const m1 = h.join("m1");
    const canvas = await m1.room.open("yoke-1/c1");
    canvas.edit([box("y")], {});
    await h.run(1_000, lost);
    const drew = canvas.drew();
    // Its drawings are gone with it: the new window has only what the host sends.
    m1.out.length = 0;
    m1.online = false;
    h.join("m1");
    h.s.asks = [{ ...ask, drew }];
    void h.take();
    await h.run(11_000);
    await h.answered(1);
    expect([h.scenes.map(shapes), h.refused]).toEqual(lost ? [[], [NO_ANSWER]] : [[["x", "y"]], []]);
  });

  it("and big answers two windows of the same person gave to one request, their parts mixed, are both taken in", async () => {
    const h = await setup();
    const windows = [h.join("m1"), h.join("m1")];
    for (const [i, g] of windows.entries()) {
      const id = `f${i}`;
      (await g.room.open("yoke-1/c1")).edit([box(id)], { [id]: { id, dataURL: id.repeat(200_000) } });
    }
    await h.run(500, true);
    // One of them syncs, and the host asks for what it lacks: both hear it.
    h.s.parts = windows[1].out.splice(0).filter((p) => p.op === "sync1");
    windows[0].out.length = 0;
    void h.take();
    await h.run(500, true);
    const [a, b] = [await h.answer(windows[0]), await h.answer(windows[1])];
    expect(Math.min(a.length, b.length)).toBeGreaterThan(1);
    h.s.parts = a.flatMap((p, i) => (b[i] ? [p, b[i]] : [p])).concat(b.slice(a.length));
    windows[0].online = false;
    void h.take();
    await h.run(500, true);
    await h.send(windows[1]);
    await h.run(1_000);
    await h.answered(1);
    expect(h.refused).toEqual([]);
    expect(h.scenes.map(shapes)).toEqual([["f0", "f1", "x"]]);
  });

  it("from a Yoke too old to say which request it answers, whose answer is taken as it comes", async () => {
    const h = await setup();
    const m1 = h.join("m1");
    (await m1.room.open("yoke-1/c1")).edit([box("y")], {});
    await h.run(500, true);
    m1.out.length = 0;
    h.s.asks = [ask];
    void h.take();
    await h.run(300, true);
    h.s.parts = (await h.answer(m1)).map((p) => ({ ...p, id: "Ab3dEf6hIj9kLm2n" }));
    void h.take();
    await h.run(500, true);
    await h.answered(1);
    expect(h.scenes.map(shapes)).toEqual([["x", "y"]]);
  });

  it("with a shape as its sender last moved it, not as the host's file has it", async () => {
    // Yjs picks between the two by random client ids: over ten goes, the older one wins at least once.
    for (let i = 0; i < 10; i++) {
      const h = await setup();
      const m1 = h.join("m1");
      (await m1.room.open("yoke-1/c1")).edit([box("x", { version: 2, x: 70 })], {});
      await h.run(500, true);
      m1.out.length = 0;
      await h.send();
      await h.run(1_500);
      await h.answered(1);
      expect(h.scenes.map((t) => elements(t).map((e) => e.x))).toEqual([[70]]);
      vi.useRealTimers();
    }
  });
});
