// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";

const call = vi.fn(async (cmd: string, _a?: unknown): Promise<unknown> => (cmd === "channels_list" ? { channels: [{ id: "general", name: "General", at: 0 }, { id: "c1", name: "Product", at: 1 }], placed: { m1: "c1" } } : null));
const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" } };
const app = {
  call,
  render: vi.fn(),
  refreshProject: vi.fn(),
  setView: vi.fn((v: string) => { app.state.view = v; }),
  setMode: vi.fn(),
  initBeads: vi.fn(),
  selectedProject: () => p,
  state: { role: "host", projects: [p], selected: "p", status: new Map<string, unknown>([["p", { kitchen_id: "k", agents: [{ name: "sous", role: "sous", state: "idle", active: null }] }]]), beads: new Map(), mode: { kind: "view" }, view: "chat" },
};
vi.mock("../app", () => app);
const recorded = () => call.mock.calls.filter(([c]) => c === "chat_record");

beforeEach(() => {
  vi.resetModules();
  call.mockClear();
  app.state.view = "chat";
});

it("from a thread in another channel, a click on Help and a typed @help both show the greeting where it is, in General", async () => {
  const { chat, sendMessage } = await import("../chat");
  const { chatView } = await import("./chatView");
  const { openHelp } = await import("./helpCard");
  const channels = await import("./channelsPanel");
  const threads = await import("../threadOpen");
  const draw = () => chatView(p as never);
  chat.threads.set("p", [{ type: "sent", id: "m1", at: 1, text: "Ship it", to: "p", label: "Concierge" }]);
  channels.channelsOf("p");
  await vi.waitFor(() => expect(channels.channelsOf("p").channels).toHaveLength(2));
  for (const ask of [openHelp, () => void sendMessage(p as never, "@help")]) {
    channels.showChannel("p", "c1");
    threads.setThread("p", "m1");
    expect(draw().querySelector(".help-offers")).toBeNull();
    call.mockClear();
    ask();
    await vi.waitFor(() => expect(recorded()).toHaveLength(2));
    await vi.waitFor(() => expect(draw().querySelector(".msg.shown .help-offers")).not.toBeNull());
    expect(channels.currentChannel("p")).toBe("general");
    expect(threads.openThread("p")).toBeNull();
  }
});

it("leaves a person who went elsewhere before the greeting was saved where they are", async () => {
  const { chat } = await import("../chat");
  await import("./chatView");
  const { openHelp } = await import("./helpCard");
  chat.threads.set("p", []);
  openHelp();
  app.state.view = "board";
  await vi.waitFor(() => expect(recorded()).toHaveLength(2));
  await new Promise((r) => setTimeout(r, 0));
  expect(app.state.view).toBe("board");
});
