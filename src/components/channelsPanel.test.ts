// @vitest-environment happy-dom
import { beforeAll, describe, expect, it, vi } from "vitest";

const launch = { id: "c-launch", name: "launch", at: 2 };
const general = { id: "general", name: "General", at: 0 };
let saved = { channels: [general, launch], placed: { m2: launch.id } as Record<string, string> };
const app = {
  call: vi.fn(async (cmd: string, a?: Record<string, unknown>): Promise<unknown> => {
    if (cmd === "channels_list") return saved;
    if (cmd === "channel_add") {
      const channel = { id: `c-${String(a!.name)}`, name: String(a!.name), at: 3, ...(a!.agents ? { agents: a!.agents as string[] } : {}), ...(a!.people ? { people: a!.people as string[] } : {}) };
      saved = { ...saved, channels: [...saved.channels, channel] };
      return { channel, view: saved };
    }
    if (cmd === "channel_people") {
      let before: string[] | null = null;
      saved = { ...saved, channels: saved.channels.map((c) => {
        if (c.id !== a!.channel) return c;
        before = (c as { people?: string[] }).people ?? null;
        const { people: _gone, ...rest } = c as typeof c & { people?: string[] };
        return a!.people ? { ...rest, people: a!.people as string[] } : rest;
      }) };
      return { view: saved, before };
    }
    if (cmd === "channel_agents") {
      let before: string[] | null = null;
      saved = { ...saved, channels: saved.channels.map((c) => {
        if (c.id !== a!.channel) return c;
        before = (c as { agents?: string[] }).agents ?? null;
        const { agents: _gone, ...rest } = c as typeof c & { agents?: string[] };
        return a!.agents ? { ...rest, agents: a!.agents as string[] } : rest;
      }) };
      return { view: saved, before };
    }
    return null;
  }),
  render: vi.fn(),
  state: { role: "host", joined: null as unknown, status: new Map<string, unknown>() },
};
let told: (e: { payload: string }) => void = () => undefined;
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async (_name: string, fn: typeof told) => { told = fn; return () => undefined; }) }));
vi.mock("../app", () => app);
vi.mock("../chat", () => ({ chat: {} }));
const dm = vi.hoisted(() => ({ dmLists: new Map<string, unknown>(), open: null as string | null, openDm: (() => {}) as (p: string, w: string) => void }));
vi.mock("../dm", () => ({
  dmLists: dm.dmLists,
  dmName: (_p: string, m: string) => ({ ann: "Ann Lee", bo: "Bo Diaz" } as Record<string, string>)[m] ?? m,
  dmOpen: () => dm.open,
  openDm: (p: string, w: string) => dm.openDm(p, w),
}));
const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};

const p = { id: "p" } as never;
const turns = [{ id: "m1" }, { id: "m2" }];
let panel: typeof import("./channelsPanel");
const draw = (waiting: string[] = []) => document.body.replaceChildren(panel.channelsPanel(p, turns, new Set(waiting)));
const names = () => [...document.querySelectorAll(".channel-row")].map((r) => [r.querySelector(".channel-name")!.textContent, r.querySelector(".channel-waiting")?.textContent ?? "", r.classList.contains("current")]);

beforeAll(async () => {
  panel = await import("./channelsPanel");
  panel.watchChannels();
  panel.channelsOf("p");
  await flush();
});

