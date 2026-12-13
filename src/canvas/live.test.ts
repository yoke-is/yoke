import { describe, expect, it } from "vitest";
import { CanvasRoom, type El, type Part } from "./canvasSync";
import { guestPanel, guestTake } from "./live";

describe("a guest's live canvas tab", () => {
  it("draws what the host sent after the tab read the canvas but before the editor was listening", async () => {
    const box: El = { id: "box", version: 1, versionNonce: 1 };
    const sent: Part[] = [];
    const host = new CanvasRoom({ send: async (parts) => void sent.push(...parts) }, "host", async () => JSON.stringify({ type: "excalidraw", elements: [box], files: {} }));
    const call = (async (cmd: string, a: { parts?: Part[] } = {}) => {
      if (cmd === "guest_canvas_send") return host.receive(a.parts!.map((p) => ({ ...p, from: "m1" })));
      if (cmd === "guest_canvas_take") return sent.splice(0);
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
});
