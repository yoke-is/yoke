// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentState, Project } from "../logic";

const app = vi.hoisted(() => ({
  call: vi.fn(), render: vi.fn(), refreshProject: vi.fn(),
  state: { role: "host", joined: [] as unknown[], selected: "p", projects: [] as unknown[], mode: { kind: "view" }, view: "board", status: new Map<string, unknown>() },
}));
vi.mock("../app", () => app);
const channels = vi.hoisted(() => ({ current: "general", agents: null as string[] | null, placed: {} as Record<string, string | null> }));
vi.mock("../components/channelsPanel", async (real) => ({
  ...(await real<typeof import("../components/channelsPanel")>()),
  currentChannel: () => channels.current,
  channelOfMessage: async (_p: string, key: string) => channels.placed[key],
  limitedChannel: () => (channels.agents ? { name: "Design", agents: channels.agents } : null),
}));

const project = { id: "p", name: "Demo", chief: "Dragon", folder: "/demo", kitchen: { host: "local", name: "demo" } } as unknown as Project;
const picture = "data:image/png;base64,cGljdHVyZQ==";
const agent = (name: string, backend: string, state = "idle", role = "cook") => ({ name, backend, state, role, active: null });
const sends = () => app.call.mock.calls.filter(([cmd]) => cmd === "chat_send").map(([, a]) => a);
let refuse: { kind: string; message: string } | null = null;

beforeEach(() => {
  refuse = null;
  Object.assign(app.state, { role: "host", joined: [], view: "board", mode: { kind: "view" } });
  Object.assign(channels, { current: "general", agents: null, placed: { d1: "c-design", g1: "general", gone: null } });
  app.state.status.set("p", { agents: [agent("dragon", "claude", "idle", "sous"), agent("otter", "codex", "busy"), agent("fern", "claude")] });
  app.call.mockReset().mockImplementation(async (cmd: string, a: { text?: string }) => {
    if (cmd === "drawing_save") return "/tmp/Drawing-1.png";
    if (cmd === "chat_attach") return { path: "/work/Drawing-1.png", name: "Drawing-1.png", image: picture };
    if (cmd === "chat_send") {
      if (refuse) throw refuse;
      return { type: "sent", id: "m1", at: 1, text: a.text, to: "p", label: "otter" };
    }
    return null;
  });
});

const sender = async (...said: string[]) => {
  const { chatChannel, selectionSender } = await import("./sendToAgent");
  const { chat } = await import("../chat");
  chat.threads.set("p", ["d1", "g1", "gone"].map((id) => ({ type: "sent", id, at: 1, text: "Hi", to: "p", label: "otter" })));
  return selectionSender(project, "Yoke selection.png", "[block]", said, chatChannel("p"));
};