describe("the Channels panel", () => {
  it("reads the channels again when the backend says they changed", async () => {
    const was = saved;
    saved = { channels: [general, launch, { id: "c-web", name: "From the web", at: 4 }], placed: { ...was.placed, "s-1": "c-web" } };
    told({ payload: "another" });
    await flush();
    draw();
    expect(names().map(([n]) => n)).toEqual(["General", "launch"]);
    told({ payload: "p" });
    // Changed once more while that read is under way.
    const once = saved;
    saved = { ...once, channels: [...once.channels, { id: "c-two", name: "Second", at: 5 }] };
    told({ payload: "p" });
    await flush();
    draw();
    expect(names().map(([n]) => n)).toEqual(["General", "launch", "From the web", "Second"]);
    expect(panel.channelsOf("p").placed["s-1"]).toBe("c-web");
    saved = was;
    told({ payload: "p" });
    await flush();
  });

  it("stays in a channel someone else removed, so a send isn't said in General, until another is chosen", async () => {
    const was = saved;
    saved = { ...was, channels: [...was.channels, { id: "c-secret", name: "Secret", at: 5 }] };
    told({ payload: "p" });
    await flush();
    panel.choose("p", "c-secret");
    saved = was;
    told({ payload: "p" });
    await flush();
    draw();
    expect(panel.currentChannel("p")).toBe("c-secret");
    expect(panel.channelTurns("p", turns)).toEqual([]);
    expect(document.querySelector(".channel-error")!.textContent).toBe("Secret was removed. Choose another channel.");
    panel.choose("p", "general");
    draw();
    expect(panel.currentChannel("p")).toBe("general");
    expect(document.querySelector(".channel-error")).toBeNull();
  });

  it("stays in the removed channel when the answer to a change of another is what first shows it gone", async () => {
    const was = saved;
    const [launchOnly, both] = [{ channels: [general, { ...launch, agents: ["ada"] }], placed: {} }, { channels: [general, launch, { id: "c-secret", name: "Secret", at: 5 }], placed: {} }];
    app.state.status.set("gone", { agents: [] });
    saved = both;
    panel.channelsOf("gone");
    await flush();
    const click = (selector: string) => {
      document.body.replaceChildren(panel.channelsPanel({ id: "gone" } as never, [], new Set(), [{ name: "ada", label: "Ada" }]));
      document.querySelector<HTMLElement>(selector)!.click();
    };
    // A change to #launch while #Secret is on screen: its answer is the first news of the removal.
    panel.choose("gone", launch.id);
    click(".channel-agents-edit");
    click(".channel-every");
    app.call.mockImplementationOnce(async () => {
      panel.choose("gone", "c-secret");
      return { view: launchOnly, before: null };
    });
    click(".channel-agents-save");
    await flush();
    saved = launchOnly as never;
    told({ payload: "gone" });
    await flush();
    document.body.replaceChildren(panel.channelsPanel({ id: "gone" } as never, [], new Set()));
    expect(panel.currentChannel("gone")).toBe("c-secret");
    expect(document.querySelector(".channel-removed")!.textContent).toBe("Secret was removed. Choose another channel.");
    saved = was;
  });

  it("shows the chosen channel's messages and counts what waits on the person in the others", () => {
    draw(["m2"]);
    expect(names()).toEqual([["General", "", true], ["launch", "1", false]]);
    expect(panel.channelTurns("p", turns).map((t) => t.id)).toEqual(["m1"]);
    document.querySelector<HTMLButtonElement>('[data-channel="c-launch"]')!.click();
    draw(["m2"]);
    // On screen, it needs no count.
    expect(names()).toEqual([["General", "", false], ["launch", "", true]]);
    expect(panel.channelTurns("p", turns).map((t) => t.id)).toEqual(["m2"]);
  });

  it("gives a channel whose messages @-mention the person a blue count of its own, apart from what waits on them", () => {
    document.querySelector<HTMLButtonElement>('[data-channel="general"]')!.click();
    const turns3 = [...turns, { id: "m3" }];
    const placed = panel.channelsOf("p").placed;
    placed.m3 = launch.id;
    const mark = (id: string) => document.querySelector(`[data-channel="${id}"] .channel-mentions`);
    document.body.replaceChildren(panel.channelsPanel(p, turns3, new Set(["m3"]), [], [], new Set(["m2"])));
    expect([mark("c-launch")?.textContent, mark("c-launch")?.getAttribute("aria-label"), document.querySelector('[data-channel="c-launch"] .channel-waiting')?.textContent]).toEqual(["@", "1 message mentions you, not opened yet", "1"]);
    document.body.replaceChildren(panel.channelsPanel(p, turns3, new Set(), [], [], new Set(["m2", "m3"])));
    expect([mark("c-launch")?.textContent, document.querySelector('[data-channel="c-launch"] .channel-waiting')]).toEqual(["@2", null]);
    // The open channel's mentions are marked on the chat's rail.
    expect(mark("general")).toBeNull();
    document.querySelector<HTMLButtonElement>('[data-channel="c-launch"]')!.click();
    document.body.replaceChildren(panel.channelsPanel(p, turns3, new Set(), [], [], new Set(["m2", "m3"])));
    expect(mark("c-launch")).toBeNull();
    delete placed.m3;
    document.querySelector<HTMLButtonElement>('[data-channel="general"]')!.click();
  });

  it("opens a jumped-to message's channel once, so the person can leave it", () => {
    const jump = { key: "m2#0" };
    document.querySelector<HTMLButtonElement>('[data-channel="general"]')!.click();
    panel.revealChannel("p", jump.key, jump);
    expect(panel.currentChannel("p")).toBe(launch.id);
    document.querySelector<HTMLButtonElement>('[data-channel="general"]')!.click();
    panel.revealChannel("p", jump.key, jump);
    expect(panel.currentChannel("p")).toBe("general");
  });

  it("opens a jumped-to message's channel once the channels are read", async () => {
    const jump = { key: "m2" };
    expect(panel.revealChannel("q", jump.key, jump)).toBe(false);
    expect(panel.currentChannel("q")).toBe("general");
    await flush();
    expect(panel.revealChannel("q", jump.key, jump)).toBe(true);
    expect(panel.currentChannel("q")).toBe(launch.id);
  });

  it("doesn't hold a jump for channels that couldn't be read", async () => {
    app.call.mockRejectedValueOnce(new Error("down"));
    const jump = { key: "m2" };
    expect(panel.revealChannel("r", jump.key, jump)).toBe(false);
    app.render.mockClear();
    await flush();
    // Drawn again, so the waiting jump goes on.
    expect(app.render).toHaveBeenCalled();
    expect(panel.revealChannel("r", jump.key, jump)).toBe(true);
    expect(panel.currentChannel("r")).toBe("general");
  });

  it("reads them as soon as the swarm is ready when the first read came while it was being prepared", async () => {
    app.call.mockRejectedValueOnce({ kind: "preparing", message: "This project's swarm is being prepared. Try again shortly." });
    app.render.mockClear();
    expect(panel.channelsOf("s").channels.map((c) => c.id)).toEqual(["general"]);
    await flush();
    // Not drawn from the refused read: that draw would ask again at once, and be refused again.
    expect(app.render).not.toHaveBeenCalled();
    // The app draws once the swarm is ready, well inside the half minute a failed read waits.
    expect(panel.channelsOf("s").channels.map((c) => c.id)).toEqual(["general"]);
    await flush();
    expect(panel.channelsOf("s").channels.map((c) => c.id)).toEqual(["general", launch.id]);
  });

  it("offers Undo on a new channel until a send starts in it", async () => {
    draw();
    document.querySelector<HTMLButtonElement>(".channel-add")!.click();
    draw();
    const input = document.querySelector<HTMLInputElement>(".channel-input")!;
    input.value = "design";
    input.dispatchEvent(new Event("input"));
    input.form!.requestSubmit();
    await flush();
    draw();
    expect(panel.currentChannel("p")).toBe("c-design");
    expect(document.querySelector(".channel-undo")).not.toBeNull();
    panel.sendingIn("p", "c-design");
    draw();
    expect(document.querySelector(".channel-undo")).toBeNull();
  });

  it("adds a channel holding only the agents ticked, and says so on its row", async () => {
    const cooks = [{ name: "app", label: "App" }, { name: "rev", label: "Rev" }];
    const drawWith = () => document.body.replaceChildren(panel.channelsPanel(p, turns, new Set(), cooks));
    drawWith();
    document.querySelector<HTMLButtonElement>(".channel-add")!.click();
    drawWith();
    expect(document.querySelectorAll(".channel-agent")).toHaveLength(0);
    const every = document.querySelector<HTMLInputElement>(".channel-every")!;
    expect(every.checked).toBe(true);
    every.checked = false;
    every.dispatchEvent(new Event("change"));
    drawWith();
    const app_ = document.querySelector<HTMLInputElement>('.channel-agent[value="app"]')!;
    app_.checked = true;
    app_.dispatchEvent(new Event("change"));
    // Letting every agent in and then choosing again keeps the ticks.
    every.checked = true;
    every.dispatchEvent(new Event("change"));
    drawWith();
    expect(document.querySelectorAll(".channel-agent")).toHaveLength(0);
    const again = document.querySelector<HTMLInputElement>(".channel-every")!;
    again.checked = false;
    again.dispatchEvent(new Event("change"));
    drawWith();
    expect(document.querySelector<HTMLInputElement>('.channel-agent[value="app"]')!.checked).toBe(true);
    const input = document.querySelector<HTMLInputElement>(".channel-input")!;
    input.value = "marks";
    input.dispatchEvent(new Event("input"));
    input.form!.requestSubmit();
    await flush();
    expect(app.call).toHaveBeenLastCalledWith("channel_add", { id: "p", name: "marks", agents: ["app"] });
    drawWith();
    const row = document.querySelector<HTMLElement>('.channel-row[data-channel="c-marks"]')!;
    expect(row.querySelector(".channel-agents")?.textContent).toBe("App");
    expect(row.title).toBe("Only App can be asked here.");
    // A channel for every agent says nothing of them.
    expect(document.querySelector('.channel-row[data-channel="c-launch"] .channel-agents')).toBeNull();
  });

  it("says who needs to update before a private channel is made, and on one that has them", () => {
    const drawWith = (old: boolean) => document.body.replaceChildren(panel.channelsPanel(p, turns, new Set(), [], [{ id: "m1", label: "Bo" }, { id: "m2", label: "Cy", old }]));
    const marked = () => [...document.querySelectorAll(".channel-pick")].filter((l) => l.querySelector(".channel-old")).map((l) => l.textContent);
    drawWith(true);
    document.querySelector<HTMLButtonElement>(".channel-add")!.click();
    drawWith(true);
    expect(document.querySelector(".channel-old")).toBeNull();
    const everyone = document.querySelector<HTMLInputElement>(".channel-everyone")!;
    everyone.checked = false;
    everyone.dispatchEvent(new Event("change"));
    drawWith(true);
    expect(marked()).toEqual(["Cyneeds newest Yoke"]);
    expect(document.querySelector("p.channel-old")?.textContent).toContain("until they open this project in the newest Yoke for Mac");
    drawWith(false);
    expect(document.querySelector(".channel-old")).toBeNull();
    // The form is the module's, so it is closed for the next test.
    document.querySelector<HTMLButtonElement>(".channel-add")!.click();
    drawWith(false);
    expect(document.querySelector(".channel-form")).toBeNull();
  });

  it("makes a channel for chosen people, changes them, and Undo sets the earlier list back", async () => {
    const people = [{ id: "m1", label: "Bo" }, { id: "m2", label: "Cy" }];
    const drawWith = () => document.body.replaceChildren(panel.channelsPanel(p, turns, new Set(), [], people));
    drawWith();
    document.querySelector<HTMLButtonElement>(".channel-add")!.click();
    drawWith();
    expect(document.querySelector(".channel-note")?.textContent).toBe("From now on, only you and the people chosen can read what's said here.");
    const everyone = document.querySelector<HTMLInputElement>(".channel-everyone")!;
    expect(everyone.checked).toBe(true);
    everyone.checked = false;
    everyone.dispatchEvent(new Event("change"));
    drawWith();
    for (const id of ["m1", "m2"]) {
      const box = document.querySelector<HTMLInputElement>(`.channel-person[value="${id}"]`)!;
      box.checked = true;
      box.dispatchEvent(new Event("change"));
    }
    const input = document.querySelector<HTMLInputElement>(".channel-input")!;
    input.value = "plans";
    input.dispatchEvent(new Event("input"));
    input.form!.requestSubmit();
    await flush();
    expect(app.call).toHaveBeenLastCalledWith("channel_add", { id: "p", name: "plans", people: ["m1", "m2"] });
    drawWith();
    const row = () => document.querySelector<HTMLElement>('.channel-row[data-channel="c-plans"]')!;
    expect(row().querySelector(".channel-people")?.textContent).toBe("for you + 2");
    expect(row().title).toBe("Meant for you, Bo and Cy. From now on, only you and the people chosen can read what's said here.");

    // People: untick Cy and save.
    document.querySelector<HTMLButtonElement>(".channel-people-edit")!.click();
    drawWith();
    const cy = document.querySelector<HTMLInputElement>('.channel-people-form .channel-person[value="m2"]')!;
    expect(cy.checked).toBe(true);
    cy.checked = false;
    cy.dispatchEvent(new Event("change"));
    document.querySelector<HTMLButtonElement>(".channel-people-save")!.click();
    await flush();
    expect(app.call).toHaveBeenLastCalledWith("channel_people", { id: "p", channel: "c-plans", people: ["m1"] });
    drawWith();
    expect(row().querySelector(".channel-people")?.textContent).toBe("for you + 1");
    expect(document.querySelector(".channel-people-form")).toBeNull();

    // Saving the same list again changes nothing, and the Undo stays.
    const calls = app.call.mock.calls.length;
    document.querySelector<HTMLButtonElement>(".channel-people-edit")!.click();
    drawWith();
    expect(document.querySelector(".channel-people-form legend")?.textContent).toBe("People in plans");
    document.querySelector<HTMLButtonElement>(".channel-people-save")!.click();
    await flush();
    expect(app.call.mock.calls.length).toBe(calls);
    drawWith();
    expect(document.querySelector(".channel-people-undo")).not.toBeNull();

    // Undo sets Bo and Cy back, and has no Undo of its own.
    document.querySelector<HTMLButtonElement>(".channel-people-undo")!.click();
    await flush();
    expect(app.call).toHaveBeenLastCalledWith("channel_people", { id: "p", channel: "c-plans", people: ["m1", "m2"] });
    drawWith();
    expect(row().querySelector(".channel-people")?.textContent).toBe("for you + 2");
    expect(document.querySelector(".channel-people-undo")).toBeNull();
    // General is everyone's: no People there.
    document.querySelector<HTMLButtonElement>('.channel-row[data-channel="general"]')!.click();
    drawWith();
    expect(document.querySelector(".channel-people-edit")).toBeNull();
  });

  it("says a channel on the project's server can't be opened again, before and after it is made private", async () => {
    const people = [{ id: "m1", label: "Bo" }];
    const drawWith = () => document.body.replaceChildren(panel.channelsPanel(s, [], new Set(), [], people));
    const s = { ...(p as object), id: "served" } as never;
    const view = (only?: string[]) => ({ channels: [{ id: "general", name: "General", at: 0 }, { id: "c-0", name: "plans", at: 1, ...(only ? { people: only } : {}) }], placed: {}, on_server: ["c-0"] });
    const click = (q: string) => document.querySelector<HTMLElement>(q)!.click();
    app.call.mockResolvedValueOnce(view());
    drawWith();
    await flush();
    drawWith();
    click('.channel-row[data-channel="c-0"]');
    drawWith();
    click(".channel-people-edit");
    drawWith();
    expect(document.querySelector(".channel-people-form .channel-note")?.textContent).toContain("can't be opened to everyone again");
    click(".channel-everyone");
    drawWith();
    app.call.mockResolvedValueOnce({ view: view([]), before: null });
    click(".channel-people-save");
    await flush();
    drawWith();
    expect(document.querySelector(".channel-people-undo")).toBeNull();
    click(".channel-people-edit");
    drawWith();
    expect(document.querySelector(".channel-everyone")).toBeNull();
    expect(document.querySelector(".channel-person")).not.toBeNull();
    click(".channel-people-cancel");
  });

  it("changes the agents a channel holds, marks one no longer in the project, and Undo sets the earlier list back", async () => {
    saved = { ...saved, channels: [...saved.channels, { id: "c-room", name: "room", at: 9, agents: ["app", "dev"] } as never] };
    app.state.status.set("t", { agents: [] });
    panel.channelsOf("t");
    await flush();
    const s = { id: "t" } as never;
    const cooks = [{ name: "app", label: "App" }, { name: "rev", label: "Rev" }];
    const drawWith = () => document.body.replaceChildren(panel.channelsPanel(s, [], new Set(), cooks));
    panel.choose("t", "c-room");
    drawWith();
    const row = () => document.querySelector<HTMLElement>('.channel-row[data-channel="c-room"]')!;
    const gone = () => row().closest("li")!.querySelector(".channel-gone")?.textContent;
    expect(gone()).toBe("dev isn't in this project any more.");
    // Before the project's agents are read, none is said to have left.
    app.state.status.set("t", "loading");
    drawWith();
    expect(gone()).toBeUndefined();
    app.state.status.set("t", { agents: [] });
    drawWith();

    document.querySelector<HTMLButtonElement>(".channel-agents-edit")!.click();
    drawWith();
    expect(document.querySelector(".channel-agents-form legend")?.textContent).toBe("Agents in room");
    const box = (a: string) => document.querySelector<HTMLInputElement>(`.channel-agents-form .channel-agent[value="${a}"]`)!;
    expect(["app", "rev", "dev"].map((a) => box(a).checked)).toEqual([true, false, true]);
    expect(box("dev").closest("label")!.textContent).toBe("devnot in the project");
    for (const [a, on] of [["dev", false], ["rev", true]] as const) {
      box(a).checked = on;
      box(a).dispatchEvent(new Event("change"));
    }
    document.querySelector<HTMLButtonElement>(".channel-agents-save")!.click();
    await flush();
    expect(app.call).toHaveBeenLastCalledWith("channel_agents", { id: "t", channel: "c-room", agents: ["app", "rev"] });
    drawWith();
    expect(row().querySelector(".channel-agents")?.textContent).toBe("App, Rev");
    expect(gone()).toBeUndefined();
    expect(document.querySelector(".channel-agents-form")).toBeNull();

    document.querySelector<HTMLButtonElement>(".channel-agents-undo")!.click();
    await flush();
    expect(app.call).toHaveBeenLastCalledWith("channel_agents", { id: "t", channel: "c-room", agents: ["app", "dev"] });
    drawWith();
    expect(row().querySelector(".channel-agents")?.textContent).toBe("App, dev");
    expect(document.querySelector(".channel-agents-undo")).toBeNull();
    // General holds every agent: nothing to change there.
    panel.choose("t", "general");
    drawWith();
    expect(document.querySelector(".channel-agents-edit")).toBeNull();
  });
});

