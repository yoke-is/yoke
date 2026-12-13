import { describe, expect, it, vi } from "vitest";
import { CanvasRoom, type El, type Part } from "./canvasSync";
import { guestPanel, guestTake, hostClosed, hostPanel } from "./live";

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
    const tab = guestPanel(call, "yoke-1");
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
    const call = (async (cmd: string) => (cmd === "canvas_load" ? file : null)) as never;
    const first = hostPanel("p9", call, "yoke-1");
    expect(JSON.parse((await first.initial())!).elements.map((e: El) => e.id)).toEqual(["old"]);
    first.close();
    hostClosed("p9");
    // Edited without a room meanwhile.
    file = JSON.stringify({ type: "excalidraw", elements: [{ id: "new", version: 1, versionNonce: 1, type: "rectangle", x: 0, y: 0, width: 10, height: 10 }], files: {} });
    const again = hostPanel("p9", call, "yoke-1");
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
    await live.guestPanel(call, "yoke-2").initial();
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
    await live.guestPanel(call, "yoke-3").initial();
    expect(asked).toHaveLength(1);
    await live.guestTake(call);
    expect(asked).toHaveLength(1);
    resync = true;
    await live.guestTake(call);
    expect(asked).toHaveLength(2);
  });
});
