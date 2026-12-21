// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TextBox } from "../voice/textBox";

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" }, chief: "AD" };
const call = vi.fn(async (cmd: string, a?: Record<string, unknown>): Promise<unknown> => {
  if (cmd === "chat_send") return { type: "sent", id: a!.message ?? "m1", at: Date.now(), text: a!.text, to: "p", label: "AD" };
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
const sources = () => call.mock.calls.filter(([c]) => c === "chat_send").map(([, a]) => [(a as Record<string, unknown>).text, (a as Record<string, unknown>).source]);

describe("each send names the window path that sent it", () => {
  beforeEach(() => {
    vi.resetModules();
    call.mockClear();
    store.clear();
    document.body.replaceChildren();
  });

  it("tells Enter in the composer from its Send button", async () => {
    const { composer } = await import("./composer");
    const draw = () => document.body.replaceChildren(composer(p as never));
    app.render.mockImplementation(draw);
    draw();
    const box = () => document.querySelector<TextBox>(".vc-text")!;
    const write = (words: string) => {
      box().value = words;
      box().dispatchEvent(new Event("input"));
    };
    write("Entered");
    box().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await flush();
    write("Pressed");
    document.querySelector<HTMLButtonElement>(".vc-send")!.click();
    await flush();
    expect(sources()).toEqual([
      ["Entered", "composer-enter"],
      ["Pressed", "composer-send-button"],
    ]);
  });

  it("names Ask again as its own", async () => {
    const { askAgain } = await import("../chat");
    await askAgain(p as never, { id: "m0", at: 1, text: "Is the build out?", to: "p", label: "AD", replies: [], answered: false, author: { name: "Pat", role: "host" } } as never);
    expect(sources()).toEqual([["Is the build out?", "ask-again"]]);
  });
});