describe("an invited person's Channels panel", () => {
  const joined = (channels: unknown, outbox: unknown[] = []) => ({ room: "r", member: "sam", host: { name: "Dan" }, outbox, channels });
  const ours = { id: "c-ours", name: "ours", at: 4, people: ["sam", "bo"] };
  const shared = { channels: [general, launch, ours], placed: { m2: launch.id }, names: { sam: "Sam", bo: "Bo" } };
  const r = { id: "r" } as never;
  const drawGuest = (waiting: string[] = []) => document.body.replaceChildren(panel.channelsPanel(r, turns, new Set(waiting), [{ name: "app", label: "App" }]));

  it("lists the channels the host shared, without asking for them or offering to change them", () => {
    app.call.mockClear();
    app.state.joined = joined(shared);
    app.state.status.set("r", { agents: [] });
    expect(panel.hasChannels("r")).toBe(true);
    drawGuest(["m2"]);
    expect(names()).toEqual([["General", "", true], ["launch", "1", false], ["ours", "", false]]);
    expect(document.querySelector<HTMLElement>('[data-channel="c-ours"]')!.title).toBe("Only you, Dan and Bo can read what's said here.");
    document.querySelector<HTMLButtonElement>('[data-channel="c-ours"]')!.click();
    drawGuest();
    expect(document.querySelector(".channel-add, .channel-agents-edit, .channel-people-edit, .channel-undo")).toBeNull();
    expect(app.call).not.toHaveBeenCalled();
  });

  it("shows each message only in its channel, one still on its way included", () => {
    app.state.joined = joined(shared, [{ id: "o1", channel: "c-launch" }, { id: "o2" }]);
    const all = [...turns, { id: "o1" }, { id: "o2" }];
    document.querySelector<HTMLButtonElement>('[data-channel="c-launch"]')!.click();
    expect(panel.channelTurns("r", all).map((t) => t.id)).toEqual(["m2", "o1"]);
    document.querySelector<HTMLButtonElement>('[data-channel="general"]')!.click();
    expect(panel.channelTurns("r", all).map((t) => t.id)).toEqual(["m1", "o2"]);
  });

  it("keeps a steer in its channel until the host's app says where it is", () => {
    app.state.joined = joined(shared);
    panel.placeSent("r", "s1", launch.id);
    document.querySelector<HTMLButtonElement>('[data-channel="c-launch"]')!.click();
    expect(panel.channelTurns("r", [{ id: "s1" }])).toHaveLength(1);
  });

  it("goes back to General when the channel on screen is taken from them", () => {
    app.state.joined = joined({ ...shared, channels: [general] });
    expect(panel.currentChannel("r")).toBe("general");
  });

  it("isn't there when the host's Yoke doesn't share channels, and the thread is whole", () => {
    for (const none of [undefined, null]) {
      app.state.joined = joined(none);
      expect(panel.hasChannels("r")).toBe(false);
      expect(panel.channelTurns("r", turns)).toEqual(turns);
    }
    app.state.joined = null;
  });
});

