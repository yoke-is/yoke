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

it("from a thread in another channel, a click on Help and a typed @help both open the greeting's own thread, in General", async () => {
  const { chat, sendMessage } = await import("../chat");
  const { chatView } = await import("./chatView");
  const { openHelp } = await import("./helpCard");
  const channels = await import("./channelsPanel");
  const threads = await import("../threadOpen");
  const { threadPanel } = await import("./threadPanel");
  // As the window does: the chat, then the thread open beside it.
  const draw = () => {
    const main = chatView(p as never);
    document.body.replaceChildren(...[main, threadPanel(p as never, "")].filter((x) => x !== null));
    return document.body;
  };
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
    const asked = (recorded()[0][1] as { event: { id: string } }).event.id;
    await vi.waitFor(() => expect(draw().querySelector(".thread-panel .msg.shown .help-offers")).not.toBeNull());
    expect(channels.currentChannel("p")).toBe("general");
    expect(threads.openThread("p")?.root).toBe(asked);
    // The channel holds the ask alone, with the way back into its thread.
    expect(document.querySelector(".chat .help-offers")).toBeNull();
    expect(document.querySelector(`.chat .thread-bar[data-thread="${asked}"]`)!.textContent).toContain("1 reply");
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
