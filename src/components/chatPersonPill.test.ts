// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" }, chief: "AD" };
const members = [
  { id: "m1", name: "Mark Smith", admitted: true, role: "owner" },
  { id: "m2", name: "Mary", admitted: true, role: "viewer" },
  { id: "m3", name: "Wren Ito", admitted: false, role: "collaborator" },
];
const call = vi.fn(async (cmd: string, a?: Record<string, unknown>): Promise<unknown> => {
  if (cmd === "chat_send") return { type: "sent", id: "m1", at: Date.now(), text: a!.text, to: "p", label: "AD" };
  if (cmd === "room_view") return { online: true, members, held: [] };
  if (cmd === "host_name") return "Ana Lee";
  if (cmd === "room_accountable") return { host: "Ana Lee", people: ["Ana Lee", "Mark Smith", "Sam"] };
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
  state: {
    role: "host",
    relayUp: true,
    joined: null as unknown,
    projects: [p],
    selected: "p" as string | null,
    status: new Map<string, unknown>(),
    beads: new Map(),
    mode: { kind: "view" },
  },
};
vi.mock("../app", () => app);
const openLive = vi.hoisted(() => vi.fn());
vi.mock("./liveView", async (actual) => ({ ...(await actual<typeof import("./liveView")>()), openLive }));
const store = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k), clear: () => store.clear() });

const settle = () => new Promise((r) => setTimeout(r, 0));

describe("a person's name on a kept message", () => {
  beforeEach(() => {
    vi.resetModules();
    store.clear();
    document.body.replaceChildren();
    app.state.status.set("p", { agents: [{ name: "sous", role: "sous" }] });
  });

  it("says whether their side panel is open after each redraw, though the message is drawn once", async () => {
    const { chat } = await import("../chat");
    const view = await import("./chatView");
    const draw = () => document.body.replaceChildren(view.chatView(p as never));
    chat.threads.set("p", [
      { type: "sent", id: "s1", at: 1, text: "can you check the copy?", to: "p", label: "AD", author: { id: "m1", name: "Mark Smith", role: "guest" } },
      { type: "reply", id: "s1", at: 2, file: "s1.md", seq: null, is_final: true, text: "Done." },
    ] as never);
    for (let i = 0; i < 3; i++) {
      draw();
      await settle();
    }
    const pill = () => document.querySelector<HTMLElement>(".msg .who .person-pill")!;
    const first = pill();
    expect(first.getAttribute("aria-pressed")).toBe("false");
    first.click();
    draw();
    // The message is kept from the last draw, not built again.
    expect(pill()).toBe(first);
    expect(pill().getAttribute("aria-pressed")).toBe("true");
    pill().click();
    draw();
    expect(pill().getAttribute("aria-pressed")).toBe("false");
  }, 20_000);
});
