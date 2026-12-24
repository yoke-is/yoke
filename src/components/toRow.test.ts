// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({
  render: vi.fn(), call: vi.fn(), select: vi.fn(), setMode: vi.fn(),
  state: { projects: [] as unknown[], selected: "p" as string | null, mode: { kind: "view" }, joined: null as unknown },
}));
vi.mock("../app", () => app);
const room = vi.hoisted(() => ({ members: {} as Record<string, unknown[]> }));
vi.mock("../room", () => ({
  roomMembers: (p: { id: string }) => room.members[p.id] ?? null,
  admittedMembers: (p: { id: string }) => (room.members[p.id] ?? []).filter((m) => (m as { admitted: boolean }).admitted),
  isShared: (id: string) => id in room.members,
}));
const role = vi.hoisted(() => ({ guest: [] as string[] }));
vi.mock("../role", () => ({ isGuestIn: (id: string) => role.guest.includes(id), admittedOwner: () => null, featuresIn: () => ({ library: false }) }));
const chat = vi.hoisted(() => ({ turns: [] as unknown[] }));
vi.mock("../chat", () => ({ chat: { threads: new Map() }, threadTurns: () => chat.turns, writableAgents: () => new Set(), beadPriority: () => null }));
vi.mock("./chatView", () => ({ showInChat: vi.fn(), showAnswerInChat: vi.fn() }));
vi.mock("./hands", () => ({ handsIn: () => [], handsTaskIds: () => new Set() }));
vi.mock("./libraryView", () => ({ libraryItemsIn: () => [], libraryTile: vi.fn() }));
vi.mock("./beadChip", () => ({ beadChip: vi.fn() }));
vi.mock("./needsYouTasks", () => ({ needsYouTasks: () => [] }));
vi.mock("./agentChatLogPanel", () => ({ hideAgentChatLog: vi.fn() }));
vi.mock("./agentPanel", () => ({ closeAgentPanel: vi.fn() }));

const DRODIO = { handle: "cs_1", name: "DROdio" };
const ADA = { handle: "cs_2", name: "Ada Park" };
const HEY = "Hey @DROdio, I wanted to share this with you...";
const settle = () => new Promise((r) => setTimeout(r, 0));

