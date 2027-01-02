// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TextBox } from "../voice/textBox";

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" }, chief: "AD" };
let failNext = 0;
const call = vi.fn(async (cmd: string, a?: Record<string, unknown>): Promise<unknown> => {
  if (cmd === "chat_send") {
    if (failNext > 0) {
      failNext--;
      throw { kind: "failed", message: "The swarm didn't answer." };
    }
    return { type: "sent", id: a!.message, at: Date.now(), text: a!.text, to: "p", label: "AD" };
  }
  return null;
});
const app = {
  call,
  render: vi.fn(),
  refreshProject: vi.fn(),
  setView: vi.fn(),
  setMode: vi.fn(),
  initBeads: vi.fn(),
  showNotice: vi.fn(),
  statusWriter: vi.fn(),
  selectedProject: () => p,
  state: { role: "host", projects: [p], selected: "p" as string | null, status: new Map<string, unknown>(), beads: new Map(), mode: { kind: "view" } },
};
vi.mock("../app", () => app);
const store = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k), clear: () => store.clear() });
const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};

describe("sending again after a failed send", () => {
  beforeEach(() => {
    vi.resetModules();
    call.mockClear();
    failNext = 0;
    store.clear();
    document.body.replaceChildren();
  });

  it("sends the same words under the same message id, and new words under a new one", async () => {
    const { composer } = await import("./composer");
    const draw = () => document.body.replaceChildren(composer(p as never));
    app.render.mockImplementation(draw);
    draw();
    const box = () => document.querySelector<TextBox>(".vc-text")!;
    const send = async (words?: string) => {
      if (words !== undefined) {
        box().value = words;
        box().dispatchEvent(new Event("input"));
      }
      box().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      await flush();
    };
    const ids = () => call.mock.calls.filter(([c]) => c === "chat_send").map(([, a]) => (a as Record<string, unknown>).message);

    const { onUsed } = await import("../called");
    const count = vi.fn();
    onUsed(count);
    failNext = 1;
    await send("Is the build out?");
    expect(count).not.toHaveBeenCalled();
    // The words came back with the failure; sending them again is a retry of that press.
    expect(box().value).toBe("Is the build out?");
    await send();
    expect(count.mock.calls, "only the one that went").toEqual([["message_sent"]]);
    const [first, retry] = ids();
    expect(first).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(retry).toBe(first);

    // Once sent, the same words again are a new message.
    await send("Is the build out?");
    expect(ids()).toHaveLength(3);
    expect(ids()[2]).not.toBe(first);
  });

  it("gives the same words a new id once the message that didn't go was taken back out of the thread", async () => {
    const { chat } = await import("../chat");
    const { composer } = await import("./composer");
    const draw = () => document.body.replaceChildren(composer(p as never));
    app.render.mockImplementation(draw);
    draw();
    const box = () => document.querySelector<TextBox>(".vc-text")!;
    const press = async () => {
      box().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      await flush();
    };
    const ids = () => call.mock.calls.filter(([c]) => c === "chat_send").map(([, a]) => (a as Record<string, unknown>).message as string);
    box().value = "Is the build out?";
    box().dispatchEvent(new Event("input"));
    failNext = 1;
    await press();
    chat.threads.set("p", [
      { type: "sent", id: ids()[0], at: 1, text: "Is the build out?", to: "p", label: "AD" },
      { type: "cancelled", id: ids()[0], at: 2, deleted: true },
    ]);
    await press();
    expect(ids()).toHaveLength(2);
    expect(ids()[1]).not.toBe(ids()[0]);
  });

  it("gives the same words a new id once the failed send is ten minutes old", async () => {
    const now = vi.spyOn(Date, "now");
    const start = 1_800_000_000_000;
    now.mockReturnValue(start);
    const { composer } = await import("./composer");
    const draw = () => document.body.replaceChildren(composer(p as never));
    app.render.mockImplementation(draw);
    draw();
    const box = () => document.querySelector<TextBox>(".vc-text")!;
    const press = async () => {
      box().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      await flush();
    };
    const ids = () => call.mock.calls.filter(([c]) => c === "chat_send").map(([, a]) => (a as Record<string, unknown>).message);
    box().value = "Is the build out?";
    box().dispatchEvent(new Event("input"));
    failNext = 2;
    await press();
    now.mockReturnValue(start + 9 * 60_000);
    await press();
    now.mockReturnValue(start + 9 * 60_000 + 10 * 60_000 + 1);
    await press();
    now.mockRestore();
    const [first, inTime, late] = ids();
    expect(inTime).toBe(first);
    expect(late).not.toBe(first);
  });
});

describe("the message box's redraw failing inside a send", () => {
  beforeEach(() => {
    vi.resetModules();
    call.mockClear();
    failNext = 0;
    store.clear();
    document.body.replaceChildren();
  });

  /** From now on, the composer's own next redraw throws once; the chat's draw as usual. */
  const failComposerDraw = (draw: () => void) => {
    let thrown = false;
    app.render.mockImplementation(() => {
      const caller = new Error().stack!.split("\n").find((l) => l.includes("/src/") && !l.includes(".test.ts"));
      if (!thrown && caller?.includes("/components/composer.ts")) {
        thrown = true;
        throw new Error("draw failed");
      }
      draw();
    });
    return () => thrown;
  };

  const setUp = async () => {
    const { composer } = await import("./composer");
    const draw = () => document.body.replaceChildren(composer(p as never));
    app.render.mockImplementation(draw);
    draw();
    const box = () => document.querySelector<TextBox>(".vc-text")!;
    const send = async (words: string) => {
      box().value = words;
      box().dispatchEvent(new Event("input"));
      box().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      await flush();
    };
    const banner = () => document.querySelector<HTMLElement>(".vc-banner")!;
    const ids = () => call.mock.calls.filter(([c]) => c === "chat_send").map(([, a]) => (a as Record<string, unknown>).message);
    return { draw, box, send, banner, ids };
  };

  it("a sent message stays sent: the box stays empty, with no error, and the same words again are a new message", async () => {
    const { draw, box, send, banner, ids } = await setUp();
    const thrown = failComposerDraw(draw);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await send("Is the build out?");
      expect(thrown()).toBe(true);
      expect(ids()).toHaveLength(1);
      expect(box().value).toBe("");
      expect(banner().hidden).toBe(true);
      await send("Is the build out?");
      expect(ids()).toHaveLength(2);
      expect(ids()[1]).not.toBe(ids()[0]);
    } finally {
      error.mockRestore();
    }
  });

  it("a refused message shows why it was refused, not the drawing error", async () => {
    const { draw, box, send, banner, ids } = await setUp();
    const thrown = failComposerDraw(draw);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      failNext = 1;
      await send("Is the build out?");
      expect(thrown()).toBe(true);
      expect(ids()).toHaveLength(1);
      expect(box().value).toBe("Is the build out?");
      expect(banner().hidden).toBe(false);
      expect(banner().querySelector("span")!.textContent).toBe("The swarm didn't answer.");
    } finally {
      error.mockRestore();
    }
  });
});