describe("sending a selection to an agent", () => {
  it("offers each agent with what runs it, then the Concierge", async () => {
    expect((await sender())!.choices()).toEqual([
      { cook: "otter", label: "otter", kind: "Codex", now: "working" },
      { cook: "fern", label: "fern", kind: "Claude Code", now: undefined },
      { cook: undefined, label: "Dragon", kind: "Claude Code", now: undefined },
    ]);
  });

  it("sends the words, the picture and the details to the agent picked, whoever the words name", async () => {
    const to = (await sender())!;
    expect(await to.send(to.choices()[0], "Ask @fern about this", picture)).toBe("Queued for otter, which is working: it waits its turn. The answer comes in the chat.");
    expect(sends()).toEqual([{
      id: "p", to: "p", cook: "otter", context: "[block]", message: expect.stringMatching(/^[0-9A-Z]{26}$/),
      text: `@otter Ask @fern about this\n\nAttached:\n- /work/Drawing-1.png\n\n![Yoke selection.png](${picture})`,
    }]);
  });

  it("says an agent that is blocked or paused won't start on it yet", async () => {
    app.state.status.set("p", { agents: [{ ...agent("otter", "codex", "blocked"), blocked: { reason: "permission prompt" } }, { ...agent("fern", "claude"), paused: "usage limit" }] });
    const to = (await sender())!;
    expect(to.choices().map((c) => c.now)).toEqual(["not taking work", "not taking work"]);
    expect(await to.send(to.choices()[0], "Look", picture)).toBe("Queued for otter, which isn’t taking work now: it waits until that clears. The answer comes in the chat.");
  });

  it("goes to the Concierge itself when that is picked, with words of its own when none are typed", async () => {
    const to = (await sender())!;
    expect(await to.send(to.choices()[2], "  ", picture)).toBe("Queued for Dragon. The answer comes in the chat.");
    expect(sends()[0]).toMatchObject({ cook: "sous", text: expect.stringMatching(/^Look at this part of Yoke\.\n\nAttached:/) });
  });

  it("stays in the channel it was drawn in, and offers only the agents that channel holds", async () => {
    Object.assign(app.state, { view: "chat" });
    Object.assign(channels, { current: "design", agents: ["fern"] });
    const to = (await sender())!;
    channels.current = "general";
    expect(to.choices().map((c) => c.label)).toEqual(["fern"]);
    await to.send(to.choices()[0], "Look", picture);
    expect(sends()[0]).toMatchObject({ cook: "fern", channel: "design" });
  });

  it.each([["the Inbox", "inbox", "board"], ["the Threads list", "view", "chat"]])("sends a private channel's message shown in %s to that channel, not General", async (_, kind, view) => {
    Object.assign(app.state, { mode: { kind }, view });
    const to = (await sender("p d1"))!;
    await to.send(to.choices()[0], "Look", picture);
    expect(sends()[0]).toMatchObject({ channel: "c-design" });
  });

  it("sends a message that names an agent, drawn as its pill, to that message's channel", async () => {
    const { saidUnder } = await import("./gesture");
    const { agentPill } = await import("../components/agentReference");
    const box = { left: 0, top: 0, right: 100, bottom: 50, width: 100, height: 50 } as DOMRect;
    const spies = [
      vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(box),
      vi.spyOn(Range.prototype, "getClientRects").mockReturnValue([box] as unknown as DOMRectList),
    ];
    try {
      document.body.innerHTML = '<div class="msg" data-msg="d1"><p>Ask </p></div>';
      document.querySelector("p")!.append(agentPill(project, agent("otter", "codex") as unknown as AgentState, "@otter", () => {}));
      const said = saidUnder({ left: 10, top: 10, right: 60, bottom: 30 }, "p");
      expect(said).toEqual(["p d1"]);
      const to = (await sender(...said))!;
      await to.send(to.choices()[0], "Look", picture);
      expect(sends()[0]).toMatchObject({ channel: "c-design" });
    } finally {
      for (const s of spies) s.mockRestore();
      document.body.replaceChildren();
    }
  });

  it.each([
    [["p d1", "p g1"],/more than one channel/], [["p d1", "#general"], /more than one channel/],
    [["p gone"], /can’t match/], [["other g1"], /can’t match/], [["p agents-own"], /can’t match/], [[""], /can’t match/], [["p g1", ""], /can’t match/],
  ])("sends nothing, and says why, for a selection showing %j", async (said, why) => {
    Object.assign(app.state, { view: "chat" });
    const to = (await sender(...said))!;
    await expect(to.send(to.choices()[0], "Look", picture)).rejects.toMatchObject({ message: expect.stringMatching(why) });
    expect(app.call).not.toHaveBeenCalled();
  });

  it("says why a send failed, and sends a second press under the same id", async () => {
    const { chat } = await import("../chat");
    const to = (await sender())!;
    refuse = { kind: "unreachable", message: "Couldn't reach imac." };
    await expect(to.send(to.choices()[1], "Look", picture)).rejects.toMatchObject({ message: "Couldn't reach imac." });
    expect(chat.sendError.has("p")).toBe(false);
    refuse = null;
    await to.send(to.choices()[1], "Look", picture);
    await to.send(to.choices()[1], "Look", picture);
    const ids = sends().map((s) => (s as { message: string }).message);
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[0]);
  });

  it("isn't offered to a Viewer, nor where no agent is known", async () => {
    Object.assign(app.state, { joined: [{ room: "p", access: "viewer" }] });
    expect(await sender()).toBeUndefined();
    app.state.joined = [];
    app.state.status.clear();
    expect(await sender()).toBeUndefined();
  });
});
