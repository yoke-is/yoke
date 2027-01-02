// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import type { CanvasAdapter } from "./adapter";
import { CanvasRoom } from "./canvasSync";
import { CanvasPanel } from "./panel";
import { guestPanel } from "./live";

/** Numbers from 0 up to `n`, the same ones for the same seed. */
const dice = (seed: number) => (n: number) => {
  seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
  return (seed >>> 8) % n;
};
const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

it("sends the last of a live drawing as the window goes away", async () => {
  let sent = 0;
  const live = { saves: false, link: {}, initial: async () => null, problems: () => () => {}, flush: async () => void sent++, close() {} };
  const panel = new CanvasPanel("t-1", "p", (async () => null) as never, document.createElement("div"), { canvas: "c", attached: true, kind: "task", live } as never, async () => ({ mount: () => ({ destroy() {} }) }) as never);
  await panel.start();
  window.dispatchEvent(new Event("pagehide"));
  expect(sent).toBe(1);
  await panel.close();
});

it("sends a drag's latest state when the window is hidden, before its batch is due", async () => {
  const sent: Parameters<CanvasRoom["receive"]>[0] = [];
  const call = (async (cmd: string, a: { parts: typeof sent }) => void (cmd === "guest_canvas_send" && sent.push(...a.parts))) as never;
  const live = guestPanel("room", call, "yoke-1", "c");
  const panel = new CanvasPanel("yoke-1", "p", call, document.createElement("div"), { canvas: "c", attached: true, kind: "task", live } as never, async () => ({ mount: () => ({ destroy() {} }) }) as never);
  await panel.start();
  sent.length = 0;
  const shape = { id: "a", version: 1, versionNonce: 1, type: "rectangle", x: 0, y: 0, width: 10, height: 10 };
  for (let n = 1; n <= 9; n++) live.link.edit([Object.assign(shape, { x: n, version: n })] as never, {});
  await settle();
  expect(sent).toEqual([]);
  const hidden = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  document.dispatchEvent(new Event("visibilitychange"));
  hidden.mockRestore();
  // Microtasks only: the batch's own timer can't have sent it.
  await settle();
  const host = new CanvasRoom({ send: async () => {} }, "host", async () => null);
  const canvas = await host.open("yoke-1/c");
  await host.receive(sent.map((p) => ({ ...p, from: "m1", role: "owner" })));
  expect(canvas.elements.get("a")).toMatchObject({ x: 9, version: 9 });
  await panel.close();
});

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

async function keyboardPanel() {
  let closes = 0;
  const head = document.createElement("div");
  const toggle = document.createElement("button");
  toggle.className = "task-canvas-toggle";
  head.append(toggle);
  const text = document.createElement("textarea");
  const adapter = { mount: (host: HTMLElement) => { host.append(text); return { destroy() {} }; } } as unknown as CanvasAdapter;
  const options = { canvas: "keys", attached: false, kind: "task", onClose: () => { closes++; } };
  const panel = new CanvasPanel("t-keys", "p", async () => null as never, head, options, async () => adapter);
  document.body.append(panel.el);
  await panel.start();
  return { panel, toggle, text, closes: () => closes };
}
const key = (at: HTMLElement, name: string) => {
  const e = new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true });
  at.dispatchEvent(e);
  return e;
};

it("Escape on Sketch controls requests close, but the drawing and Export keep their own Escape", async () => {
  const r = await keyboardPanel();
  try {
    r.toggle.focus();
    key(r.toggle, "Escape");
    expect(r.closes()).toBe(1);
    r.text.focus();
    key(r.text, "Escape");
    expect(r.closes()).toBe(1);
    r.panel.el.querySelector<HTMLButtonElement>('.export-canvas')!.click();
    const menu = r.panel.el.querySelector<HTMLElement>('.export-menu')!;
    expect(menu.hidden).toBe(false);
    key(menu.querySelector('button')!, 'Escape');
    expect(menu.hidden).toBe(true);
    expect(r.closes()).toBe(1);
  } finally { await r.panel.close(true); }
});

it("leaves text indentation to the drawing while trapping Tab from Sketch controls", async () => {
  const r = await keyboardPanel();
  try {
    r.text.addEventListener('keydown', e => {
      if (e.key === 'Tab' && !e.defaultPrevented) { r.text.value = '    Line'; e.preventDefault(); }
    });
    r.text.value = 'Line';
    r.text.focus();
    key(r.text, 'Tab');
    expect(r.text.value).toBe('    Line');
    expect(document.activeElement).toBe(r.text);
    r.toggle.focus();
    expect(key(r.toggle, 'Tab').defaultPrevented).toBe(true);
    expect(r.panel.el.contains(document.activeElement)).toBe(true);
  } finally { await r.panel.close(true); }
});

it("leaves Tab inside editor dialogs to the editor while trapping ordinary drawing controls", async () => {
  const r = await keyboardPanel();
  try {
    const host = r.text.parentElement!;
    const picker = document.createElement("div"); picker.setAttribute("role", "dialog"); picker.setAttribute("aria-modal", "true"); picker.setAttribute("data-state", "open");
    const color = document.createElement("button"); color.textContent = "Blue"; picker.append(color); host.append(picker);
    color.focus();
    expect(key(color, "Tab").defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(color);
    const row = document.createElement("div"); row.setAttribute("role", "dialog"); row.setAttribute("aria-modal", "true"); host.append(row);
    const tool = document.createElement("button"); row.append(tool); tool.focus();
    expect(key(tool, "Tab").defaultPrevented).toBe(true);
    expect(r.panel.el.contains(document.activeElement)).toBe(true);
  } finally { await r.panel.close(true); }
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
