import { describe, expect, it, vi } from "vitest";

// Pictures of a scene wait for the test to let them through.
const drawing = vi.hoisted(() => ({ held: new Map<string, () => void>() }));
vi.mock("./adapter", () => ({
  loadAdapter: async () => ({
    preview: (scene: string) => new Promise<Blob>((r) => drawing.held.set(scene, () => r(new Blob([scene])))),
  }),
}));
import { CanvasRoom, type El, type Incoming, type Part } from "./canvasSync";
import { guestPanel, guestTake, hostClosed, hostPanel } from "./live";

/** A bead whose comments name canvas `c1` as added to it. */
const added = { comments: [{ text: "Canvas: .yoke/canvas/yoke-1/c1.excalidraw (drawn in Yoke)" }] };

describe("a guest's live canvas tab", () => {
  it("draws what the host sent after the tab read the canvas but before the editor was listening", async () => {
    const box: El = { id: "box", version: 1, versionNonce: 1, type: "rectangle", x: 0, y: 0, width: 10, height: 10 };
    const sent: Part[] = [];
    const host = new CanvasRoom({ send: async (parts) => void sent.push(...parts) }, "host", async () => JSON.stringify({ type: "excalidraw", elements: [box], files: {} }));
    const call = (async (cmd: string, a: { parts?: Part[] } = {}) => {
      if (cmd === "guest_canvas_send") return host.receive(a.parts!.map((p) => ({ ...p, from: "m1" })));
      if (cmd === "guest_canvas_take") return { parts: sent.splice(0), resync: false };
      throw new Error(cmd);
    }) as never;
    const tab = guestPanel(call, "yoke-1", "c1");
    // The tab reads the canvas before the host has answered: nothing yet.
    expect(await tab.initial()).toBeNull();
    // The host's answer comes in while the editor is still loading.
    await new Promise((r) => setTimeout(r, 0));
    await guestTake(call);
    const drawn: unknown[] = [];
    tab.link.onRemote((elements) => drawn.push(...elements));
    expect(drawn).toEqual([box]);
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
    live.guestHostOnline(false);
    await live.guestPanel(call, "yoke-2", "c1").initial();
    expect(asked).toHaveLength(1);
    live.guestHostOnline(true);
    expect(asked).toHaveLength(2);
  });

  it("syncs every open canvas when the guest's connection comes back, whether or not the host looked away", async () => {
    vi.resetModules();
    const live = await import("./live");
    const asked: Part[] = [];
    let resync = false;
    const call = (async (cmd: string, a: { parts?: Part[] } = {}) => {
      if (cmd === "guest_canvas_send") asked.push(...a.parts!.filter((p) => p.op === "sync1"));
      if (cmd === "guest_canvas_take") return { parts: [], resync };
      return null;
    }) as never;
    await live.guestPanel(call, "yoke-3", "c1").initial();
    expect(asked).toHaveLength(1);
    await live.guestTake(call);
    expect(asked).toHaveLength(1);
    resync = true;
    await live.guestTake(call);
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
      if (cmd === "room_canvas_take") return fromGuest;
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
      if (cmd === "guest_canvas_take") return { parts: toGuest.splice(0), resync: false };
      return null;
    }) as never;
    const asked = live.guestCanvases(call, "yoke-1");
    await new Promise((r) => setTimeout(r, 0));
    await live.guestTake(call);
    expect(await asked).toEqual(["c1", "c2"]);
    vi.useFakeTimers();
    const silent = (async () => null) as never;
    const unanswered = live.guestCanvases(silent, "yoke-9");
    await vi.advanceTimersByTimeAsync(8000);
    expect(await unanswered).toBeNull();
    vi.useRealTimers();
  });

  it.each([false, true])("on the host, a picture of a canvas the room saved is dropped once a newer save lands (room closed between: %s)", async (reopened) => {
    vi.resetModules();
    const live = await import("./live");
    const pictures: string[] = [];
    let incoming: Incoming[] = [];
    const call = async (cmd: string, a: { png?: string } = {}) => {
      if (cmd === "bead_show") return added;
      if (cmd === "canvas_load") return null;
      if (cmd === "room_canvas_take") return incoming.splice(0);
      if (cmd === "canvas_picture") pictures.push(atob(a.png!));
      return null;
    };
    // A guest that joins a room fresh: its first edit carries its whole canvas.
    const joined = () => new CanvasRoom({ send: async (parts) => void incoming.push(...parts.map((p) => ({ ...p, from: "m1" }))) }, "guest").open("yoke-1/c1");
    let c = await joined();
    const draw = async (version: number) => {
      c.edit([{ id: "x", version, versionNonce: 1, type: "rectangle", x: 0, y: 0, width: 1, height: 1 }], {});
      await new Promise((r) => setTimeout(r, 300));
      await live.hostTake("p1", call as never);
      // The room saves a canvas no tab shows a second after its last edit.
      await vi.waitFor(() => expect([...drawing.held.keys()].filter((k) => k.includes(`"id":"x","version":${version}`))).toHaveLength(1), { timeout: 3000 });
    };
    await draw(1);
    if (reopened) {
      live.hostClosed("p1");
      c = await joined();
    }
    await draw(2);
    // The first picture finishes last, after the second save.
    const [first, second] = [...drawing.held.keys()];
    drawing.held.get(second)!();
    drawing.held.get(first)!();
    drawing.held.clear();
    await new Promise((r) => setTimeout(r, 50));
    expect(pictures).toHaveLength(1);
    expect(pictures[0]).toContain('"id":"x","version":2');
  }, 15_000);
});