describe("whether a channel is for chosen people", () => {
  const read = async (project: string, channels: unknown[]) => {
    app.call.mockImplementationOnce(async () => ({ channels, placed: {} }));
    panel.channelsOf(project);
    await flush();
  };

  it("says so only for a channel with people chosen, not for one of chosen agents, one for everyone, or General", async () => {
    await read("fc1", [
      general,
      { id: "c-people", name: "people", at: 1, people: ["m-1"] },
      { id: "c-agents", name: "agents", at: 2, agents: ["dragon"] },
      { id: "c-both", name: "both", at: 3, agents: ["dragon"], people: ["m-1"] },
      { id: "c-open", name: "open", at: 4 },
    ]);
    expect(["general", "c-people", "c-agents", "c-both", "c-open"].map((id) => panel.forChosenPeople("fc1", id))).toEqual([false, true, false, true, false]);
  });

  it("says no for a channel it doesn't know, and for a project whose channels weren't read", async () => {
    await read("fc2", [general, { id: "c-people", name: "people", at: 1, people: ["m-1"] }]);
    expect(panel.forChosenPeople("fc2", "c-gone")).toBe(false);
    expect(panel.forChosenPeople("fc-unread", "c-people")).toBe(false);
  });
});

describe("direct messages above the channels", () => {
  const last = (from: string, when: number) => ({ id: `d-${when}`, from, to: "me", text: "hi", at: when, delivered: true, when });

  it("isn't there while the project has no conversations", () => {
    dm.dmLists.clear();
    draw();
    expect(document.querySelector('section[aria-label="Direct messages"]')).toBeNull();
  });

  it("lists each conversation by the other person's name, newest first, with its unread count, and opens one", () => {
    dm.dmLists.set("p", { me: "me", conversations: [{ with: "ann", last: last("ann", 3), unread: 2 }, { with: "bo", last: last("bo", 9), unread: 0 }] });
    dm.open = "bo";
    const opened: string[] = [];
    dm.openDm = (project, other) => void opened.push(`${project}:${other}`);
    draw();
    const section = document.querySelector('section[aria-label="Direct messages"]')!;
    // Above the channels.
    expect(section.nextElementSibling?.textContent).toContain("Channels");
    const rows = [...section.querySelectorAll(".dm-row")].map((r) => [r.querySelector(".dm-row-name")!.textContent, r.querySelector(".dm-row-unread")?.getAttribute("aria-label") ?? "", r.getAttribute("aria-current")]);
    expect(rows).toEqual([["Bo Diaz", "", "true"], ["Ann Lee", "2 unread", null]]);
    section.querySelector<HTMLButtonElement>('[data-with="ann"]')!.click();
    expect(opened).toEqual(["p:ann"]);
    dm.dmLists.clear();
    dm.open = null;
  });
});
