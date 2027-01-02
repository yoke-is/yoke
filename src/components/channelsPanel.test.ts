// @vitest-environment happy-dom
import { beforeAll, describe, expect, it, vi } from "vitest";
import { encodeReply } from "../replyLogic";

const launch = { id: "c-launch", name: "launch", at: 2 };
const general = { id: "general", name: "General", at: 0 };
let saved = { channels: [general, launch], placed: { m2: launch.id } as Record<string, string> };
const app = {
  call: vi.fn(async (cmd: string, a?: Record<string, unknown>): Promise<unknown> => {
    if (cmd === "channels_list" || cmd === "channels_latest") return saved;
    if (cmd === "channel_add") {
      const channel = { id: `c-${String(a!.name)}`, name: String(a!.name), at: 3, ...(a!.agents ? { agents: a!.agents as string[] } : {}), ...(a!.people ? { people: a!.people as string[] } : {}) };
      saved = { ...saved, channels: [...saved.channels, channel] };
      return { channel, view: saved };
    }
    if (cmd === "channel_remove") {
      if (Object.values(saved.placed).includes(String(a!.channel))) throw { kind: "invalid", message: "Messages were sent in it, so it stays." };
      const removed = saved.channels.find((c) => c.id === a!.channel);
      saved = { ...saved, channels: saved.channels.filter((c) => c.id !== a!.channel) };
      return { ...saved, removed };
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
  state: { role: "host", joined: [] as unknown[], status: new Map<string, unknown>() },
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
const room = vi.hoisted(() => ({ waits: "" }));
vi.mock("../room", () => ({ heldIn: (_p: string, channel: string) => channel === room.waits }));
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

  it("says which channel a mention is in, once the channels are read again for a message just come", async () => {
    const was = saved;
    const { mentionChannels: m } = panel;
    expect([m.of("p", "m2"), m.of("p", "m-new"), m.shown("p"), m.name("p", launch.id)]).toEqual([launch.id, undefined, "general", "launch"]);
    // Placed while an older read is under way: that one doesn't have it.
    told({ payload: "p" });
    saved = { ...was, placed: { ...was.placed, "m-new": launch.id } };
    await m.refresh("p");
    expect(m.of("p", "m-new")).toBe(launch.id);
    await flush();
    expect(m.of("p", "m-new")).toBe(launch.id);
    saved = was;
    told({ payload: "p" });
    await flush();
  });

  it("finds an answer the host's own window sent to a message moved meanwhile, and an agent's post there", async () => {
    const was = saved;
    const context = encodeReply({ id: "m2", source: "message|m2", from: "AD", text: "hi" });
    for (const e of [{ type: "sent", id: "late", context }, { type: "posted", id: "post", answers: "m2" }]) {
      saved = { ...saved, placed: { ...saved.placed, [e.id]: launch.id } };
      await panel.placeArrivals("p", [e as never]);
      expect(panel.channelsOf("p").placed[e.id]).toBe(launch.id);
    }
    saved = was;
    told({ payload: "p" });
    await flush();
  });

  it("undoes a move once however often it is pressed, and offers it again when it was refused", async () => {
    const view = { channels: [general, launch], placed: {} };
    app.call.mockResolvedValueOnce({ view, before: "general" });
    await panel.moveThread("p", "m9", launch.id, () => {});
    for (const refused of [true, false]) {
      app.call.mockClear();
      let answer!: () => void;
      app.call.mockReturnValueOnce(new Promise((ok, no) => (answer = () => (refused ? no({ message: "Not yet." }) : ok({ view, before: launch.id })))));
      const both = Promise.all([1, 2].map(() => panel.moveThread("p", "m9", "general", () => {}, true)));
      answer();
      await both;
      draw();
      expect([app.call.mock.calls.filter(([c]) => c === "thread_move").length, document.querySelector(".channel-error")?.textContent, !!document.querySelector(".thread-moved-undo")]).toEqual(refused ? [1, "Not yet.", true] : [1, undefined, false]);
    }
    told({ payload: "p" });
    await flush();
  });

  it("undoes a move beside New chat without leaving what is being written there", async () => {
    const { closeThreadList, showNewChat } = await import("../threadOpen");
    const view = { channels: [general, launch], placed: {} };
    const redraw = () => document.body.replaceChildren(panel.channelsPanel(p, turns, new Set(), [], [], new Set(), 0, () => {}));
    const undone = async () => {
      const show = vi.fn();
      app.call.mockResolvedValueOnce({ view, before: "general" });
      await panel.moveThread("p", "m9", launch.id, () => {});
      app.call.mockResolvedValueOnce({ view, before: launch.id });
      await panel.moveThread("p", "m9", "general", show, true);
      await new Promise((r) => requestAnimationFrame(r));
      return [show.mock.calls.length, document.activeElement?.textContent];
    };
    panel.showChannel("p", "general");
    app.render.mockImplementation(redraw);
    try {
      expect(await undone()).toEqual([1, "#General"]);
      showNewChat("p");
      expect(await undone()).toEqual([0, "New chat"]);
    } finally {
      app.render.mockReset();
      closeThreadList();
      told({ payload: "p" });
      await flush();
    }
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
    expect(panel.waitingWords("p")).toEqual({ channel: "c-secret", gone: true });
    expect(panel.channelName("p", "c-secret")).toBe("Secret");
    panel.choose("p", "general");
    expect(panel.currentChannel("p")).toBe("general");
    expect(panel.waitingWords("p")).toBeNull();
  });

  it("stays in the removed channel when the answer to a change of another is what first shows it gone", async () => {
    const was = saved;
    const [launchOnly, both] = [{ channels: [general, { ...launch, agents: ["ada"] }], placed: {} }, { channels: [general, launch, { id: "c-secret", name: "Secret", at: 5 }], placed: {} }];
    app.state.status.set("gone", { agents: [] });
    saved = both;
    panel.channelsOf("gone");
    await flush();
    const click = (selector: string) => {
      const list = panel.channelsPanel({ id: "gone" } as never, [], new Set(), [{ name: "ada", label: "Ada" }]);
      document.body.replaceChildren(list, ...[panel.channelSettingsPanel({ id: "gone" } as never)].filter((x) => x !== null));
      document.querySelector<HTMLElement>(selector)!.click();
    };
    // A change to #launch while #Secret is on screen: its answer is the first news of the removal.
    panel.choose("gone", launch.id);
    click(".channel-settings");
    click(".channel-every");
    app.call.mockImplementationOnce(async () => {
      panel.choose("gone", "c-secret");
      return { view: launchOnly, before: null };
    });
    click(".channel-settings-save");
    await flush();
    saved = launchOnly as never;
    told({ payload: "gone" });
    await flush();
    document.body.replaceChildren(panel.channelsPanel({ id: "gone" } as never, [], new Set()));
    expect(panel.currentChannel("gone")).toBe("c-secret");
    expect(panel.waitingWords("gone")).toEqual({ channel: "c-secret", gone: true });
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
    expect(mark("general")).toBeNull();
    document.querySelector<HTMLButtonElement>('[data-channel="c-launch"]')!.click();
    document.body.replaceChildren(panel.channelsPanel(p, turns3, new Set(), [], [], new Set(["m2", "m3"])));
    // Open, it counts them until they're read: the person may be away from Yoke.
    expect([mark("c-launch")?.textContent, document.querySelector('[data-channel="c-launch"].current')]).toEqual(["@2", expect.anything()]);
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
    // Nothing about it sits under the list: it's in the channel's settings.
    expect(document.querySelector(".channels .link, .channels .channel-row-actions")).toBeNull();
    const undo = () => {
      panel.openChannelSettings("p", "c-design");
      draw();
      return panel.channelSettingsPanel(p)!.querySelector<HTMLButtonElement>(".channel-undo");
    };
    expect(undo()?.textContent).toBe("Undo adding it");
    panel.sendingIn("p", "c-design");
    expect(undo()).toBeNull();
    panel.dropChannelSettings();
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
    const drawWith = () => {
      const list = panel.channelsPanel(p, turns, new Set(), [], people);
      document.body.replaceChildren(list, ...[panel.channelSettingsPanel(p)].filter((x) => x !== null));
    };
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
    expect(row().querySelector(".channel-people")?.textContent).toBe("+2");
    expect(row().title).toBe("Meant for you, Bo and Cy. From now on, only you and the people chosen can read what's said here.");

    // In its settings: untick Cy and save.
    document.querySelector<HTMLButtonElement>(".channel-settings")!.click();
    drawWith();
    const cy = document.querySelector<HTMLInputElement>('.channel-settings-panel .channel-person[value="m2"]')!;
    expect(cy.checked).toBe(true);
    cy.checked = false;
    cy.dispatchEvent(new Event("change"));
    document.querySelector<HTMLButtonElement>(".channel-settings-save")!.click();
    await flush();
    expect(app.call).toHaveBeenLastCalledWith("channel_people", { id: "p", channel: "c-plans", people: ["m1"] });
    drawWith();
    expect(row().querySelector(".channel-people")?.textContent).toBe("+1");
    expect(document.querySelector(".channel-settings-panel")).toBeNull();

    // Saving the same list again changes nothing, and the Undo stays.
    const calls = app.call.mock.calls.length;
    document.querySelector<HTMLButtonElement>(".channel-settings")!.click();
    drawWith();
    document.querySelector<HTMLButtonElement>(".channel-settings-save")!.click();
    await flush();
    expect(app.call.mock.calls.length).toBe(calls);
    drawWith();
    document.querySelector<HTMLButtonElement>(".channel-settings")!.click();
    drawWith();
    expect(document.querySelector(".channel-settings-panel .channel-people-undo")).not.toBeNull();

    // Undo sets Bo and Cy back, and has no Undo of its own.
    document.querySelector<HTMLButtonElement>(".channel-people-undo")!.click();
    await flush();
    expect(app.call).toHaveBeenLastCalledWith("channel_people", { id: "p", channel: "c-plans", people: ["m1", "m2"] });
    drawWith();
    expect(row().querySelector(".channel-people")?.textContent).toBe("+2");
    expect(document.querySelector(".channel-people-undo")).toBeNull();
    // The panel is still open, on the people set back.
    expect(document.querySelector<HTMLInputElement>('.channel-settings-panel .channel-person[value="m2"]')!.checked).toBe(true);
    // General is everyone's: no settings there.
    document.querySelector<HTMLButtonElement>('.channel-row[data-channel="general"]')!.click();
    drawWith();
    expect(document.querySelector(".channel-settings, .channel-settings-panel")).toBeNull();
  });

  it("says while a private channel is added to a moved project that it can't be opened again", async () => {
    const people = [{ id: "m1", label: "Bo" }];
    const note = async (id: string, moved: boolean) => {
      const q = { ...(p as object), id } as never;
      const drawWith = () => document.body.replaceChildren(panel.channelsPanel(q, [], new Set(), [], people));
      app.call.mockResolvedValueOnce({ channels: [general, launch], placed: {}, ...(moved ? { moved } : {}) });
      drawWith();
      await flush();
      drawWith();
      document.querySelector<HTMLElement>(".channel-add")!.click();
      drawWith();
      const said = document.querySelector(".channel-form .channel-people-choice .channel-note")!.textContent;
      document.querySelector<HTMLElement>(".channel-add")!.click();
      return said;
    };
    expect(await note("add-moved", true)).toContain("it can't be opened to everyone again");
    expect(await note("add-here", false)).toBe("From now on, only you and the people chosen can read what's said here.");
    expect(["add-moved", "add-here"].map((id) => panel.movableTo(id, "m1").length)).toEqual([0, 1]);
  });

  it("offers no move into or out of a channel Yoke can't tell the people of", async () => {
    const q = { ...(p as object), id: "untold" } as never;
    const plans = { id: "c-plans", name: "plans", at: 1 };
    app.call.mockResolvedValueOnce({ channels: [general, launch, plans], placed: { m2: "c-plans" }, unsure: ["c-plans"] });
    document.body.replaceChildren(panel.channelsPanel(q, [], new Set()));
    await flush();
    expect(["m1", "m2"].map((m) => panel.movableTo("untold", m).map((c) => c.id))).toEqual([[launch.id], []]);
  });

  it("drops a read begun before a change made here, and reads again", async () => {
    const q = { ...(p as object), id: "raced" } as never;
    const plans = { id: "c-plans", name: "plans", at: 1 };
    const before = { channels: [general], placed: {} };
    const after = { channels: [general, plans], placed: {} };
    const drawIt = () => document.body.replaceChildren(panel.channelsPanel(q, [], new Set()));
    const listed = () => names().map(([n]) => n);
    app.call.mockResolvedValueOnce(before);
    drawIt();
    await flush();
    drawIt();
    document.querySelector<HTMLElement>(".channel-add")!.click();
    drawIt();
    const input = document.querySelector<HTMLInputElement>(".channel-input")!;
    input.value = "plans";
    input.dispatchEvent(new Event("input"));
    let answer: (v: unknown) => void = () => undefined;
    app.call.mockImplementationOnce(() => new Promise((r) => { answer = r; }));
    told({ payload: "raced" });
    app.call.mockResolvedValueOnce({ channel: plans, view: after });
    document.querySelector<HTMLElement>(".channel-form .btn.primary")!.click();
    await flush();
    let last: (v: unknown) => void = () => undefined;
    app.call.mockImplementationOnce(() => new Promise((r) => { last = r; }));
    answer(before);
    await flush();
    drawIt();
    expect(listed()).toEqual(["General", "plans"]);
    last({ channels: [general, plans, { id: "c-web", name: "web", at: 2 }], placed: {} });
    await flush();
    drawIt();
    expect(listed()).toEqual(["General", "plans", "web"]);
  });

  it("offers no way back to Public in the settings of a private channel on the project's server", async () => {
    const people = [{ id: "m1", label: "Bo" }];
    const s = { ...(p as object), id: "served-settings" } as never;
    const drawWith = () => {
      const list = panel.channelsPanel(s, [], new Set(), [], people);
      document.body.replaceChildren(list, ...[panel.channelSettingsPanel(s)].filter((x) => x !== null));
    };
    const view = (only?: string[]) => ({ channels: [{ id: "general", name: "General", at: 0 }, { id: "c-0", name: "plans", at: 1, ...(only ? { people: only } : {}) }], placed: {}, moved: true, ...(only ? { unsure: ["c-0"] } : {}) });
    const click = (q: string) => {
      document.querySelector<HTMLElement>(q)!.click();
      drawWith();
    };
    const note = () => document.querySelector(".channel-access .channel-note")!.textContent;
    app.call.mockResolvedValueOnce(view());
    drawWith();
    await flush();
    drawWith();
    click('.channel-row[data-channel="c-0"]');
    click(".channel-settings");
    expect(note()).not.toContain("can't be opened to everyone again");
    expect(document.querySelector(".channel-unsure")).toBeNull();
    click(".channel-access-private");
    expect(note()).toContain("can't be opened to everyone again");
    document.querySelector<HTMLInputElement>(".channel-person")!.click();
    app.call.mockResolvedValueOnce({ view: view(["m1"]), before: null });
    click(".channel-settings-save");
    await flush();
    drawWith();
    click(".channel-settings");
    expect(document.querySelector(".channel-people-undo")).toBeNull();
    expect(document.querySelector(".channel-unsure")!.textContent).toContain("Yoke can't tell who some earlier messages here were for");
    expect(document.querySelector<HTMLButtonElement>(".channel-access-public")!.disabled).toBe(true);
    panel.dropChannelSettings();
  });

  it("changes the agents a channel holds, marks one no longer in the project, and Undo sets the earlier list back", async () => {
    saved = { ...saved, channels: [...saved.channels, { id: "c-room", name: "room", at: 9, agents: ["app", "dev"] } as never] };
    app.state.status.set("t", { agents: [] });
    panel.channelsOf("t");
    await flush();
    const s = { id: "t" } as never;
    const cooks = [{ name: "app", label: "App" }, { name: "rev", label: "Rev" }];
    const drawWith = () => {
      const list = panel.channelsPanel(s, [], new Set(), cooks);
      document.body.replaceChildren(list, ...[panel.channelSettingsPanel(s)].filter((x) => x !== null));
    };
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

    document.querySelector<HTMLButtonElement>(".channel-settings")!.click();
    drawWith();
    const box = (a: string) => document.querySelector<HTMLInputElement>(`.channel-settings-panel .channel-agent[value="${a}"]`)!;
    expect(["app", "rev", "dev"].map((a) => box(a).checked)).toEqual([true, false, true]);
    expect(box("dev").closest("label")!.textContent).toBe("devnot in the project");
    for (const [a, on] of [["dev", false], ["rev", true]] as const) {
      box(a).checked = on;
      box(a).dispatchEvent(new Event("change"));
    }
    document.querySelector<HTMLButtonElement>(".channel-settings-save")!.click();
    await flush();
    expect(app.call).toHaveBeenLastCalledWith("channel_agents", { id: "t", channel: "c-room", agents: ["app", "rev"] });
    drawWith();
    expect(row().querySelector(".channel-agents")?.textContent).toBe("App, Rev");
    expect(gone()).toBeUndefined();
    expect(document.querySelector(".channel-settings-panel")).toBeNull();

    document.querySelector<HTMLButtonElement>(".channel-settings")!.click();
    drawWith();
    document.querySelector<HTMLButtonElement>(".channel-settings-panel .channel-agents-undo")!.click();
    await flush();
    expect(app.call).toHaveBeenLastCalledWith("channel_agents", { id: "t", channel: "c-room", agents: ["app", "dev"] });
    drawWith();
    expect(row().querySelector(".channel-agents")?.textContent).toBe("App, dev");
    expect(document.querySelector(".channel-agents-undo")).toBeNull();
    // General holds every agent: nothing to change there.
    panel.choose("t", "general");
    drawWith();
    expect(document.querySelector(".channel-settings")).toBeNull();
  });
});

describe("groups", () => {
  const ana = [{ id: "m1", label: "Ana" }];
  const drawFor = (people: typeof ana, newChat?: () => void) => document.body.replaceChildren(panel.channelsPanel({ id: "g" } as never, [], new Set(), [], people, new Set(), 0, newChat));
  const press = (selector: string) => document.querySelector<HTMLButtonElement>(selector)!.click();

  it("are made with a name and at least one person, and listed under Groups", async () => {
    panel.channelsOf("g");
    await flush();
    drawFor([]);
    press(".group-add");
    drawFor([]);
    expect(document.querySelector(".channel-form")!.textContent).toContain("Invite people to the project first");
    drawFor(ana);
    const name = document.querySelector<HTMLInputElement>(".channel-input")!;
    name.value = "Engineering";
    name.dispatchEvent(new Event("input"));
    app.call.mockClear();
    press(".channel-form .primary");
    drawFor(ana);
    expect(document.querySelector(".channel-form .channel-error")!.textContent).toBe("Choose at least one person.");
    expect(app.call).not.toHaveBeenCalled();
    const box = document.querySelector<HTMLInputElement>(".channel-person")!;
    box.checked = true;
    box.dispatchEvent(new Event("change"));
    press(".channel-form .primary");
    await flush();
    drawFor(ana);
    expect(app.call).toHaveBeenCalledWith("channel_add", { id: "g", name: "Engineering", people: ["m1"] });
    expect([...document.querySelectorAll(".group-list .channel-name")].map((n) => n.textContent)).toContain("Engineering");
  });

  it("New chat shows only for someone who can start one", () => {
    const open = vi.fn();
    drawFor(ana);
    expect(document.querySelector(".new-chat")).toBeNull();
    drawFor(ana, open);
    press(".new-chat");
    expect(open).toHaveBeenCalledOnce();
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
    app.state.joined = [joined(shared)];
    app.state.status.set("r", { agents: [] });
    expect(panel.hasChannels("r")).toBe(true);
    drawGuest(["m2"]);
    expect(names()).toEqual([["ours", "", false], ["General", "", true], ["launch", "1", false]]);
    expect(document.querySelector(".group-list")!.textContent).toContain("ours");
    expect(document.querySelector<HTMLElement>('[data-channel="c-ours"]')!.title).toBe("Only you, Dan and Bo can read what's said here.");
    document.querySelector<HTMLButtonElement>('[data-channel="c-ours"]')!.click();
    drawGuest();
    expect(document.querySelector(".channel-add, .group-add, .channel-settings, .channel-undo")).toBeNull();
    expect(panel.movableTo("r", "m1")).toEqual([]);
    expect(app.call).not.toHaveBeenCalled();
  });

  it("reads the project again for a mention's channel, and shows the whole thread from a host who shares none", async () => {
    const other = { ...joined({ ...shared, placed: {} }), room: "r2" };
    app.state.joined = [other, joined(shared)];
    const { mentionChannels: m } = panel;
    expect([m.of("r", "m2"), m.of("r", "m-new"), m.shown("r")]).toEqual([launch.id, undefined, panel.currentChannel("r")]);
    app.call.mockImplementationOnce(async (cmd, args) => (cmd === "guest_view" && args?.id === "r" ? joined({ ...shared, placed: { ...shared.placed, "m-new": launch.id } }) : null));
    await m.refresh("r");
    expect(m.of("r", "m-new")).toBe(launch.id);
    // The other project joined is left as it was.
    expect([app.state.joined[0], app.state.joined.length]).toEqual([other, 2]);
    app.state.joined = [joined(null as never)];
    expect(m.shown("r")).toBeNull();
    app.state.joined = [joined(shared)];
    app.call.mockClear();
  });

  it("shows each message only in its channel, one still on its way included", () => {
    app.state.joined = [joined(shared, [{ id: "o1", channel: "c-launch" }, { id: "o2" }])];
    const all = [...turns, { id: "o1" }, { id: "o2" }];
    document.querySelector<HTMLButtonElement>('[data-channel="c-launch"]')!.click();
    expect(panel.channelTurns("r", all).map((t) => t.id)).toEqual(["m2", "o1"]);
    document.querySelector<HTMLButtonElement>('[data-channel="general"]')!.click();
    expect(panel.channelTurns("r", all).map((t) => t.id)).toEqual(["m1", "o2"]);
  });

  it("tells a private channel from a public one of the same name when asking where words go", () => {
    app.state.joined = [joined({ ...shared, channels: [general, { ...launch, name: "ours" }, ours] })];
    const line = panel.whereLine("r", { channel: "c-gone", gone: true }, true, () => undefined);
    const buttons = [...line.querySelectorAll<HTMLButtonElement>(".words-for-channel")];
    expect(buttons.map((b) => [b.textContent, !!b.querySelector("svg"), b.getAttribute("aria-label")])).toEqual([["#General", false, null], ["#ours", false, null], ["#ours", true, "#ours, private"]]);
    app.state.joined = [joined(shared)];
  });

  it("keeps a steer in its channel until the host's app says where it is", () => {
    app.state.joined = [joined(shared)];
    panel.placeSent("r", "s1", launch.id);
    document.querySelector<HTMLButtonElement>('[data-channel="c-launch"]')!.click();
    expect(panel.channelTurns("r", [{ id: "s1" }])).toHaveLength(1);
  });

  it("stays on a channel taken from them, showing nothing of General there, until they choose another", () => {
    app.state.joined = [joined({ ...shared, channels: [general] })];
    expect(panel.currentChannel("r")).toBe(launch.id);
    expect(panel.waitingWords("r")).toEqual({ channel: launch.id, gone: true });
    expect(panel.channelName("r", launch.id)).toBe("launch");
    expect(panel.channelTurns("r", turns)).toEqual([]);
    drawGuest();
    expect(names()).toEqual([["General", "", false]]);
    document.querySelector<HTMLButtonElement>('[data-channel="general"]')!.click();
    expect(panel.waitingWords("r")).toBeNull();
  });

  describe("a public channel", () => {
    const eng = (mine: string[]) => ({ id: "c-eng", name: "engineering", at: 5, joined: mine });
    const withEng = (mine: string[]) => joined({ ...shared, channels: [general, launch, ours, eng(mine)] });
    const join = () => document.querySelector<HTMLButtonElement>(".channel-join");
    const leave = () => document.querySelector<HTMLButtonElement>(".channel-leave");
    const row = () => document.querySelector<HTMLButtonElement>('[data-channel="c-eng"]')!;
    /** The host's answer to the next join or leave, held until the test gives it. */
    const held = () => {
      let done!: () => void, fail!: (e: unknown) => void;
      const answer = new Promise<void>((ok, no) => { done = ok; fail = no; });
      return { answer, done, fail };
    };
    const host = (answer: Promise<void>, view: unknown) => {
      const usual = app.call.getMockImplementation()!;
      app.call.mockImplementation(async (cmd, a) => (cmd === "guest_channel_join" ? answer : cmd === "guest_view" ? view : usual(cmd, a)));
      return () => app.call.mockImplementation(usual);
    };

    it("they aren't in has Join by its name, which asks the host once and then offers Leave", async () => {
      app.state.joined = [withEng([])];
      drawGuest();
      // Only that one: not General, one everyone is in, or a private one.
      expect(document.querySelectorAll(".channel-join")).toHaveLength(1);
      expect(row().parentElement!.contains(join())).toBe(true);
      expect(join()!.getAttribute("aria-label")).toBe("Join engineering");
      app.call.mockClear();
      const h = held(), back = host(h.answer, withEng(["sam"]));
      join()!.click();
      drawGuest();
      expect([join()!.textContent, join()!.disabled]).toEqual(["Joining…", true]);
      // The channel can be read meanwhile, and a second press asks nothing.
      row().click();
      join()!.disabled = false;
      join()!.click();
      drawGuest();
      expect(leave()).toBeNull();
      h.done();
      await flush();
      drawGuest();
      expect(app.call.mock.calls.filter(([cmd]) => cmd === "guest_channel_join")).toEqual([["guest_channel_join", { id: "r", channel: "c-eng", join: true }]]);
      expect(join()).toBeNull();
      expect(leave()!.textContent).toBe("Leave");
      back();
    });

    it("offers Leave only on screen, and Leave brings Join back", async () => {
      app.state.joined = [withEng(["sam"])];
      drawGuest();
      app.call.mockClear();
      const h = held(), back = host(h.answer, withEng([]));
      leave()!.click();
      h.done();
      await flush();
      drawGuest();
      expect(app.call.mock.calls[0]).toEqual(["guest_channel_join", { id: "r", channel: "c-eng", join: false }]);
      expect(leave()).toBeNull();
      expect(join()).not.toBeNull();
      back();
      app.state.joined = [withEng(["sam"])];
      document.querySelector<HTMLButtonElement>('[data-channel="general"]')!.click();
      drawGuest();
      expect([join(), leave()]).toEqual([null, null]);
    });

    it("says why the host didn't, keeps Join, and never puts back a project they left meanwhile", async () => {
      app.state.joined = [withEng([])];
      drawGuest();
      let h = held(), back = host(h.answer, null);
      join()!.click();
      h.fail({ kind: "invalid", message: "The owner's Yoke didn't answer." });
      await flush();
      drawGuest();
      expect(document.querySelector(".channel-error")!.textContent).toBe("engineering: The owner's Yoke didn't answer.");
      expect(join()!.disabled).toBe(false);
      back();
      h = held();
      back = host(h.answer, withEng(["sam"]));
      join()!.click();
      app.state.joined = [];
      h.done();
      await flush();
      expect(app.state.joined).toEqual([]);
      back();
      app.state.joined = [withEng([])];
      drawGuest();
      expect(document.querySelector(".channel-error")).toBeNull();
    });

    it("has Join, then Leave, for a Viewer too", () => {
      for (const [mine, shown] of [[[], ["Join", undefined]], [["sam"], [undefined, "Leave"]]] as const) {
        app.state.joined = [{ ...withEng([]), room: "other", member: "kim" }, { ...withEng([...mine]), access: "viewer" }];
        drawGuest();
        row().click();
        drawGuest();
        expect([join()?.textContent, leave()?.textContent]).toEqual(shown);
      }
      document.querySelector<HTMLButtonElement>('[data-channel="general"]')!.click();
    });

    it("has no Join for the host, who is in every channel", () => {
      app.state.joined = [];
      saved = { ...saved, channels: [...saved.channels, eng([])] };
      draw();
      expect(join()).toBeNull();
      saved = { ...saved, channels: saved.channels.filter((c) => c.id !== "c-eng") };
    });
  });

  it("isn't there when the host's Yoke doesn't share channels, and the thread is whole", () => {
    for (const none of [undefined, null]) {
      app.state.joined = [joined(none)];
      expect(panel.hasChannels("r")).toBe(false);
      expect(panel.channelTurns("r", turns)).toEqual(turns);
    }
    app.state.joined = [];
  });

  describe("as an Admin who has been let in", () => {
    const owner = (channels: unknown = shared) => ({ ...joined(channels), room: "o", access: "owner", admitted: true });
    const drawGuest = (id = "o") => document.body.replaceChildren(panel.channelsPanel({ id } as never, turns, new Set(), [{ name: "app", label: "App" }]));
    const plus = () => document.querySelector<HTMLButtonElement>(".channel-add");
    const people = () => [...document.querySelectorAll(".channel-people-choice .channel-person")];
    const kim = { id: "kim", name: "Kim", admitted: true };

    it("offers + to an Admin alone, and not for a project on the server", () => {
      for (const access of ["owner", "lead", "collaborator", "viewer"]) {
        app.state.joined = [{ ...owner(), access }];
        drawGuest();
        expect(!!plus(), access).toBe(access === "owner");
      }
      app.state.joined = [{ ...owner(), admitted: false }];
      drawGuest();
      expect(plus()).toBeNull();
      app.state.joined = [{ ...owner(), server: { people: [] } }];
      drawGuest();
      expect(plus()).toBeNull();
    });

    it("leaves adding a group to the host, with the groups shown", () => {
      app.state.joined = [owner()];
      drawGuest();
      expect(document.querySelector(".group-list")!.textContent).toContain("ours");
      expect(plus()).not.toBeNull();
      expect(document.querySelector(".group-add")).toBeNull();
    });

    it("adds a private channel through the host's app, opens it and can undo it", async () => {
      const was = app.call.getMockImplementation()!;
      const made = { id: "c-plans", name: "plans", at: 9, people: ["sam", "kim"] };
      // Another project they joined, where they go by another id.
      const other = { ...joined(shared), room: "r2", member: "kim" };
      let now: unknown = owner();
      app.call.mockImplementation(async (cmd: string, a?: Record<string, unknown>) => {
        if (cmd === "guest_members") return [{ id: "sam", name: "Sam", admitted: true }, kim, { id: "lee", name: "Lee", admitted: false }];
        if (cmd === "guest_channel_add") {
          now = owner({ ...shared, channels: [...shared.channels, made], names: { ...shared.names, kim: "Kim" } });
          return made;
        }
        if (cmd === "guest_channel_remove") now = owner();
        if (cmd === "guest_view") return a?.id === "o" ? now : null;
        return was(cmd, a);
      });
      try {
        app.state.joined = [other, now];
        drawGuest();
        app.call.mockClear();
        plus()!.click();
        drawGuest();
        expect(document.querySelector(".channel-form")!.textContent).toContain("Reading who is in this project");
        await flush();
        drawGuest();
        // The others let in: not Sam, who is always in it, nor someone still waiting.
        document.querySelector<HTMLInputElement>(".channel-everyone")!.click();
        drawGuest();
        expect(people().length).toBe(1);
        (people()[0] as HTMLInputElement).click();
        const input = document.querySelector<HTMLInputElement>(".channel-input")!;
        input.value = "plans";
        input.dispatchEvent(new Event("input"));
        document.querySelector("form.channel-form")!.dispatchEvent(new Event("submit", { cancelable: true }));
        await flush();
        expect(app.call).toHaveBeenCalledWith("guest_channel_add", { id: "o", name: "plans", people: ["kim"] });
        drawGuest();
        expect(panel.currentChannel("o")).toBe("c-plans");
        expect(document.querySelector('[data-channel="c-plans"] .channel-name')!.textContent).toBe("plans");
        document.querySelector<HTMLButtonElement>(".channel-undo")!.click();
        await flush();
        expect(app.call).toHaveBeenCalledWith("guest_channel_remove", { id: "o", channel: "c-plans" });
        drawGuest();
        expect(document.querySelector('[data-channel="c-plans"]')).toBeNull();
        expect(panel.currentChannel("o")).toBe("general");
        expect(app.state.joined).toEqual([other, now]);
      } finally {
        app.call.mockImplementation(was);
      }
    });

    it("shows Leave beside Undo on a public channel just added, and Undo goes once a message is in it", async () => {
      const was = app.call.getMockImplementation()!;
      const made = { id: "c-open", name: "open", at: 9, joined: ["sam"] };
      const now = (placed: Record<string, string>) => ({ ...owner({ ...shared, channels: [...shared.channels, made], placed: { ...shared.placed, ...placed } }), member: "sam" });
      app.call.mockImplementation(async (cmd: string) => (cmd === "guest_channel_add" ? made : cmd === "guest_members" ? [kim] : cmd === "guest_view" ? now({}) : null));
      const actions = () => [...document.querySelectorAll('li:has([data-channel="c-open"]) .channel-row-actions button')].map((b) => b.textContent);
      try {
        app.state.joined = [{ ...owner(), member: "sam" }];
        drawGuest();
        plus()!.click();
        await flush();
        drawGuest();
        const input = document.querySelector<HTMLInputElement>(".channel-input")!;
        input.value = "open";
        input.dispatchEvent(new Event("input"));
        document.querySelector("form.channel-form")!.dispatchEvent(new Event("submit", { cancelable: true }));
        await flush();
        drawGuest();
        expect(actions()).toEqual(["Undo", "Leave"]);
        expect(document.querySelector('li:has([data-channel="c-open"]) .channel-join')).toBeNull();
        app.state.joined = [now({ s9: "c-open" })];
        drawGuest();
        expect(actions()).toEqual(["Leave"]);
      } finally {
        app.call.mockImplementation(was);
      }
    });

    it("adds once however often Add is pressed, and leaves someone who went elsewhere where they are", async () => {
      const was = app.call.getMockImplementation()!;
      let answer: (c: unknown) => void = () => undefined;
      let refuse: (e: unknown) => void = () => undefined;
      app.call.mockImplementation(async (cmd: string) => {
        if (cmd === "guest_channel_add") return new Promise((yes, no) => { answer = yes; refuse = no; });
        if (cmd === "guest_members") return [kim];
        if (cmd === "guest_view") return app.state.joined[0];
        return null;
      });
      const open = async (name: string) => {
        plus()!.click();
        await flush();
        drawGuest();
        const input = document.querySelector<HTMLInputElement>(".channel-input")!;
        input.value = name;
        input.dispatchEvent(new Event("input"));
      };
      const submit = () => document.querySelector("form.channel-form")!.dispatchEvent(new Event("submit", { cancelable: true }));
      const asks = () => app.call.mock.calls.filter(([cmd]) => cmd === "guest_channel_add").length;
      try {
        const made = { id: "c-press", name: "press", at: 9 };
        app.state.joined = [owner({ ...shared, channels: [...shared.channels, made] })];
        drawGuest();
        app.call.mockClear();
        await open("press");
        submit();
        drawGuest();
        const add = document.querySelector<HTMLButtonElement>(".channel-form .btn.primary")!;
        expect([add.textContent, add.disabled]).toEqual(["Adding…", true]);
        submit();
        expect(asks()).toBe(1);
        // They go to another channel, close the form and start on another one before the answer.
        panel.choose("o", launch.id);
        drawGuest();
        plus()!.click();
        drawGuest();
        await open("next");
        answer(made);
        await flush();
        drawGuest();
        expect(panel.currentChannel("o")).toBe(launch.id);
        expect(document.querySelector<HTMLInputElement>(".channel-input")!.value).toBe("next");
        // A refusal of one whose form was closed is still said, under the list.
        submit();
        drawGuest();
        plus()!.click();
        refuse({ message: "No." });
        await flush();
        drawGuest();
        expect(document.querySelector(".channel-form")).toBeNull();
        expect(document.querySelector(".channel-error")!.textContent).toBe("No.");
      } finally {
        app.call.mockImplementation(was);
      }
    });

    it("takes one channel back once, and keeps the Undo of another added meanwhile", async () => {
      const was = app.call.getMockImplementation()!;
      let removed: () => void = () => undefined;
      const [first, second] = [{ id: "c-first", name: "first", at: 9 }, { id: "c-second", name: "second", at: 10 }];
      const made = [first, second];
      let there: unknown[] = [];
      app.call.mockImplementation(async (cmd: string) => {
        if (cmd === "guest_channel_add") {
          const c = made.shift()!;
          there = [...there, c];
          return c;
        }
        if (cmd === "guest_channel_remove") return new Promise<void>((done) => { removed = () => { there = there.filter((c) => c !== first); done(); }; });
        if (cmd === "guest_members") return [kim];
        if (cmd === "guest_view") return owner({ ...shared, channels: [...shared.channels, ...there] });
        return null;
      });
      const add = async (name: string) => {
        plus()!.click();
        await flush();
        drawGuest();
        const input = document.querySelector<HTMLInputElement>(".channel-input")!;
        input.value = name;
        input.dispatchEvent(new Event("input"));
        document.querySelector("form.channel-form")!.dispatchEvent(new Event("submit", { cancelable: true }));
        await flush();
        drawGuest();
      };
      const undo = () => document.querySelector<HTMLButtonElement>(".channel-undo")!;
      try {
        app.state.joined = [owner()];
        drawGuest();
        await add("first");
        app.call.mockClear();
        const pressed = undo();
        pressed.click();
        pressed.click();
        drawGuest();
        expect([undo().textContent, undo().disabled]).toEqual(["Removing…", true]);
        expect(app.call.mock.calls.filter(([cmd]) => cmd === "guest_channel_remove").length).toBe(1);
        await add("second");
        removed();
        await flush();
        drawGuest();
        expect(document.querySelector('[data-channel="c-first"]')).toBeNull();
        expect(panel.currentChannel("o")).toBe("c-second");
        expect(undo().textContent).toBe("Undo");
      } finally {
        app.call.mockImplementation(was);
      }
    });

    it("takes someone who left off the form when the host's app refuses them", async () => {
      const was = app.call.getMockImplementation()!;
      let members: unknown[] | null = [kim, { id: "lee", name: "Lee", admitted: true }];
      app.call.mockImplementation(async (cmd: string) => {
        if (cmd === "guest_members") {
          if (!members) throw { message: "no answer" };
          return members;
        }
        if (cmd === "guest_channel_add") throw { message: "Someone chosen isn't in this project any more. Choose the people again." };
        return null;
      });
      try {
        app.state.joined = [owner()];
        drawGuest();
        plus()!.click();
        await flush();
        drawGuest();
        document.querySelector<HTMLInputElement>(".channel-everyone")!.click();
        drawGuest();
        for (const box of people()) (box as HTMLInputElement).click();
        const input = document.querySelector<HTMLInputElement>(".channel-input")!;
        input.value = "plans";
        input.dispatchEvent(new Event("input"));
        // The list can't be read again: the choice stays as it is, never everyone.
        const { length } = people();
        members = null;
        document.querySelector("form.channel-form")!.dispatchEvent(new Event("submit", { cancelable: true }));
        await flush();
        drawGuest();
        expect(people().map((b) => (b as HTMLInputElement).checked)).toEqual(Array(length).fill(true));
        members = [kim];
        const submit = () => document.querySelector("form.channel-form")!.dispatchEvent(new Event("submit", { cancelable: true }));
        submit();
        await flush();
        drawGuest();
        expect(document.querySelector(".channel-error")!.textContent).toContain("Choose the people again");
        expect(people().length).toBe(1);
        submit();
        await flush();
        expect(app.call).toHaveBeenLastCalledWith("guest_members", expect.anything());
        expect(app.call.mock.calls.filter(([cmd]) => cmd === "guest_channel_add").at(-1)![1]).toEqual({ id: "o", name: "plans", people: ["kim"] });
        // Everyone they could choose has left: the form still says it is for them and the host alone.
        members = [];
        submit();
        await flush();
        drawGuest();
        expect(document.querySelector<HTMLInputElement>(".channel-everyone")!.checked).toBe(false);
        expect(document.querySelector(".channel-form")!.textContent).toContain("Only you, the owner and the people chosen");
        plus()!.click();
      } finally {
        app.call.mockImplementation(was);
      }
    });

    it("keeps the form and says why when the host's app refuses", async () => {
      const was = app.call.getMockImplementation()!;
      app.call.mockImplementation(async (cmd: string) => {
        if (cmd === "guest_channel_add") throw { message: "There's already a channel named launch." };
        if (cmd === "guest_members") throw { message: "no answer" };
        return null;
      });
      try {
        app.state.joined = [{ ...owner(), room: "n" }];
        drawGuest("n");
        plus()!.click();
        await flush();
        drawGuest("n");
        expect(people()).toEqual([]);
        expect(document.querySelector(".channel-form")!.textContent).toContain("can only be for everyone right now");
        const input = document.querySelector<HTMLInputElement>(".channel-input")!;
        input.value = "launch";
        input.dispatchEvent(new Event("input"));
        document.querySelector("form.channel-form")!.dispatchEvent(new Event("submit", { cancelable: true }));
        await flush();
        drawGuest("n");
        expect(document.querySelector(".channel-error")!.textContent).toBe("There's already a channel named launch.");
        expect(document.querySelector<HTMLInputElement>(".channel-input")!.value).toBe("launch");
        plus()!.click();
      } finally {
        app.call.mockImplementation(was);
      }
    });
  });

  it("reads the host's channels again when the room changes, as an invited Admin may have added one", async () => {
    panel.watchChannels();
    draw();
    await flush();
    app.call.mockClear();
    told({ payload: "p" });
    await flush();
    expect(app.call).toHaveBeenCalledWith("channels_list", { id: "p" });
  });

  it("says so while the channels haven't come, and only to someone let in who still can get them", () => {
    const note = () => panel.missingChannels("r")?.textContent;
    const waiting = { ...joined(null), admitted: true };
    app.state.joined = [waiting];
    expect(note()).toBe("ChannelsThe channel list hasn't arrived yet, so messages here aren't sorted by channel. If it doesn't come, the Mac that runs this project may need the newest Yoke.");
    for (const other of [
      { ...waiting, channels: shared },
      { ...waiting, admitted: false },
      { ...waiting, removed: true },
      { ...waiting, deleted: true },
      { ...waiting, left_org: true },
      { ...waiting, not_let_in: true },
      { ...waiting, other_account: true },
      { ...waiting, server: { requests: {}, mine: false, people: [] } },
      { ...waiting, room: "another" },
      null,
    ]) {
      app.state.joined = other ? [other] : [];
      expect(note(), JSON.stringify(other)).toBeUndefined();
    }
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

describe("a channel's settings panel", () => {
  const people = [{ id: "m1", label: "Bo" }, { id: "m2", label: "Cy" }];
  const cooks = [{ name: "ana", label: "Ana" }, { name: "eng1", label: "eng1" }];
  // As the window draws them: the chat (and its channels) first, then the panel beside it.
  const drawBoth = (who = people) => {
    const list = panel.channelsPanel(p, turns, new Set(), cooks, who);
    const side = panel.channelSettingsPanel(p);
    document.body.replaceChildren(list, ...(side ? [side] : []));
  };
  const pressed = (kind: string) => document.querySelector(`.channel-access-${kind}`)?.getAttribute("aria-pressed");

  it("opens from the gear of the channel on screen, and makes it private for chosen people or public again", async () => {
    saved = { channels: [general, launch], placed: {} };
    panel.choose("p", "general");
    drawBoth();
    // General is everyone's: no gear there.
    expect(document.querySelector(".channel-settings")).toBeNull();
    panel.choose("p", launch.id);
    drawBoth();
    expect(document.querySelectorAll(".channel-settings").length).toBe(1);
    expect(document.querySelector(".channel-settings-panel")).toBeNull();
    document.querySelector<HTMLButtonElement>(".channel-settings")!.click();
    drawBoth();
    const side = document.querySelector(".channel-settings-panel")!;
    expect(side.querySelector(".side-panel-head h3")?.textContent).toBe("launch");
    // The switch comes first, and a public channel shows no list of people.
    expect(side.querySelector(".channel-settings-form")!.firstElementChild?.classList.contains("channel-access")).toBe(true);
    expect([pressed("public"), pressed("private")]).toEqual(["true", "false"]);
    expect(side.querySelector(".channel-people-choice")).toBeNull();
    expect(side.querySelector(".channel-note")?.textContent).toBe(panel.PUBLIC_NOTE);

    // Private: choose Bo, Save.
    document.querySelector<HTMLButtonElement>(".channel-access-private")!.click();
    drawBoth();
    expect([pressed("public"), pressed("private")]).toEqual(["false", "true"]);
    expect(document.querySelector(".channel-settings-panel .channel-everyone")).toBeNull();
    const bo = document.querySelector<HTMLInputElement>('.channel-settings-panel .channel-person[value="m1"]')!;
    bo.checked = true;
    bo.dispatchEvent(new Event("change"));
    document.querySelector<HTMLButtonElement>(".channel-settings-save")!.click();
    await flush();
    expect(app.call).toHaveBeenCalledWith("channel_people", { id: "p", channel: launch.id, people: ["m1"] });
    // The agents weren't changed, so nothing was asked of them.
    expect(app.call.mock.calls.filter(([cmd]) => cmd === "channel_agents")).toEqual([]);
    drawBoth();
    expect(document.querySelector(".channel-settings-panel")).toBeNull();
    expect(document.querySelector('.channel-row[data-channel="c-launch"] .channel-people')?.textContent).toBe("+1");

    // Opened again it shows Private, with Bo ticked; Public and Save makes it everyone's again.
    document.querySelector<HTMLButtonElement>(".channel-settings")!.click();
    drawBoth();
    expect(pressed("private")).toBe("true");
    expect(document.querySelector<HTMLInputElement>('.channel-settings-panel .channel-person[value="m1"]')!.checked).toBe(true);
    document.querySelector<HTMLButtonElement>(".channel-access-public")!.click();
    drawBoth();
    document.querySelector<HTMLButtonElement>(".channel-settings-save")!.click();
    await flush();
    expect(app.call).toHaveBeenLastCalledWith("channel_people", { id: "p", channel: launch.id });
    drawBoth();
    expect(document.querySelector('.channel-row[data-channel="c-launch"] .channel-people')).toBeNull();
  });

  it("changes which agents the channel holds, and Cancel changes nothing", async () => {
    saved = { channels: [general, launch], placed: {} };
    panel.choose("p", launch.id);
    drawBoth();
    document.querySelector<HTMLButtonElement>(".channel-settings")!.click();
    drawBoth();
    const every = document.querySelector<HTMLInputElement>(".channel-settings-panel .channel-every")!;
    every.checked = false;
    every.dispatchEvent(new Event("change"));
    drawBoth();
    const ana = document.querySelector<HTMLInputElement>('.channel-settings-panel .channel-agent[value="ana"]')!;
    ana.checked = true;
    ana.dispatchEvent(new Event("change"));
    document.querySelector<HTMLButtonElement>(".channel-settings-save")!.click();
    await flush();
    expect(app.call).toHaveBeenLastCalledWith("channel_agents", { id: "p", channel: launch.id, agents: ["ana"] });
    const calls = app.call.mock.calls.length;
    drawBoth();
    document.querySelector<HTMLButtonElement>(".channel-settings")!.click();
    drawBoth();
    document.querySelector<HTMLButtonElement>(".channel-access-private")!.click();
    drawBoth();
    document.querySelector<HTMLButtonElement>(".channel-settings-cancel")!.click();
    drawBoth();
    expect(document.querySelector(".channel-settings-panel")).toBeNull();
    expect(app.call.mock.calls.length).toBe(calls);
  });
  it("sets back both who can see it and its agents with one Undo after a save that changed both", async () => {
    saved = { channels: [general, launch], placed: {} };
    // What the panel last read too, not only what the next read will say.
    told({ payload: "p" });
    await flush();
    panel.choose("p", launch.id);
    drawBoth();
    document.querySelector<HTMLButtonElement>(".channel-settings")!.click();
    drawBoth();
    document.querySelector<HTMLButtonElement>(".channel-access-private")!.click();
    drawBoth();
    const bo = document.querySelector<HTMLInputElement>('.channel-settings-panel .channel-person[value="m1"]')!;
    bo.checked = true;
    bo.dispatchEvent(new Event("change"));
    const every = document.querySelector<HTMLInputElement>(".channel-settings-panel .channel-every")!;
    every.checked = false;
    every.dispatchEvent(new Event("change"));
    drawBoth();
    const ana = document.querySelector<HTMLInputElement>('.channel-settings-panel .channel-agent[value="ana"]')!;
    ana.checked = true;
    ana.dispatchEvent(new Event("change"));
    document.querySelector<HTMLButtonElement>(".channel-settings-save")!.click();
    await flush();
    const now = () => saved.channels.find((c) => c.id === launch.id) as { people?: string[]; agents?: string[] };
    expect([now().people, now().agents]).toEqual([["m1"], ["ana"]]);
    panel.openChannelSettings("p", launch.id);
    drawBoth();
    const undo = [...document.querySelectorAll<HTMLButtonElement>(".channel-settings-panel button")].find((b) => b.textContent === "Undo change")!;
    expect(undo.classList.contains("channel-people-undo") && undo.classList.contains("channel-agents-undo")).toBe(true);
    undo.click();
    await flush();
    expect([now().people, now().agents]).toEqual([undefined, undefined]);
    drawBoth();
    expect(document.querySelector('.channel-row[data-channel="c-launch"] .channel-people')).toBeNull();
    expect(document.querySelector(".channel-settings-panel")).not.toBeNull();
    expect([...document.querySelectorAll("button")].some((b) => b.textContent === "Undo change")).toBe(false);
    panel.dropChannelSettings();
  });
  it("keeps Undo of who can see it when setting that back is refused after the agents were", async () => {
    saved = { channels: [general, launch], placed: {} };
    // What the panel last read too, not only what the next read will say.
    told({ payload: "p" });
    await flush();
    panel.choose("p", launch.id);
    drawBoth();
    document.querySelector<HTMLButtonElement>(".channel-settings")!.click();
    drawBoth();
    document.querySelector<HTMLButtonElement>(".channel-access-private")!.click();
    drawBoth();
    const bo = document.querySelector<HTMLInputElement>('.channel-settings-panel .channel-person[value="m1"]')!;
    bo.checked = true;
    bo.dispatchEvent(new Event("change"));
    const every = document.querySelector<HTMLInputElement>(".channel-settings-panel .channel-every")!;
    every.checked = false;
    every.dispatchEvent(new Event("change"));
    drawBoth();
    const ana = document.querySelector<HTMLInputElement>('.channel-settings-panel .channel-agent[value="ana"]')!;
    ana.checked = true;
    ana.dispatchEvent(new Event("change"));
    document.querySelector<HTMLButtonElement>(".channel-settings-save")!.click();
    await flush();
    panel.openChannelSettings("p", launch.id);
    drawBoth();
    const now = () => saved.channels.find((c) => c.id === launch.id) as { people?: string[]; agents?: string[] };
    const undo = () => [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Undo change");
    const real = app.call.getMockImplementation()!;
    app.call.mockImplementationOnce(real).mockImplementationOnce(async () => {
      throw { message: "The project's Mac didn't answer." };
    });
    undo()!.click();
    await flush();
    expect([now().people, now().agents]).toEqual([["m1"], undefined]);
    drawBoth();
    // Said once, where Undo was pressed.
    expect([".channels", ".channel-settings-panel"].map((at) => document.querySelector(at)!.textContent!.includes("The project's Mac didn't answer."))).toEqual([false, true]);
    expect([undo()?.classList.contains("channel-people-undo"), undo()?.classList.contains("channel-agents-undo")]).toEqual([true, false]);
    undo()!.click();
    await flush();
    expect([now().people, now().agents]).toEqual([undefined, undefined]);
    drawBoth();
    expect(undo()).toBeUndefined();
    panel.dropChannelSettings();
  });
  it.each([["in the settings while they're open", false], ["under the list once they've closed", true]] as const)("says why Undo of adding a channel was refused %s", async (_, close) => {
    saved = { channels: [general], placed: {} };
    told({ payload: "p" });
    await flush();
    drawBoth();
    document.querySelector<HTMLButtonElement>(".channel-add")!.click();
    drawBoth();
    const input = document.querySelector<HTMLInputElement>(".channel-input")!;
    input.value = "plans";
    input.dispatchEvent(new Event("input"));
    input.form!.requestSubmit();
    await flush();
    panel.openChannelSettings("p", panel.currentChannel("p"));
    drawBoth();
    let refuse: () => void = () => undefined;
    app.call.mockImplementationOnce(() => new Promise((_yes, no) => { refuse = () => no({ message: "The project's Mac didn't answer." }); }));
    document.querySelector<HTMLButtonElement>(".channel-settings-panel .channel-undo")!.click();
    if (close) panel.closeChannelSettings();
    refuse();
    await flush();
    drawBoth();
    const says = (at: string) => !!document.querySelector(at)?.textContent!.includes("The project's Mac didn't answer.");
    expect([says(".channels"), says(".channel-settings-panel")]).toEqual([close, !close]);
    panel.dropChannelSettings();
  });
  it("sends only what was changed in it, and follows someone else's change to the rest", async () => {
    const plans = { id: "c-plans", name: "plans", at: 4, people: ["m1", "m2"] };
    saved = { channels: [general, plans], placed: {}, moved: true } as typeof saved;
    told({ payload: "p" });
    await flush();
    panel.choose("p", plans.id);
    panel.openChannelSettings("p", plans.id);
    drawBoth();
    // On the project's server, another Owner takes Cy out of it while the panel is open.
    saved = { ...saved, channels: [general, { ...plans, people: ["m1"] }] } as typeof saved;
    told({ payload: "p" });
    await flush();
    drawBoth();
    expect(document.querySelector<HTMLInputElement>('.channel-settings-panel .channel-person[value="m2"]')!.checked).toBe(false);
    // Only the agents change here.
    const every = document.querySelector<HTMLInputElement>(".channel-settings-panel .channel-every")!;
    every.checked = false;
    every.dispatchEvent(new Event("change"));
    drawBoth();
    const ana = document.querySelector<HTMLInputElement>('.channel-settings-panel .channel-agent[value="ana"]')!;
    ana.checked = true;
    ana.dispatchEvent(new Event("change"));
    app.call.mockClear();
    document.querySelector<HTMLButtonElement>(".channel-settings-save")!.click();
    await flush();
    expect(app.call).toHaveBeenCalledWith("channel_agents", { id: "p", channel: plans.id, agents: ["ana"] });
    expect(app.call.mock.calls.filter(([cmd]) => cmd === "channel_people")).toEqual([]);
    panel.closeChannelSettings();
    saved = { channels: [general, launch], placed: {} };
    told({ payload: "p" });
    await flush();
  });

  it("shows a channel someone else made private as private while its settings are open", async () => {
    const notes: { id: string; name: string; at: number; people?: string[] } = { id: "c-notes", name: "notes", at: 5 };
    saved = { channels: [general, notes], placed: {}, moved: true } as typeof saved;
    told({ payload: "p" });
    await flush();
    panel.choose("p", notes.id);
    panel.openChannelSettings("p", notes.id);
    drawBoth();
    expect(pressed("public")).toBe("true");
    saved = { ...saved, channels: [general, { ...notes, people: ["m1"] }] } as typeof saved;
    told({ payload: "p" });
    await flush();
    drawBoth();
    expect([pressed("public"), pressed("private")]).toEqual(["false", "true"]);
    expect(document.querySelector<HTMLInputElement>('.channel-settings-panel .channel-person[value="m1"]')!.checked).toBe(true);
    panel.closeChannelSettings();
    saved = { channels: [general, launch], placed: {} };
    told({ payload: "p" });
    await flush();
  });
  it("closes when the list of threads takes the channel's place, and stays closed after it", async () => {
    panel.choose("p", launch.id);
    panel.openChannelSettings("p", launch.id);
    drawBoth();
    expect(document.querySelector(".channel-settings-panel")).not.toBeNull();
    document.querySelector<HTMLButtonElement>(".threads-row")!.click();
    drawBoth();
    expect(document.querySelector(".threads-row")!.getAttribute("aria-current")).toBe("true");
    expect(document.querySelector(".channel-settings-panel")).toBeNull();
    panel.choose("p", launch.id);
    drawBoth();
    expect(document.querySelector(".channel-settings-panel")).toBeNull();
  });
  it("keeps another project's settings, and what was chosen in them, when Threads is pressed in this one", async () => {
    panel.choose("p", launch.id);
    panel.openChannelSettings("p", launch.id);
    drawBoth();
    const every = document.querySelector<HTMLInputElement>(".channel-settings-panel .channel-every")!;
    every.checked = false;
    every.dispatchEvent(new Event("change"));
    // In the other project a conversation has the column, so its settings panel isn't drawn.
    const q = { id: "q" } as never;
    const drawOther = () => document.body.replaceChildren(panel.channelsPanel(q, turns, new Set()));
    drawOther();
    await flush();
    drawOther();
    document.querySelector<HTMLButtonElement>(".threads-row")!.click();
    drawOther();
    expect(document.querySelector(".threads-row")!.getAttribute("aria-current")).toBe("true");
    drawBoth();
    expect(document.querySelector<HTMLInputElement>(".channel-settings-panel .channel-every")?.checked).toBe(false);
    panel.closeChannelSettings();
    panel.choose("q", "general");
  });
  /** A private channel for Bo and Cy on the project's server, its settings open. */
  const openPlans = async () => {
    saved = { channels: [general, { id: "c-plans", name: "plans", at: 4, people: ["m1", "m2"] }], placed: {}, moved: true } as typeof saved;
    told({ payload: "p" });
    await flush();
    panel.choose("p", "c-plans");
    panel.openChannelSettings("p", "c-plans");
  };
  /** Someone else changes the channel on the project's server. */
  const elsewhere = async (change: Record<string, unknown>) => {
    saved = { ...saved, channels: saved.channels.map((c) => (c.id === "c-plans" ? { ...c, ...change } : c)) } as typeof saved;
    told({ payload: "p" });
    await flush();
  };
  const tick = (selector: string, on: boolean) => {
    const box = document.querySelector<HTMLInputElement>(selector)!;
    box.checked = on;
    box.dispatchEvent(new Event("change"));
    drawBoth(trio);
  };
  const trio = [...people, { id: "m3", label: "Di" }];
  const settle = async () => {
    panel.closeChannelSettings();
    saved = { channels: [general, launch], placed: {} };
    told({ payload: "p" });
    await flush();
  };

  it("sends back nothing someone else changed while a refused save waited, when it is pressed again", async () => {
    await openPlans();
    drawBoth(trio);
    tick(".channel-settings-panel .channel-every", false);
    tick('.channel-settings-panel .channel-agent[value="ana"]', true);
    let refuse: (e: unknown) => void = () => undefined;
    app.call.mockImplementationOnce((cmd: string) => (cmd === "channel_agents" ? new Promise((_, no) => { refuse = no; }) : Promise.resolve(null)));
    app.call.mockClear();
    document.querySelector<HTMLButtonElement>(".channel-settings-save")!.click();
    await flush();
    await elsewhere({ people: ["m1"] });
    refuse({ kind: "failed", message: "The project's server didn't answer." });
    await flush();
    drawBoth(trio);
    expect(document.querySelector<HTMLInputElement>('.channel-settings-panel .channel-person[value="m2"]')!.checked).toBe(false);
    document.querySelector<HTMLButtonElement>(".channel-settings-save")!.click();
    await flush();
    expect(app.call).toHaveBeenLastCalledWith("channel_agents", { id: "p", channel: "c-plans", agents: ["ana"] });
    expect(app.call.mock.calls.filter(([cmd]) => cmd === "channel_people")).toEqual([]);
    await settle();
  });

  it("keeps who was added here and who was taken out elsewhere, when both change the people", async () => {
    await openPlans();
    drawBoth(trio);
    tick('.channel-settings-panel .channel-person[value="m3"]', true);
    await elsewhere({ people: ["m1"] });
    drawBoth(trio);
    expect(["m1", "m2", "m3"].map((m) => document.querySelector<HTMLInputElement>(`.channel-settings-panel .channel-person[value="${m}"]`)!.checked)).toEqual([true, false, true]);
    app.call.mockClear();
    document.querySelector<HTMLButtonElement>(".channel-settings-save")!.click();
    await flush();
    expect(app.call).toHaveBeenCalledWith("channel_people", { id: "p", channel: "c-plans", people: ["m1", "m3"] });
    await settle();
  });

  it("doesn't send back agents someone else changed while who can see it was being saved", async () => {
    await openPlans();
    drawBoth(trio);
    tick('.channel-settings-panel .channel-person[value="m3"]', true);
    let answer: (v: unknown) => void = () => undefined;
    const real = app.call.getMockImplementation()!;
    app.call.mockImplementationOnce((cmd: string, a?: Record<string, unknown>) => (cmd === "channel_people" ? new Promise((yes) => { answer = () => yes(real(cmd, a)); }) : real(cmd, a)));
    app.call.mockClear();
    document.querySelector<HTMLButtonElement>(".channel-settings-save")!.click();
    await flush();
    await elsewhere({ agents: ["eng1"] });
    answer(null);
    await flush();
    expect(app.call).toHaveBeenCalledWith("channel_people", { id: "p", channel: "c-plans", people: ["m1", "m2", "m3"] });
    expect(app.call.mock.calls.filter(([cmd]) => cmd === "channel_agents")).toEqual([]);
    await settle();
  });

  it("doesn't send back agents someone else changed while a save goes on after its panel closed", async () => {
    await openPlans();
    drawBoth(trio);
    tick('.channel-settings-panel .channel-person[value="m3"]', true);
    let answer: (v: unknown) => void = () => undefined;
    const real = app.call.getMockImplementation()!;
    app.call.mockImplementationOnce((cmd: string, a?: Record<string, unknown>) => (cmd === "channel_people" ? new Promise((yes) => { answer = () => yes(real(cmd, a)); }) : real(cmd, a)));
    app.call.mockClear();
    document.querySelector<HTMLButtonElement>(".channel-settings-save")!.click();
    await flush();
    panel.closeChannelSettings();
    await elsewhere({ agents: ["eng1"] });
    answer(null);
    await flush();
    expect(app.call).toHaveBeenCalledWith("channel_people", { id: "p", channel: "c-plans", people: ["m1", "m2", "m3"] });
    expect(app.call.mock.calls.filter(([cmd]) => cmd === "channel_agents")).toEqual([]);
    await settle();
  });

  it("offers no Undo change while a settings save goes on, even with its panel closed and opened again, and the save's own after", async () => {
    await openPlans();
    drawBoth(trio);
    tick('.channel-settings-panel .channel-person[value="m3"]', true);
    document.querySelector<HTMLButtonElement>(".channel-settings-save")!.click();
    await flush();
    drawBoth(trio);
    const undo = () => [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Undo change");
    expect(undo(), "nothing under the list once the panel has closed").toBeUndefined();
    panel.openChannelSettings("p", "c-plans");
    drawBoth(trio);
    expect(undo()).toBeDefined();
    tick('.channel-settings-panel .channel-person[value="m1"]', false);
    let answer: () => void = () => undefined;
    const real = app.call.getMockImplementation()!;
    app.call.mockImplementationOnce((cmd: string, a?: Record<string, unknown>) => new Promise((yes) => { answer = () => yes(real(cmd, a)); }));
    document.querySelector<HTMLButtonElement>(".channel-settings-save")!.click();
    drawBoth(trio);
    expect(undo()).toBeUndefined();
    panel.closeChannelSettings();
    panel.openChannelSettings("p", "c-plans");
    drawBoth(trio);
    expect(undo()).toBeUndefined();
    answer();
    await flush();
    drawBoth(trio);
    // Undo sets back the second save, not the first.
    undo()!.click();
    await flush();
    expect(app.call).toHaveBeenLastCalledWith("channel_people", { id: "p", channel: "c-plans", people: ["m1", "m2", "m3"] });
    await settle();
  });

  it("keeps a tick made before the next redraw when the channels are read again meanwhile", async () => {
    await openPlans();
    drawBoth(trio);
    // A message placed in a channel on the server reads the channels again; nothing redraws yet.
    told({ payload: "p" });
    await flush();
    const di = document.querySelector<HTMLInputElement>('.channel-settings-panel .channel-person[value="m3"]')!;
    di.checked = true;
    di.dispatchEvent(new Event("change"));
    app.call.mockClear();
    document.querySelector<HTMLButtonElement>(".channel-settings-save")!.click();
    await flush();
    expect(app.call).toHaveBeenCalledWith("channel_people", { id: "p", channel: "c-plans", people: ["m1", "m2", "m3"] });
    await settle();
  });

  it("doesn't bring back an agent someone else took out while Every agent was ticked here", async () => {
    await openPlans();
    await elsewhere({ agents: ["ana", "eng1"] });
    drawBoth(trio);
    tick(".channel-settings-panel .channel-every", true);
    await elsewhere({ agents: ["ana"] });
    drawBoth(trio);
    tick(".channel-settings-panel .channel-every", false);
    expect(document.querySelector<HTMLInputElement>('.channel-settings-panel .channel-agent[value="eng1"]')!.checked).toBe(false);
    app.call.mockClear();
    document.querySelector<HTMLButtonElement>(".channel-settings-save")!.click();
    await flush();
    expect(app.call.mock.calls.filter(([cmd]) => cmd === "channel_agents")).toEqual([]);
    await settle();
  });

  it("lists the people of a channel someone else made private in the settings opened before", async () => {
    saved = { channels: [general, { id: "c-plans", name: "plans", at: 4 }], placed: {}, moved: true } as typeof saved;
    told({ payload: "p" });
    await flush();
    panel.choose("p", "c-plans");
    drawBoth(trio);
    document.querySelector<HTMLButtonElement>(".channel-settings")!.click();
    drawBoth(trio);
    await elsewhere({ people: ["m1"] });
    drawBoth(trio);
    expect(document.querySelector(".channel-access-private")!.getAttribute("aria-pressed")).toBe("true");
    expect(document.querySelector<HTMLInputElement>('.channel-settings-panel .channel-person[value="m1"]')!.checked).toBe(true);
    await settle();
  });
});

describe("a channel's settings panel, when things go wrong", () => {
  const people = [{ id: "m1", label: "Bo" }];
  const drawBoth = (who: typeof people = people) => {
    const list = panel.channelsPanel(p, turns, new Set(), [], who);
    const side = panel.channelSettingsPanel(p);
    document.body.replaceChildren(list, ...(side ? [side] : []));
  };

  it("closes when another channel is chosen or the chat leaves the screen", () => {
    saved = { channels: [general, launch], placed: {} };
    panel.choose("p", launch.id);
    drawBoth();
    document.querySelector<HTMLButtonElement>(".channel-settings")!.click();
    drawBoth();
    expect(document.querySelector(".channel-settings-panel")).not.toBeNull();
    panel.choose("p", "general");
    drawBoth();
    expect(document.querySelector(".channel-settings-panel")).toBeNull();
    panel.choose("p", launch.id);
    drawBoth();
    document.querySelector<HTMLButtonElement>(".channel-settings")!.click();
    panel.dropChannelSettings();
    drawBoth();
    expect(document.querySelector(".channel-settings-panel")).toBeNull();
  });

  it("closes when a jump or a new channel brings another channel on screen", async () => {
    saved = { channels: [general, launch], placed: { m2: launch.id } };
    panel.choose("p", launch.id);
    drawBoth();
    document.querySelector<HTMLButtonElement>(".channel-settings")!.click();
    drawBoth();
    expect(document.querySelector(".channel-settings-panel")).not.toBeNull();
    // A jump from the Inbox to a message in General.
    panel.revealChannel("p", "m1", {});
    drawBoth();
    expect(document.querySelector(".channel-settings-panel")).toBeNull();
  });

  it("shows a refused save's reason under the list when its panel was closed meanwhile", async () => {
    saved = { channels: [general, launch], placed: {} };
    panel.choose("p", launch.id);
    drawBoth();
    document.querySelector<HTMLButtonElement>(".channel-settings")!.click();
    drawBoth();
    document.querySelector<HTMLButtonElement>(".channel-access-private")!.click();
    drawBoth();
    const bo = document.querySelector<HTMLInputElement>('.channel-settings-panel .channel-person[value="m1"]')!;
    bo.checked = !bo.checked;
    bo.dispatchEvent(new Event("change"));
    let refuse: (e: unknown) => void = () => {};
    app.call.mockImplementationOnce((cmd: string) => (cmd === "channel_people" ? new Promise((_, no) => { refuse = no; }) : Promise.resolve(null)));
    document.querySelector<HTMLButtonElement>(".channel-settings-save")!.click();
    // A jump to General while the save is under way.
    panel.revealChannel("p", "m1", {});
    drawBoth();
    expect(document.querySelector(".channel-settings-panel")).toBeNull();
    refuse({ kind: "invalid", message: "That channel is gone." });
    await flush();
    drawBoth();
    expect(document.querySelector(".channel-settings-panel")).toBeNull();
    expect(document.querySelector(".channels .channel-error")?.textContent).toBe("launch: That channel is gone.");
  });

  it("can't make a channel private before anyone is invited", () => {
    saved = { channels: [general, launch], placed: {} };
    panel.choose("p", launch.id);
    drawBoth([]);
    document.querySelector<HTMLButtonElement>(".channel-settings")!.click();
    drawBoth([]);
    expect(document.querySelector<HTMLButtonElement>(".channel-access-private")!.disabled).toBe(true);
  });

  it("keeps the panel open with the reason when a save is refused, shown once, and saves once however often pressed", async () => {
    saved = { channels: [general, launch], placed: {} };
    panel.choose("p", launch.id);
    drawBoth();
    document.querySelector<HTMLButtonElement>(".channel-settings")!.click();
    drawBoth();
    document.querySelector<HTMLButtonElement>(".channel-access-private")!.click();
    drawBoth();
    const bo = document.querySelector<HTMLInputElement>('.channel-settings-panel .channel-person[value="m1"]')!;
    bo.checked = true;
    bo.dispatchEvent(new Event("change"));
    let refuse: (e: unknown) => void = () => {};
    app.call.mockImplementationOnce(() => new Promise((_, no) => { refuse = no; }));
    const before = app.call.mock.calls.length;
    document.querySelector<HTMLButtonElement>(".channel-settings-save")!.click();
    drawBoth();
    expect(document.querySelector<HTMLButtonElement>(".channel-settings-save")!.disabled).toBe(true);
    document.querySelector<HTMLButtonElement>(".channel-settings-save")!.click();
    expect(app.call.mock.calls.length).toBe(before + 1);
    refuse({ kind: "invalid", message: "That channel is gone." });
    await flush();
    drawBoth();
    expect(document.querySelector(".channel-settings-panel .channel-error")?.textContent).toBe("That channel is gone.");
    expect(document.querySelectorAll(".channel-error").length).toBe(1);
    expect(document.querySelector<HTMLButtonElement>(".channel-settings-save")!.disabled).toBe(false);
  });

  it("says who can see it was saved only when it changed and the agents were then refused", async () => {
    const cooks = [{ name: "ana", label: "Ana" }, { name: "eng1", label: "eng1" }];
    const drawCooks = () => {
      const list = panel.channelsPanel(p, turns, new Set(), cooks, people);
      const side = panel.channelSettingsPanel(p);
      document.body.replaceChildren(list, ...(side ? [side] : []));
    };
    const refuseAgents = () => app.call.mockImplementationOnce(async (cmd: string) => {
      if (cmd === "channel_agents") throw { kind: "invalid", message: "Choose at least one agent." };
      return null;
    });
    const pickAna = () => {
      const every = document.querySelector<HTMLInputElement>(".channel-settings-panel .channel-every")!;
      every.checked = false;
      every.dispatchEvent(new Event("change"));
      drawCooks();
      // eng1 is in no channel yet, so this is a change whatever an earlier test left.
      const eng = document.querySelector<HTMLInputElement>('.channel-settings-panel .channel-agent[value="eng1"]')!;
      eng.checked = true;
      eng.dispatchEvent(new Event("change"));
    };
    saved = { channels: [general, launch], placed: {} };
    panel.choose("p", launch.id);
    drawCooks();
    // Only the agents change, and they're refused: nothing else is claimed.
    document.querySelector<HTMLButtonElement>(".channel-settings")!.click();
    drawCooks();
    pickAna();
    refuseAgents();
    document.querySelector<HTMLButtonElement>(".channel-settings-save")!.click();
    await flush();
    drawCooks();
    expect(document.querySelector(".channel-settings-panel .channel-error")?.textContent).toBe("Choose at least one agent.");
    // Private for Bo goes through, then the agents are refused: the panel says so.
    document.querySelector<HTMLButtonElement>(".channel-access-private")!.click();
    drawCooks();
    const bo = document.querySelector<HTMLInputElement>('.channel-settings-panel .channel-person[value="m1"]')!;
    bo.checked = true;
    bo.dispatchEvent(new Event("change"));
    app.call.mockImplementationOnce(async (_cmd: string, a?: Record<string, unknown>) => {
      saved = { ...saved, channels: saved.channels.map((c) => (c.id === a!.channel ? { ...c, people: a!.people as string[] } : c)) };
      return { view: saved, before: null };
    });
    refuseAgents();
    document.querySelector<HTMLButtonElement>(".channel-settings-save")!.click();
    drawCooks();
    expect(document.querySelector<HTMLButtonElement>(".channel-settings-cancel")!.disabled).toBe(true);
    await flush();
    drawCooks();
    expect(document.querySelector(".channel-settings-panel .channel-error")?.textContent).toBe("Saved who can see it, but not its agents: Choose at least one agent.");
    expect(document.querySelector<HTMLButtonElement>(".channel-settings-cancel")!.disabled).toBe(false);
  });
});

describe("removing a channel from its settings", () => {
  const ideas = { id: "c-ideas", name: "ideas", at: 4, agents: ["ana"], people: ["m1"] };
  const people = [{ id: "m1", label: "Bo" }];
  const drawBoth = () => {
    const list = panel.channelsPanel(p, turns, new Set(), [{ name: "ana", label: "Ana" }], people);
    const side = panel.channelSettingsPanel(p);
    document.body.replaceChildren(list, ...(side ? [side] : []));
  };
  const find = (sel: string) => document.querySelector<HTMLButtonElement>(sel);
  const remove = () => find(".channel-settings-panel .channel-remove");
  const undo = () => find(".channel-removed button");
  const shown = () => [...document.querySelectorAll(".channel-name")].map((n) => n.textContent);
  const ran = (cmd: string) => app.call.mock.calls.filter(([c]) => c === cmd).map(([, a]) => a);
  // Read from the backend, as after a reload: this window added none of them.
  const start = async (placed: Record<string, string> = {}) => {
    saved = { channels: [general, launch, ideas], placed };
    told({ payload: "p" });
    await flush();
    panel.choose("p", "general");
    panel.boxEmptied("p");
    panel.openChannelSettings("p", ideas.id);
    app.call.mockClear();
    drawBoth();
  };
  const press = async (b: HTMLButtonElement | null) => {
    b!.click();
    await flush();
    drawBoth();
  };

  it("removes one nothing was sent in, and Undo adds it back for the same agents and people", async () => {
    await start();
    // Its first Undo is long gone.
    expect(find(".channel-undo")).toBeNull();
    await press(remove());
    expect(ran("channel_remove")).toEqual([{ id: "p", channel: ideas.id }]);
    expect(shown()).toEqual(["General", "launch"]);
    expect(find(".channel-settings-panel")).toBeNull();
    expect(panel.currentChannel("p")).toBe("general");
    expect(document.querySelector(".channel-removed")?.textContent).toContain("Removed ideas");
    await press(undo());
    expect(ran("channel_add")).toEqual([{ id: "p", name: "ideas", agents: ["ana"], people: ["m1"], back: {} }]);
    expect(shown()).toEqual(["ideas", "General", "launch"]);
    expect(panel.currentChannel("p")).toBe("c-ideas");
    expect(document.querySelector(".channel-removed")).toBeNull();
  });

  it("says why one with messages stays, and offers no Remove", async () => {
    await start({ m1: ideas.id });
    expect(remove()).toBeNull();
    expect(document.querySelector(".channel-settings-panel .channel-stays")?.textContent).toBe("Messages were sent in ideas, so it stays.");
  });

  it("keeps the channel and says why when the backend refuses, and once in the panel", async () => {
    await start();
    // Someone sent in it since the channels were read.
    saved = { ...saved, placed: { m1: ideas.id } };
    await press(remove());
    expect(shown()).toContain("ideas");
    expect([...document.querySelectorAll(".channel-error")].map((e) => [e.textContent, !!e.closest(".channel-settings-panel")])).toEqual([["Messages were sent in it, so it stays.", true]]);
    expect(document.querySelector(".channel-removed")).toBeNull();
    expect(find(".channel-settings-save")!.disabled).toBe(false);
  });

  it("asks once however often it is pressed, and nothing else in the panel goes meanwhile", async () => {
    await start();
    let answer = () => {};
    const real = app.call.getMockImplementation()!;
    app.call.mockImplementation(async (cmd, a) => {
      if (cmd === "channel_remove") await new Promise<void>((go) => { answer = go; });
      return real(cmd, a);
    });
    try {
      // A change not saved yet, which submitting would send.
      find(".channel-access-public")!.click();
      drawBoth();
      const b = remove()!;
      b.click();
      b.click();
      drawBoth();
      expect(remove()!.disabled).toBe(true);
      expect(find(".channel-settings-save")!.disabled).toBe(true);
      find(".channel-settings-form")!.dispatchEvent(new Event("submit", { cancelable: true }));
      await flush();
      expect(ran("channel_people")).toEqual([]);
      // The person goes elsewhere meanwhile, and is left there.
      panel.choose("p", launch.id);
      answer();
      await flush();
      drawBoth();
      expect(ran("channel_remove")).toHaveLength(1);
      expect(panel.currentChannel("p")).toBe(launch.id);
      expect(shown()).toEqual(["General", "launch"]);
    } finally {
      app.call.mockImplementation(real);
    }
  });

  it("can't be pressed while the settings are being saved", async () => {
    await start();
    let answer = () => {};
    const real = app.call.getMockImplementation()!;
    app.call.mockImplementation(async (cmd, a) => {
      if (cmd === "channel_people") await new Promise<void>((go) => { answer = go; });
      return real(cmd, a);
    });
    try {
      find(".channel-access-public")!.click();
      find(".channel-settings-save")!.click();
      drawBoth();
      expect(remove()!.disabled).toBe(true);
      answer();
      await flush();
    } finally {
      app.call.mockImplementation(real);
    }
  });

  it("keeps Undo, with the reason, when the channel can't be added back", async () => {
    await start();
    await press(remove());
    const real = app.call.getMockImplementation()!;
    app.call.mockImplementation(async (cmd, a) => {
      if (cmd === "channel_add") throw { kind: "invalid", message: "There's already a channel named ideas." };
      return real(cmd, a);
    });
    try {
      await press(undo());
    } finally {
      app.call.mockImplementation(real);
    }
    expect(document.querySelector(".channel-error")?.textContent).toBe("There's already a channel named ideas.");
    expect(undo()).not.toBeNull();
    await press(undo());
    expect(shown()).toContain("ideas");
    expect(document.querySelector(".channel-error")).toBeNull();
  });

  it("gives back to the channel the words written in it, once it is added again", async () => {
    await start();
    panel.wroteIn("p", ideas.id);
    await press(remove());
    expect(panel.waitingWords("p")).toEqual({ channel: ideas.id, gone: true });
    const real = app.call.getMockImplementation()!;
    app.call.mockImplementation(async (cmd, a) => {
      if (cmd !== "channel_add") return real(cmd, a);
      const channel = { ...ideas, id: "c-again" };
      saved = { ...saved, channels: [...saved.channels, channel] };
      return { channel, view: saved };
    });
    try {
      await press(undo());
    } finally {
      app.call.mockImplementation(real);
    }
    expect(panel.channelsWritten("p")).toEqual(["c-again"]);
    expect(panel.waitingWords("p")).toBeNull();
    panel.boxEmptied("p");
  });

  /** `cmd` waits until the returned function is called; `real` puts the backend back. */
  const hold = (cmd: string) => {
    const real = app.call.getMockImplementation()!;
    let answer = () => {};
    app.call.mockImplementation(async (c, a) => {
      if (c === cmd) await new Promise<void>((go) => { answer = go; });
      return real(c, a);
    });
    return { answer: () => answer(), real: () => void app.call.mockImplementation(real) };
  };

  /** Tick or untick a box of the settings panel. */
  const set = (box: string, on: boolean) => {
    const b = document.querySelector<HTMLInputElement>(`.channel-settings-panel ${box}`)!;
    b.checked = on;
    b.dispatchEvent(new Event("change"));
    drawBoth();
  };
  /** Save the settings, then open them again: a save that worked closes them. */
  const saveAndReopen = async () => {
    await press(find(".channel-settings-save"));
    panel.openChannelSettings("p", ideas.id);
    drawBoth();
  };

  it("waits for an Undo of a change to its people, so its own Undo never lets back in someone taken out", async () => {
    await start();
    saved = { ...saved, channels: saved.channels.map((c) => (c.id === ideas.id ? { ...ideas, people: ["m2"] } : c)) };
    told({ payload: "p" });
    await flush();
    drawBoth();
    set('.channel-person[value="m1"]', true);
    await saveAndReopen();
    expect(saved.channels.find((c) => c.id === ideas.id)).toMatchObject({ people: ["m2", "m1"] });
    const held = hold("channel_people");
    try {
      const before = remove()!;
      find(".channel-people-undo")!.click();
      drawBoth();
      expect(remove()!.disabled).toBe(true);
      // Pressed on a button drawn before the change began.
      before.click();
      await flush();
      expect(ran("channel_remove")).toEqual([]);
      held.answer();
      await flush();
    } finally {
      held.real();
    }
    drawBoth();
    await press(remove());
    await press(undo());
    expect(ran("channel_add")).toEqual([{ id: "p", name: "ideas", agents: ["ana"], people: ["m2"], back: {} }]);
  });

  it("waits for every change of it under way, not only the first answered", async () => {
    await start();
    set(".channel-every", true);
    await saveAndReopen();
    const agents = hold("channel_agents");
    try {
      // A save of its people is answered while the Undo of its agents' change still goes on.
      find(".channel-agents-undo")!.click();
      drawBoth();
      find(".channel-access-public")!.click();
      drawBoth();
      await saveAndReopen();
      expect([ran("channel_agents").length, ran("channel_people").length]).toEqual([2, 1]);
      expect(remove()!.disabled).toBe(true);
      agents.answer();
      await flush();
      drawBoth();
      expect(remove()!.disabled).toBe(false);
    } finally {
      agents.real();
    }
  });

  it("changes nothing in a channel while it is being removed", async () => {
    await start();
    // A change to undo, and another not saved yet.
    set(".channel-every", true);
    await saveAndReopen();
    find(".channel-access-public")!.click();
    drawBoth();
    const held = hold("channel_remove");
    try {
      const [save, back] = [find(".channel-settings-save")!, find(".channel-agents-undo")!];
      app.call.mockClear();
      remove()!.click();
      drawBoth();
      expect(find(".channel-settings-save")!.disabled).toBe(true);
      expect(find(".channel-agents-undo")).toBeNull();
      save.click();
      back.click();
      await flush();
      expect([...ran("channel_people"), ...ran("channel_agents")]).toEqual([]);
      // Nor does the save start and say it was refused.
      drawBoth();
      expect(find(".channel-settings-save")!.textContent).toBe("Save");
      expect(document.querySelector(".channel-settings-panel .channel-error")).toBeNull();
      held.answer();
      await flush();
    } finally {
      held.real();
    }
    drawBoth();
    expect(document.querySelector(".channel-error")).toBeNull();
    expect(undo()).not.toBeNull();
  });

  it("can be pressed again after a change of its people was refused", async () => {
    await start();
    const real = app.call.getMockImplementation()!;
    app.call.mockImplementation(async (cmd, a) => {
      if (cmd === "channel_people") throw { kind: "failed", message: "No connection." };
      return real(cmd, a);
    });
    // The window redraws only when asked to, so what the last redraw drew is what stays.
    app.render.mockImplementation(drawBoth);
    try {
      find(".channel-access-public")!.click();
      find(".channel-settings-save")!.click();
      await flush();
      expect(document.querySelector(".channel-settings-panel .channel-error")?.textContent).toContain("No connection.");
      expect(remove()!.disabled).toBe(false);
    } finally {
      app.call.mockImplementation(real);
      app.render.mockReset();
    }
  });

  it("puts back the people last read, not those when Remove was pressed", async () => {
    await start();
    const held = hold("channel_remove");
    try {
      remove()!.click();
      saved = { ...saved, channels: saved.channels.map((c) => (c.id === ideas.id ? { ...ideas, people: ["m3"] } : c)) };
      told({ payload: "p" });
      await flush();
      held.answer();
      await flush();
    } finally {
      held.real();
    }
    drawBoth();
    await press(undo());
    expect(ran("channel_add")).toEqual([{ id: "p", name: "ideas", agents: ["ana"], people: ["m3"], back: {} }]);
  });

  it("puts back the channel the removal answers with, which another Owner changed after the last read", async () => {
    await start();
    const real = app.call.getMockImplementation()!;
    app.call.mockImplementation(async (cmd, a) => {
      const said = await real(cmd, a);
      return cmd === "channel_remove" ? { ...(said as object), removed: { ...ideas, agents: ["bee"], people: ["m2"], joined: ["m5"] } } : said;
    });
    try {
      await press(remove());
    } finally {
      app.call.mockImplementation(real);
    }
    await press(undo());
    expect(ran("channel_add")).toEqual([{ id: "p", name: "ideas", agents: ["bee"], people: ["m2"], back: { joined: ["m5"] } }]);
  });

  it("gives back words waiting in the project's other message boxes too", async () => {
    await start();
    let map!: Map<string, string[]>;
    panel.swapWritten((m) => { map = m; });
    map.set("p\0thread", [ideas.id]);
    map.set("p2\0thread", [ideas.id]);
    await press(remove());
    const real = app.call.getMockImplementation()!;
    app.call.mockImplementation(async (cmd, a) => {
      if (cmd !== "channel_add") return real(cmd, a);
      const channel = { ...ideas, id: "c-again" };
      saved = { ...saved, channels: [...saved.channels, channel] };
      return { channel, view: saved };
    });
    try {
      await press(undo());
    } finally {
      app.call.mockImplementation(real);
    }
    expect([map.get("p\0thread"), map.get("p2\0thread")]).toEqual([["c-again"], [ideas.id]]);
    map.delete("p\0thread");
    map.delete("p2\0thread");
  });

  it("asks once for a channel just added, whichever of its Undo and Remove is pressed", async () => {
    await start();
    find(".channel-add")!.click();
    drawBoth();
    const name = document.querySelector<HTMLInputElement>(".channel-input")!;
    name.value = "brief";
    name.dispatchEvent(new Event("input"));
    find(".channel-form .btn.primary")!.click();
    await flush();
    panel.openChannelSettings("p", "c-brief");
    drawBoth();
    const held = hold("channel_remove");
    try {
      const [row, side] = [find(".channel-undo")!, remove()!];
      row.click();
      side.click();
      drawBoth();
      expect(find(".channel-undo")).toBeNull();
      expect(remove()!.disabled).toBe(true);
      row.click();
      held.answer();
      await flush();
    } finally {
      held.real();
    }
    drawBoth();
    expect(ran("channel_remove")).toHaveLength(1);
    expect(shown()).not.toContain("brief");
    expect(document.querySelector(".channel-error")).toBeNull();
  });

  it("isn't offered while a guest's message in the channel waits for the host, and is again once it's denied", async () => {
    await start();
    expect(document.querySelector(".channel-remove-part .channel-note")?.textContent).toBe("No message is in it, so it can be removed.");
    room.waits = ideas.id;
    try {
      drawBoth();
      expect(remove()).toBeNull();
      expect(document.querySelector(".channel-stays")?.textContent).toBe("A message sent in ideas is waiting in your Inbox, so it stays for now.");
    } finally {
      room.waits = "";
    }
    drawBoth();
    expect(remove()).not.toBeNull();
  });

  it("takes a new channel's Undo away while a guest's message waits in it", async () => {
    await start();
    find(".channel-add")!.click();
    drawBoth();
    const name = document.querySelector<HTMLInputElement>(".channel-input")!;
    name.value = "pitch";
    name.dispatchEvent(new Event("input"));
    find(".channel-form .btn.primary")!.click();
    await flush();
    panel.openChannelSettings("p", "c-pitch");
    drawBoth();
    expect(find(".channel-undo")).not.toBeNull();
    room.waits = "c-pitch";
    try {
      drawBoth();
      expect(find(".channel-undo")).toBeNull();
    } finally {
      room.waits = "";
    }
  });

  it("doesn't start while a save is only beginning, even from a button drawn before it", async () => {
    await start();
    const before = remove()!;
    // The people stay as they are, so the save's first request is for the agents.
    const every = document.querySelector<HTMLInputElement>(".channel-settings-panel .channel-every")!;
    every.checked = true;
    every.dispatchEvent(new Event("change"));
    drawBoth();
    find(".channel-settings-save")!.click();
    before.click();
    await flush();
    expect(ran("channel_remove")).toEqual([]);
    expect(ran("channel_agents")).toEqual([{ id: "p", channel: ideas.id }]);
  });

  it("keeps a new channel's Undo waiting for a change to it", async () => {
    await start();
    find(".channel-add")!.click();
    drawBoth();
    const name = document.querySelector<HTMLInputElement>(".channel-input")!;
    name.value = "plan";
    name.dispatchEvent(new Event("input"));
    find(".channel-form .btn.primary")!.click();
    await flush();
    panel.openChannelSettings("p", "c-plan");
    drawBoth();
    const row = find(".channel-undo")!;
    const held = hold("channel_people");
    try {
      find(".channel-access-private")!.click();
      drawBoth();
      const bo = document.querySelector<HTMLInputElement>('.channel-settings-panel .channel-person[value="m1"]')!;
      bo.checked = true;
      bo.dispatchEvent(new Event("change"));
      find(".channel-settings-save")!.click();
      await flush();
      drawBoth();
      expect(find(".channel-undo")).toBeNull();
      row.click();
      await flush();
      expect(ran("channel_remove")).toEqual([]);
      held.answer();
      await flush();
    } finally {
      held.real();
    }
    panel.openChannelSettings("p", "c-plan");
    drawBoth();
    // Nor while Undo sets that change back.
    const back = hold("channel_people");
    try {
      find(".channel-people-undo")!.click();
      drawBoth();
      expect(find(".channel-undo")).toBeNull();
      back.answer();
      await flush();
    } finally {
      back.real();
    }
    drawBoth();
    await press(find(".channel-undo"));
    expect(shown()).not.toContain("plan");
  });

  it("keeps Undo when a read begun before the removal brings the channel back until the next one", async () => {
    await start();
    const was = saved;
    await press(remove());
    const without = saved;
    saved = was;
    told({ payload: "p" });
    await flush();
    drawBoth();
    // It is in the list, so it isn't said to be removed.
    expect([shown().includes("ideas"), !!undo()]).toEqual([true, false]);
    saved = without;
    told({ payload: "p" });
    await flush();
    drawBoth();
    expect([shown().includes("ideas"), !!undo()]).toEqual([false, true]);
  });

  it("asks the project's server who is in it just before removing it, so Undo doesn't let back in someone another Owner took out", async () => {
    await start();
    const real = app.call.getMockImplementation()!;
    app.call.mockImplementation(async (cmd, a) => {
      // Changed on the server since this window last read it.
      if (cmd === "channels_latest") saved = { ...saved, channels: saved.channels.map((c) => (c.id === ideas.id ? { ...ideas, people: ["m2"] } : c)) };
      return real(cmd, a);
    });
    try {
      await press(remove());
    } finally {
      app.call.mockImplementation(real);
    }
    expect(app.call.mock.calls.map(([c]) => c).filter((c) => c.startsWith("channel"))).toEqual(["channels_latest", "channel_remove"]);
    await press(undo());
    expect(ran("channel_add")).toEqual([{ id: "p", name: "ideas", agents: ["ana"], people: ["m2"], back: {} }]);
  });

  it("puts back who the server said was in it, even when a read shows it gone before the removal is answered", async () => {
    await start();
    const real = app.call.getMockImplementation()!;
    let answer = () => {};
    app.call.mockImplementation(async (cmd, a) => {
      if (cmd === "channels_latest") saved = { ...saved, channels: saved.channels.map((c) => (c.id === ideas.id ? { ...ideas, people: ["m2"] } : c)) };
      const said = await real(cmd, a);
      if (cmd === "channel_remove") await new Promise<void>((go) => { answer = go; });
      return said;
    });
    try {
      remove()!.click();
      await flush();
      told({ payload: "p" });
      await flush();
      answer();
      await flush();
    } finally {
      app.call.mockImplementation(real);
    }
    drawBoth();
    await press(undo());
    expect(ran("channel_add")).toEqual([{ id: "p", name: "ideas", agents: ["ana"], people: ["m2"], back: {} }]);
  });

  it("says so when someone else had already removed it, and goes to General", async () => {
    await start();
    const real = app.call.getMockImplementation()!;
    app.call.mockImplementation(async (cmd, a) => {
      if (cmd === "channels_latest") saved = { ...saved, channels: [general, launch] };
      return real(cmd, a);
    });
    try {
      await press(remove());
    } finally {
      app.call.mockImplementation(real);
    }
    expect(ran("channel_remove")).toEqual([]);
    expect(document.querySelector(".channel-error")?.textContent).toBe("ideas was already removed.");
    expect(panel.currentChannel("p")).toBe("general");
    expect(undo()).toBeNull();
  });

  it("keeps an Undo for each channel removed", async () => {
    await start();
    expect(remove()!.textContent).toBe("Remove group");
    await press(remove());
    panel.openChannelSettings("p", launch.id);
    drawBoth();
    expect(remove()!.textContent).toBe("Remove channel");
    await press(remove());
    // Each is said under the list it was in.
    expect([...document.querySelectorAll(".group-list .channel-removed")].map((l) => l.textContent)).toEqual(["Removed ideas. Undo"]);
    expect([...document.querySelectorAll(".channel-removed")].map((l) => l.textContent)).toEqual(["Removed ideas. Undo", "Removed launch. Undo"]);
    await press(undo());
    expect(shown()).toEqual(["ideas", "General"]);
    expect([...document.querySelectorAll(".channel-removed")].map((l) => l.textContent)).toEqual(["Removed launch. Undo"]);
    await press(undo());
    expect(shown()).toEqual(["ideas", "General", "launch"]);
    expect(undo()).toBeNull();
  });

  it("removes nothing when the project's server can't be asked, and says why", async () => {
    await start();
    const real = app.call.getMockImplementation()!;
    app.call.mockImplementation(async (cmd, a) => {
      if (cmd === "channels_latest") throw { kind: "refused", message: "The server can't be reached." };
      return real(cmd, a);
    });
    try {
      await press(remove());
    } finally {
      app.call.mockImplementation(real);
    }
    expect(ran("channel_remove")).toEqual([]);
    expect(document.querySelector(".channel-settings-panel .channel-error")?.textContent).toBe("The server can't be reached.");
    expect(remove()!.disabled).toBe(false);
  });

  /** `cmd` answers as `how` does, given what it would have, until the returned function is called. */
  const answering = (cmd: string, how: (said: () => Promise<unknown>) => unknown) => {
    const real = app.call.getMockImplementation()!;
    app.call.mockImplementation(async (c, a) => (c === cmd ? how(() => real(c, a)) : real(c, a)));
    return () => void app.call.mockImplementation(real);
  };
  const notes = () => [...document.querySelectorAll(".channel-removed")].map((l) => l.textContent);
  const lost = { kind: "maybe_made", message: "Yoke couldn't check whether the change was made." };

  it("says who a private channel came back without, until another channel is chosen", async () => {
    await start();
    await press(remove());
    const done = answering("channel_add", async (said) => ({ ...(await said() as object), left: ["Rio", "Eve"] }));
    try {
      await press(undo());
    } finally {
      done();
    }
    expect(shown()).toContain("ideas");
    expect(notes()).toEqual(["ideas is back without Rio and Eve, who left the project."]);
    expect(document.querySelector(".channel-error")).toBeNull();
    panel.choose("p", launch.id);
    drawBoth();
    expect(notes()).toEqual([]);
  });

  it("offers Undo of a removal whose answer was lost only once the channel is seen gone", async () => {
    await start();
    const done = answering("channel_remove", async () => { throw lost; });
    try {
      await press(remove());
    } finally {
      done();
    }
    expect(document.querySelector(".channel-settings-panel .channel-error")?.textContent).toBe(lost.message);
    expect(undo()).toBeNull();
    saved = { ...saved, channels: [general, launch] };
    told({ payload: "p" });
    await flush();
    drawBoth();
    expect(notes()).toEqual(["Removed ideas. Undo"]);
    await press(undo());
    expect(ran("channel_add")).toEqual([{ id: "p", name: "ideas", agents: ["ana"], people: ["m1"], back: {} }]);
  });

  it("adds a channel back as last seen when its removal's lost answer turns out to have been no", async () => {
    await start();
    const done = answering("channel_remove", async () => { throw lost; });
    try {
      await press(remove());
    } finally {
      done();
    }
    // Still there, and another Owner takes m1 out before someone removes it.
    const read = async (channels: unknown[]) => {
      saved = { ...saved, channels: channels as typeof saved.channels };
      told({ payload: "p" });
      await flush();
      drawBoth();
    };
    await read([general, launch, { ...ideas, agents: ["bee"], people: ["m2"] }]);
    expect(notes()).toEqual([]);
    await read([general, launch]);
    await press(undo());
    expect(ran("channel_add")).toEqual([{ id: "p", name: "ideas", agents: ["bee"], people: ["m2"], back: {} }]);
  });

  it.each([["after the answer", false], ["before the answer", true]] as const)("adds a channel back as read while its removal went on, when that answer was lost and a read shows it gone %s", async (_, early) => {
    await start();
    const read = async (channels: unknown[]) => {
      saved = { ...saved, channels: channels as typeof saved.channels };
      told({ payload: "p" });
      await flush();
    };
    let lose = () => {};
    const done = answering("channel_remove", async () => {
      await new Promise<void>((go) => { lose = go; });
      throw lost;
    });
    try {
      remove()!.click();
      await flush();
      await read([general, launch, { ...ideas, people: ["m2"] }]);
      if (early) await read([general, launch]);
      lose();
      await flush();
    } finally {
      done();
    }
    await read([general, launch]);
    drawBoth();
    await press(undo());
    expect(ran("channel_add")).toEqual([{ id: "p", name: "ideas", agents: ["ana"], people: ["m2"], back: {} }]);
  });

  it("offers no Undo of making a channel private on the server when that answer was lost: it would stay private", async () => {
    await start();
    saved = Object.assign({ ...saved }, { moved: true });
    told({ payload: "p" });
    await flush();
    panel.openChannelSettings("p", launch.id);
    drawBoth();
    find(".channel-access-private")!.click();
    drawBoth();
    set('.channel-person[value="m1"]', true);
    const done = answering("channel_people", async () => { throw lost; });
    try {
      await press(find(".channel-settings-save"));
    } finally {
      done();
    }
    expect(document.querySelector(".channel-settings-panel .channel-error")?.textContent).toBe(lost.message);
    expect(find(".channel-people-undo")).toBeNull();
  });

  it.each([["once", 1], ["every time", 3]] as const)("asks for the channels again when a newer read came %s before that answer, so Undo never lets back in someone taken out", async (_, times) => {
    await start();
    let asks = 0;
    const latest = answering("channels_latest", async (said) => {
      const older = await said();
      if (asks++ >= times) return older;
      // Another Owner takes m1 out, and a read shows it before this older answer comes.
      saved = { ...saved, channels: [general, launch, { ...ideas, people: ["m2"], at: 4 + asks }] as typeof saved.channels };
      told({ payload: "p" });
      await flush();
      return older;
    });
    const done = answering("channel_remove", async () => { throw lost; });
    try {
      remove()!.click();
      for (let i = 0; i < 4; i++) await flush();
    } finally {
      done();
      latest();
    }
    drawBoth();
    const why = document.querySelector(".channel-settings-panel .channel-error")?.textContent;
    if (times === 3) {
      expect([asks, ran("channel_remove").length]).toEqual([3, 0]);
      expect(why).toBe("The project's channels kept changing, so nothing was removed. Try again.");
      return;
    }
    expect([asks, why]).toEqual([2, lost.message]);
    saved = { ...saved, channels: [general, launch] };
    told({ payload: "p" });
    await flush();
    drawBoth();
    await press(undo());
    expect(ran("channel_add")).toEqual([{ id: "p", name: "ideas", agents: ["ana"], people: ["m2"], back: {} }]);
  });

  it("follows a channel whose first removal's answer was lost past a second one that was refused", async () => {
    await start();
    const refusals: unknown[] = [lost, { kind: "refused", message: "No." }];
    const done = answering("channel_remove", async () => { throw refusals.shift(); });
    try {
      await press(remove());
      await press(remove());
    } finally {
      done();
    }
    for (const channels of [[general, launch, { ...ideas, people: ["m2"] }], [general, launch]]) {
      saved = { ...saved, channels };
      told({ payload: "p" });
      await flush();
    }
    drawBoth();
    await press(undo());
    expect(ran("channel_add")).toEqual([{ id: "p", name: "ideas", agents: ["ana"], people: ["m2"], back: {} }]);
  });

  it("says the agents may not be saved when only their answer was lost", async () => {
    await start();
    set(".channel-every", true);
    find(".channel-access-public")!.click();
    drawBoth();
    const done = answering("channel_agents", async () => { throw lost; });
    try {
      await press(find(".channel-settings-save"));
    } finally {
      done();
    }
    expect(document.querySelector(".channel-settings-panel .channel-error")?.textContent).toBe("Saved who can see it. Its agents may not be saved: Yoke couldn't check whether the change was made.");
  });

  it("offers no Undo of a removal that was refused, once someone else removes the channel", async () => {
    await start();
    const done = answering("channel_remove", async () => { throw { kind: "refused", message: "No." }; });
    try {
      await press(remove());
    } finally {
      done();
    }
    saved = { ...saved, channels: [general, launch] };
    told({ payload: "p" });
    await flush();
    drawBoth();
    expect(notes()).toEqual([]);
  });

  it("offers Undo of a settings change whose answer was lost, back to what the channel had", async () => {
    await start();
    set(".channel-every", true);
    const done = answering("channel_agents", async () => { throw lost; });
    try {
      await press(find(".channel-settings-save"));
    } finally {
      done();
    }
    expect(document.querySelector(".channel-settings-panel .channel-error")?.textContent).toBe(lost.message);
    app.call.mockClear();
    await press(find(".channel-agents-undo"));
    expect(ran("channel_agents")).toEqual([{ id: "p", channel: ideas.id, agents: ["ana"] }]);
  });

  it("sets a change back once however often Undo change is pressed", async () => {
    await start();
    set(".channel-every", true);
    await saveAndReopen();
    app.call.mockClear();
    const held = hold("channel_agents");
    try {
      const b = find(".channel-agents-undo")!;
      b.click();
      b.click();
      await flush();
      expect(ran("channel_agents")).toHaveLength(1);
      held.answer();
      await flush();
    } finally {
      held.real();
    }
  });

  it("still says why an Undo was refused when a save closes the settings after it", async () => {
    await start();
    set(".channel-every", true);
    await saveAndReopen();
    // The Undo is refused only once the save that was pressed after it is under way.
    let refuse = () => {};
    let first = true;
    const agents = answering("channel_agents", async (said) => {
      if (!first) return said();
      first = false;
      await new Promise<void>((go) => { refuse = go; });
      throw { kind: "refused", message: "No connection." };
    });
    const people = hold("channel_people");
    try {
      find(".channel-agents-undo")!.click();
      find(".channel-access-public")!.click();
      drawBoth();
      find(".channel-settings-save")!.click();
      await flush();
      refuse();
      await flush();
      people.answer();
      await flush();
    } finally {
      people.real();
      agents();
    }
    drawBoth();
    expect(find(".channel-settings-panel")).toBeNull();
    expect(document.querySelector(".channel-error")?.textContent).toBe("ideas: No connection.");
  });

  it("leaves another channel's open settings, and what was chosen there, when Undo adds one back", async () => {
    await start();
    await press(remove());
    panel.openChannelSettings("p", launch.id);
    drawBoth();
    find(".channel-access-private")!.click();
    drawBoth();
    await press(undo());
    expect(shown()).toContain("ideas");
    expect(find(".channel-settings-panel")?.getAttribute("aria-label")).toBe("launch settings");
    expect(find(".channel-access-private")!.getAttribute("aria-pressed")).toBe("true");
    expect(panel.currentChannel("p")).toBe(launch.id);
  });

  it("reads the channels again when a change is answered during a read, even with an answer it can't read", async () => {
    await start();
    // Pressed only once the read below has begun, which still has the channel.
    const before = saved;
    let answer = () => {};
    let reads = 0;
    const list = answering("channels_list", async (said) => {
      if (reads++) return said();
      await new Promise<void>((go) => { answer = go; });
      return before;
    });
    const unread = answering("channel_remove", async (said) => ({ removed: (await said() as { removed: unknown }).removed }));
    try {
      told({ payload: "p" });
      await flush();
      remove()!.click();
      await flush();
      answer();
      await flush();
    } finally {
      unread();
      list();
    }
    drawBoth();
    expect(reads).toBe(2);
    expect(shown()).toEqual(["General", "launch"]);
  });

  it("adds it back once however often Undo is pressed", async () => {
    await start();
    await press(remove());
    const b = undo()!;
    b.click();
    b.click();
    await flush();
    expect(ran("channel_add")).toHaveLength(1);
    drawBoth();
    expect(document.querySelector(".channel-error")).toBeNull();
  });

  it("reads the channels again when a read was under way as its people changed or it was added back", async () => {
    await start();
    const real = app.call.getMockImplementation()!;
    // A read begun before `act` answers after it, with the channels as they were.
    const during = async (act: () => void) => {
      const old = saved;
      let answer = () => {};
      let first = true;
      app.call.mockImplementation(async (cmd, a) => {
        if (cmd !== "channels_list" || !first) return real(cmd, a);
        first = false;
        await new Promise<void>((go) => { answer = go; });
        return old;
      });
      try {
        told({ payload: "p" });
        act();
        await flush();
        answer();
        await flush();
      } finally {
        app.call.mockImplementation(real);
      }
      drawBoth();
    };
    await during(() => {
      find(".channel-access-public")!.click();
      find(".channel-settings-save")!.click();
    });
    expect(panel.channelsOf("p").channels.find((c) => c.id === ideas.id)?.people).toBeUndefined();
    panel.openChannelSettings("p", ideas.id);
    drawBoth();
    await press(remove());
    await during(() => undo()!.click());
    expect(shown()).toContain("ideas");
    // So for a channel added from the form.
    find(".channel-add")!.click();
    drawBoth();
    const name = document.querySelector<HTMLInputElement>(".channel-input")!;
    name.value = "fresh";
    name.dispatchEvent(new Event("input"));
    await during(() => find(".channel-form .btn.primary")!.click());
    expect(shown()).toContain("fresh");
  });

  it.each(["Remove", "a new channel's Undo"])("reads the channels again when a read was under way as %s took one out", async (how) => {
    await start();
    if (how !== "Remove") {
      find(".channel-add")!.click();
      drawBoth();
      const name = document.querySelector<HTMLInputElement>(".channel-input")!;
      name.value = "short";
      name.dispatchEvent(new Event("input"));
      find(".channel-form .btn.primary")!.click();
      await flush();
      panel.openChannelSettings("p", "c-short");
      drawBoth();
    }
    const gone = how === "Remove" ? "ideas" : "short";
    const real = app.call.getMockImplementation()!;
    const old = saved;
    let answer = () => {};
    let first = true;
    app.call.mockImplementation(async (cmd, a) => {
      if (cmd !== "channels_list" || !first) return real(cmd, a);
      first = false;
      await new Promise<void>((go) => { answer = go; });
      return old;
    });
    try {
      told({ payload: "p" });
      await press(how === "Remove" ? remove() : find(".channel-undo"));
      expect(shown()).not.toContain(gone);
      answer();
      await flush();
      drawBoth();
      expect(shown()).not.toContain(gone);
      if (how === "Remove") expect(undo()).not.toBeNull();
    } finally {
      app.call.mockImplementation(real);
    }
  });

  it("stops saying a channel was removed once there is one of that name again", async () => {
    await start();
    await press(remove());
    expect(undo()).not.toBeNull();
    saved = { ...saved, channels: [...saved.channels, { id: "c-new", name: "Ideas", at: 9 }] };
    told({ payload: "p" });
    await flush();
    drawBoth();
    expect(document.querySelector(".channel-removed")).toBeNull();
    // Nor once that one is gone.
    saved = { ...saved, channels: saved.channels.filter((c) => c.id !== "c-new") };
    told({ payload: "p" });
    await flush();
    drawBoth();
    expect(document.querySelector(".channel-removed")).toBeNull();
  });
});

describe("the channel a question was asked in", () => {
  it("is none once that channel is gone, never General", async () => {
    const was = saved;
    saved = { channels: [general, launch], placed: { m2: launch.id, m7: "c-removed" } };
    try {
      expect(await panel.channelOfMessage("asked", "m2#0")).toBe(launch.id);
      expect(await panel.channelOfMessage("asked", "m7")).toBeNull();
      expect(await panel.channelOfMessage("asked", "m1")).toBe("general");
    } finally {
      saved = was;
    }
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
    // Settings an earlier test left open would cover the conversation.
    panel.closeChannelSettings();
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

describe("the wheel over the channels", () => {
  /** A list `wide` by `tall` in a box of 100 by 30, scrolled `left`, after a turn of the wheel. */
  const turn = (wide: number, tall: number, left: number, wheel: WheelEventInit) => {
    const list = document.createElement("nav");
    let at = left;
    for (const [k, v] of Object.entries({ scrollWidth: wide, clientWidth: 100, scrollHeight: tall, clientHeight: 30 })) Object.defineProperty(list, k, { value: v });
    Object.defineProperty(list, "scrollLeft", { get: () => at, set: (x: number) => (at = Math.max(0, Math.min(x, wide - 100))) });
    list.addEventListener("wheel", panel.turnSideways);
    const e = new WheelEvent("wheel", { cancelable: true, ...wheel });
    // happy-dom leaves these out of the event it makes.
    for (const [k, v] of Object.entries({ deltaX: 0, deltaY: 0, deltaMode: 0, ctrlKey: false, ...wheel })) Object.defineProperty(e, k, { value: v });
    list.dispatchEvent(e);
    return [at, e.defaultPrevented];
  };

  it("moves a list on one line along, by pixels or by lines", () => {
    expect(turn(400, 30, 0, { deltaY: 60 })).toEqual([60, true]);
    expect(turn(400, 30, 100, { deltaY: -60 })).toEqual([40, true]);
    expect(turn(400, 30, 0, { deltaY: 3, deltaMode: 1 })).toEqual([48, true]);
  });

  it("is left alone at the end, over a list that scrolls down, sideways already, and to zoom", () => {
    expect(turn(400, 30, 300, { deltaY: 60 })).toEqual([300, false]);
    expect(turn(100, 30, 0, { deltaY: 60 })).toEqual([0, false]);
    expect(turn(400, 300, 0, { deltaY: 60 })).toEqual([0, false]);
    expect(turn(400, 30, 0, { deltaX: 60, deltaY: 5 })).toEqual([0, false]);
    expect(turn(400, 30, 0, { deltaY: 60, ctrlKey: true })).toEqual([0, false]);
  });
});
