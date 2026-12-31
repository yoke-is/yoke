// @vitest-environment happy-dom
import { expect, it } from "vitest";
import type { CanvasAdapter } from "./adapter";
import { CanvasRoom } from "./canvasSync";
import { CanvasPanel } from "./panel";

/** Numbers from 0 up to `n`, the same ones for the same seed. */
const dice = (seed: number) => (n: number) => {
  seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
  return (seed >>> 8) % n;
};
const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

/** A panel for a canvas not added yet, whose saves wait for `answer`. */
async function open() {
  let draw!: (s: { text: string; empty: boolean }) => void;
  let answer: ((how: "added" | "unsure" | "refused") => void) | null = null;
  const adapter = {
    mount: (_el: HTMLElement, _scene: string | null, on: typeof draw) => {
      draw = on;
      return { destroy() {} };
    },
    preview: async () => new Blob(),
  } as unknown as CanvasAdapter;
  const call = (cmd: string) =>
    cmd !== "canvas_save"
      ? Promise.resolve(null)
      : new Promise((ok, no) => {
          answer = (how) => {
            answer = null;
            if (how === "added") ok("linked");
            else no(how === "unsure" ? { kind: "unconfirmed", message: "not confirmed: unread" } : { kind: "refused", message: "Viewers can't change this." });
          };
        });
  const panel = new CanvasPanel("t-1", "p", call as never, document.createElement("div"), { canvas: "c", attached: false, kind: "task" } as never, async () => adapter);
  await panel.start();
  const add = panel.el.querySelector<HTMLButtonElement>(".add-canvas")!;
  const discard = panel.el.querySelector<HTMLButtonElement>(".discard")!;
  return {
    panel, add, discard,
    status: () => panel.el.querySelector(".canvas-status")!.textContent!,
    draw: (text: string) => draw({ text, empty: !text }),
    waiting: () => answer !== null,
    answer: (how: "added" | "unsure" | "refused") => answer!(how),
  };
}

// The canvas hears only that the owner can't be reached, not whose connection is down.
it.each([["the owner is away", true], ["the guest is offline", false]])("a guest's Send while %s says the owner doesn't have the latest drawing, and blames no one", async (_, connected) => {
  let up = true;
  const room = new CanvasRoom({ send: async () => { if (!up) throw new Error("not connected"); } }, "guest");
  const canvas = await room.open("t-1/c");
  const live = { saves: false, initial: async () => null, link: {}, problems: () => () => {}, flush: () => room.flushNow("t-1/c"), close: () => {} };
  let asked = false;
  const options = { canvas: "c", attached: true, kind: "task", live, askHost: async () => void (asked = true) };
  const panel = new CanvasPanel("t-1", "p", (async () => null) as never, document.createElement("div"), options as never, async () => ({ mount: () => ({ destroy() {} }) }) as never);
  await panel.start();
  up = connected;
  room.setHostOnline(false);
  canvas.edit([{ id: "a", version: 1, versionNonce: 1 }], {});
  panel.el.querySelector<HTMLButtonElement>(".send-canvas")!.click();
  await settle();
  expect(panel.el.querySelector(".canvas-status")!.textContent).toBe("Couldn't send it: Yoke can't reach the owner right now, so they don't have your latest drawing yet");
  expect(asked).toBe(false);
  await panel.close();
});

it("never says a drawing is kept when closing would drop it, whatever is drawn, added and answered in between", async () => {
  const seen = new Set<string>();
  for (let seed = 1; seed <= 400; seed++) {
    const roll = dice(seed);
    const p = await open();
    let drawn = "", sent = "", saved: string | null = null;
    const steps: string[] = [];
    for (let i = 0; i < 14; i++) {
      const step = roll(4);
      if (step === 0) p.draw((drawn = ["", "a", "b"][roll(3)])), steps.push(`draw "${drawn}"`);
      else if (step === 1 && !p.add.disabled) (sent = drawn), p.add.click(), steps.push("add");
      else if (step === 2 && drawn) void p.panel.close(), steps.push("close");
      else if (step === 3 && p.waiting()) {
        const how = (["unsure", "unsure", "refused", "added"] as const)[roll(4)];
        p.answer(how);
        steps.push(how);
        if (how === "unsure") saved = sent;
        await settle();
        if (how === "added") break;
      } else continue;
      await settle();
      const status = p.status(), offer = p.discard.hidden ? null : p.discard.textContent;
      const at = `seed ${seed}: ${steps.join(", ")} -> "${status}" [${offer}]`;
      if (offer) seen.add(offer);
      if (offer === "Close") expect(drawn, at).toBe(saved);
      if (offer === "Close without adding") expect(saved, at).toBeNull();
      if (offer === "Close without saving") expect(drawn, at).not.toBe(saved);
      if (status.startsWith("It was saved, but")) expect(drawn, at).toBe(saved);
      if (status.startsWith("It was saved before")) expect(drawn, at).toBe("");
      if (status.startsWith("What you drew since")) expect(drawn && drawn !== saved, at).toBe(true);
      // These words name the button, so they go when it does.
      if (status.startsWith("Not added yet")) expect(offer, at).toBe("Close without adding");
      expect(p.add.disabled, at).toBe(!drawn || p.waiting());
    }
  }
  expect([...seen].sort()).toEqual(["Close", "Close without adding", "Close without saving"]);
});

it.each([[5, []], [0, ["r"]]])("sends the owner's canvas to agents without an image never placed, and not at all while one on it has no data here: %s wide", async (size, goes) => {
  const sent: string[] = [];
  const scene = JSON.stringify({ elements: [{ id: "i", type: "image", fileId: "big", width: size, height: size }, { id: "r", type: "rectangle" }], files: {} });
  const call = async (cmd: string, a: { scene: string }) => (cmd === "canvas_load" ? scene : cmd === "canvas_send" ? void sent.push(...JSON.parse(a.scene).elements.map((e: { id: string }) => e.id)) : undefined);
  const panel = new CanvasPanel("t-1", "p", call as never, document.createElement("div"), { canvas: "c", attached: true, kind: "task", onSent: async () => true } as never, async () => ({ mount: () => ({ destroy() {} }) }) as never);
  await panel.start();
  panel.el.querySelector<HTMLButtonElement>(".send-canvas")!.click();
  await settle();
  expect(panel.el.querySelector(".canvas-status")!.textContent).toMatch(size ? /^Couldn't send it: an image on the canvas hasn't come through/ : /^Sent to agents/);
  expect(sent).toEqual(goes);
});
