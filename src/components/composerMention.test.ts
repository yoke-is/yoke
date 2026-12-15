// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" }, chief: "AD" };
const call = vi.fn(async (cmd: string, a?: Record<string, unknown>): Promise<unknown> => {
  if (cmd === "chat_send") return { type: "sent", id: "m1", at: Date.now(), text: a!.text, to: "p", label: "AD" };
  if (cmd === "chat_attach") return { path: a!.path, name: String(a!.path).split("/").pop(), thumb: "data:image/png;base64,AAAA" };
  if (cmd === "screenshot_access") return "granted";
  if (cmd === "screenshot_take") throw { kind: "failed", message: "no screen" };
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
const open = vi.fn();
vi.mock("@tauri-apps/plugin-dialog", () => ({ open }));
const store = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k), clear: () => store.clear() });

describe("@-mentions in the composer", () => {
  beforeEach(() => {
    vi.resetModules();
    call.mockClear();
    store.clear();
    document.body.replaceChildren();
    app.state.status.set("p", { agents: [{ name: "improver", role: "eng" }, { name: "reviewer18", role: "eng" }] });
  });
  it("shows a picked agent as the pill the sent message shows, while the draft is still being written", async () => {
    const { composer } = await import("./composer");
    const draw = () => document.body.replaceChildren(composer(p as never));
    app.render.mockImplementation(draw);
    draw();
    const text = document.querySelector("textarea")!;
    text.value = "@impro";
    text.selectionStart = text.selectionEnd = text.value.length;
    text.dispatchEvent(new Event("input", { bubbles: true }));
    expect([...document.querySelectorAll(".mentions li b")].map((b) => b.textContent)).toContain("@improver");
    text.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(text.value).toBe("@improver ");
    const marks = () => [...document.querySelectorAll(".vc-ghost-draft .vc-mark")].map((m) => m.textContent);
    expect(marks()).toEqual(["@improver"]);
    text.value = "@improver ask @reviewer18 and @nobody";
    text.dispatchEvent(new Event("input", { bubbles: true }));
    expect(marks()).toEqual(["@improver", "@reviewer18"]);
    expect(document.querySelector(".vc-ghost-draft")!.textContent).toBe(text.value);
  });
});