describe("who Send DM can write to", () => {
  let answers: Record<string, unknown>;
  beforeEach(() => {
    vi.resetModules();
    app.call.mockReset();
    answers = { support_dm_team: { ok: true, members: [DRODIO, ADA] }, self_dm_list: [], dm_conversation: { me: "me", messages: [] }, dm_conversations: { me: "me", conversations: [] } };
    app.call.mockImplementation(async (cmd: string) => {
      const a = answers[cmd];
      if (a instanceof Error) throw { kind: "failed", message: a.message };
      return a ?? null;
    });
    app.state.projects = [{ id: "p", name: "Demo" }, { id: "q", name: "Solo" }];
    app.state.selected = "p";
    app.state.joined = null;
    room.members = { p: [{ id: "user_sam", name: "Sam Ortiz", admitted: true }, { id: "user_wren", name: "Wren Ito", admitted: false }] };
    role.guest = [];
    chat.turns = [];
    localStorage.clear();
    document.body.replaceChildren();
  });

  async function load(account: string | null = "user_me") {
    const s = await import("../supportDm");
    s.setSupportAccount(() => account);
    const { supportDmPanel } = await import("./supportDmPanel");
    const { dmPanel } = await import("./dmPanel");
    /** The panel as the window draws it: the Yoke team's and the notes in front of a project's. */
    const draw = () => {
      const on = supportDmPanel() ?? dmPanel(app.state.projects.find((p) => (p as { id: string }).id === app.state.selected) as never);
      // As the window does, a panel already on screen stays in the page.
      if (document.body.firstElementChild !== on) document.body.replaceChildren(...(on ? [on] : []));
      return on!;
    };
    app.render.mockImplementation(draw);
    const pick = async (label: string) => {
      const list = draw().querySelector("select")!;
      list.value = [...list.options].find((o) => o.textContent === label)!.value;
      list.dispatchEvent(new Event("change"));
      await settle();
    };
    return { s, draw, pick };
  }
  const offered = (panel: HTMLElement) => [...panel.querySelectorAll("optgroup")].map((g) => [g.label, [...g.querySelectorAll("option")].map((o) => o.textContent)]);
  const chosen = (panel: HTMLElement) => panel.querySelector("select")!.selectedOptions[0]?.textContent;

  it("starts on the founder and offers the team, everyone let in to a project, and yourself", async () => {
    const { s, draw } = await load();
    await s.writeToFounder(HEY);
    const panel = draw();
    expect(chosen(panel)).toBe("DROdio");
    expect(panel.querySelector("textarea")!.value).toBe(HEY);
    expect(offered(panel)).toEqual([
      ["Yoke team", ["DROdio", "Ada Park"]],
      ["People in your projects", ["Sam Ortiz · Demo"]],
      ["Only on this Mac", ["Yourself"]],
    ]);
  });

  it("sends to a person in a project over that project, none of the founder's words with it", async () => {
    app.state.selected = "q";
    app.select.mockImplementation((id: string) => { app.state.selected = id; });
    const { s, draw, pick } = await load();
    await s.writeToFounder(HEY);
    await pick("Sam Ortiz · Demo");
    expect(app.state.selected).toBe("p");
    const panel = draw();
    expect(panel.querySelector("h3")!.textContent).toBe("Sam Ortiz");
    expect(chosen(panel)).toBe("Sam Ortiz · Demo");
    const box = panel.querySelector("textarea")!;
    expect(box.value).toBe("");
    expect(document.activeElement).toBe(box);
    box.value = "Lunch?";
    panel.querySelector<HTMLButtonElement>(".dm-send")!.click();
    await settle();
    expect(app.call).toHaveBeenCalledWith("dm_send", { id: "p", to: "user_sam", text: "Lunch?" });
    expect(app.call.mock.calls.map(([c]) => c)).not.toContain("support_dm_send");
  });

  it("sends to another member of the team", async () => {
    const { s, draw, pick } = await load();
    await s.writeToFounder(HEY);
    await pick("Ada Park");
    const panel = draw();
    expect(panel.querySelector("textarea")!.value).toBe("");
    panel.querySelector("textarea")!.value = "Hi Ada";
    panel.querySelector<HTMLButtonElement>(".support-dm-send")!.click();
    await settle();
    expect(app.call).toHaveBeenCalledWith("support_dm_send", { expectedUser: "user_me", to: "cs_2", conversation: null, message: "Hi Ada" });
  });

  it("keeps a message to yourself on this Mac, with Delete and its Undo, and shows it to no other account", async () => {
    let account = "user_me";
    const { s, draw, pick } = await load();
    s.setSupportAccount(() => account);
    await s.writeToFounder(HEY);
    await pick("Yourself");
    let panel = draw();
    expect(panel.querySelector(".dm-notice")!.textContent).toBe("Notes to yourself stay in a file on this Mac. Nothing is sent, and Yoke shows them to no one else and no agent.");
    panel.querySelector("textarea")!.value = "Buy milk";
    answers.self_dm_list = [{ id: "dm-1", text: "Buy milk", when: 5 }];
    app.call.mockClear();
    panel.querySelector<HTMLButtonElement>(".self-dm-save")!.click();
    await settle();
    expect(app.call.mock.calls).toEqual([["self_dm_add", { expectedUser: "user_me", text: "Buy milk" }], ["self_dm_list", { expectedUser: "user_me" }]]);
    panel = draw();
    expect(panel.querySelector("textarea")!.value).toBe("");
    expect([...panel.querySelectorAll(".dm-text")].map((x) => x.textContent)).toEqual(["Buy milk"]);
    // Nothing was sent, so nothing says it is on its way.
    expect(panel.querySelector(".dm-status")).toBeNull();

    answers.self_dm_list = [];
    panel.querySelector<HTMLButtonElement>(".dm-forget")!.click();
    await settle();
    expect(app.call).toHaveBeenCalledWith("self_dm_delete", { expectedUser: "user_me" });
    expect(draw().querySelectorAll(".dm-text")).toHaveLength(0);
    answers.self_dm_undelete = true;
    answers.self_dm_list = [{ id: "dm-1", text: "Buy milk", when: 5 }];
    draw().querySelector<HTMLButtonElement>(".dm-undo")!.click();
    await settle();
    expect(draw().querySelectorAll(".dm-text")).toHaveLength(1);

    account = "user_bo";
    expect(draw()).toBeNull();
  });

  it("a note that couldn't be saved stays in the box and says why", async () => {
    const { s, draw, pick } = await load();
    await s.writeToFounder(HEY);
    await pick("Yourself");
    answers.self_dm_add = new Error("the disk is full");
    draw().querySelector("textarea")!.value = "Buy milk";
    draw().querySelector<HTMLButtonElement>(".self-dm-save")!.click();
    await settle();
    expect(draw().querySelector("textarea")!.value).toBe("Buy milk");
    expect(draw().querySelector<HTMLElement>(".dm-error")!.hidden).toBe(false);
  });

  it("words typed to one person never go to the next one picked, and are back when picked again", async () => {
    const { s, draw, pick } = await load();
    await s.writeToFounder(HEY);
    draw().querySelector("textarea")!.value = "for the founder";
    await pick("Sam Ortiz · Demo");
    expect(draw().querySelector("textarea")!.value).toBe("");
    draw().querySelector("textarea")!.value = "for Sam";
    await pick("Yourself");
    expect(draw().querySelector("textarea")!.value).toBe("");
    draw().querySelector("textarea")!.value = "for me";
    await pick("DROdio");
    expect(draw().querySelector("textarea")!.value).toBe("for the founder");
    await pick("Sam Ortiz · Demo");
    expect(draw().querySelector("textarea")!.value).toBe("for Sam");
    await pick("Yourself");
    expect(draw().querySelector("textarea")!.value).toBe("for me");
  });

  it("a send to a person that fails after another was picked is back in their box with why", async () => {
    const { s, draw, pick } = await load();
    await s.writeToFounder(HEY);
    await pick("Sam Ortiz · Demo");
    let fail!: (e: unknown) => void;
    app.call.mockImplementationOnce(() => new Promise((_, no) => { fail = no; }));
    draw().querySelector("textarea")!.value = "Lunch?";
    draw().querySelector<HTMLButtonElement>(".dm-send")!.click();
    await pick("Yourself");
    fail({ kind: "invalid", message: "That person isn't let in to this project" });
    await settle();
    expect(draw().querySelector("textarea")!.value).toBe("");
    await pick("Sam Ortiz · Demo");
    expect(draw().querySelector("textarea")!.value).toBe("Lunch?");
    expect(draw().querySelector<HTMLElement>(".dm-error")!.hidden).toBe(false);
  });

  it("still offers the others when the Yoke team can't be reached, and only them when signed out", async () => {
    answers.support_dm_team = new Error("offline");
    const { s, draw } = await load();
    await s.writeToFounder(HEY);
    expect(chosen(draw())).toBe("Choose who to write to");
    expect(offered(draw())).toEqual([["People in your projects", ["Sam Ortiz · Demo"]], ["Only on this Mac", ["Yourself"]]]);
    vi.resetModules();
    const out = await load(null);
    await out.s.writeToFounder(HEY);
    expect(offered(out.draw())).toEqual([["People in your projects", ["Sam Ortiz · Demo"]]]);
  });

  it("picking someone while the team is looked up keeps them, and the team is listed once found", async () => {
    let found!: (v: unknown) => void;
    app.call.mockImplementationOnce(() => new Promise((r) => { found = r; }));
    const { s, draw, pick } = await load();
    const finding = s.writeToFounder(HEY);
    draw();
    await pick("Yourself");
    found({ ok: true, members: [DRODIO] });
    await finding;
    expect(chosen(draw())).toBe("Yourself");
    expect(offered(draw())[0]).toEqual(["Yoke team", ["DROdio"]]);
  });

  it("an invited person is offered whoever runs the project and those who wrote in it, a Viewer only whom they can answer", async () => {
    app.state.projects = [{ id: "g", name: "Theirs" }];
    app.state.selected = "g";
    role.guest = ["g"];
    app.state.joined = { room: "g", member: "user_me", host_id: "user_host", host: { name: "Mo" } };
    chat.turns = [{ author: { role: "guest", id: "user_kim", name: "Kim" } }, { author: { role: "guest", id: "user_me", name: "Me" } }, { author: { role: "guest", id: "user_kim", name: "Kim" } }];
    const { s, draw } = await load();
    const { dmLists } = await import("../dm");
    await s.writeToFounder(HEY);
    const people = () => offered(draw()).find(([l]) => l === "People in your projects")?.[1] as string[] | undefined;
    expect(people()).toHaveLength(2);
    expect(people()).toContain("Mo · Theirs");
    app.state.joined = { ...(app.state.joined as object), access: "viewer" };
    expect(people()).toBeUndefined();
    dmLists.set("g", { me: "user_me", conversations: [{ with: "user_host", unread: 0, last: { id: "1", from: "user_host", to: "user_me", text: "hi", at: 1, delivered: true, when: 1 } }] });
    expect(people()).toEqual(["Mo · Theirs"]);
  });

  it("To names whose conversation is open after going from yourself to someone and back", async () => {
    const { s, draw, pick } = await load();
    await s.writeToFounder(HEY);
    await pick("Yourself");
    await pick("Sam Ortiz · Demo");
    await pick("Yourself");
    expect(draw().querySelector("h3")!.textContent).toBe("Yourself");
    expect(chosen(draw())).toBe("Yourself");
    await pick("Sam Ortiz · Demo");
    expect(draw().querySelector("h3")!.textContent).toBe("Sam Ortiz");
  });

  it("shows no To when the conversation Send DM had open is opened again another way", async () => {
    const { s, draw, pick } = await load();
    const { openDm, closeDm } = await import("../dm");
    await s.writeToFounder(HEY);
    await pick("Sam Ortiz · Demo");
    closeDm();
    openDm("p", "user_sam");
    expect(draw().querySelector("select")).toBeNull();
    app.call.mockResolvedValueOnce({ ok: true, member: null, next: null, last: 1, conversations: [{ id: 7, as: "user", with: DRODIO, messages: [{ id: 1, from: "them", body: "hi", created_at: "2026-12-21T10:00:00.000Z" }] }] });
    await s.refreshSupport();
    await s.writeToFounder(HEY);
    expect(chosen(draw())).toBe("DROdio");
    s.closeSupport();
    s.openSupportConversation(7);
    expect(draw().querySelector("h3")!.textContent).toBe("DROdio");
    expect(draw().querySelector("select")).toBeNull();
  });

  it("shows no To in a conversation opened any other way, and keeps an open list across redraws", async () => {
    const { s, draw } = await load();
    await s.writeToFounder(HEY);
    const list = draw().querySelector("select");
    expect(draw().querySelector("select")).toBe(list);
    const { openDm } = await import("../dm");
    openDm("p", "user_sam");
    expect(draw().querySelector("h3")!.textContent).toBe("Sam Ortiz");
    expect(draw().querySelector("select")).toBeNull();
  });
});
