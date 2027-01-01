// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({
  render: vi.fn(), call: vi.fn(), select: vi.fn(), setMode: vi.fn(),
  state: { projects: [] as unknown[], selected: "p" as string | null, mode: { kind: "view" }, joined: [] as unknown[] },
}));
vi.mock("../app", () => app);
const room = vi.hoisted(() => ({ members: {} as Record<string, unknown[]> }));
vi.mock("../room", () => ({
  roomMembers: (p: { id: string }) => room.members[p.id] ?? null,
  admittedMembers: (p: { id: string }) => (room.members[p.id] ?? []).filter((m) => (m as { admitted: boolean }).admitted),
  isShared: (id: string) => id in room.members,
}));
const role = vi.hoisted(() => ({ guest: [] as string[] }));
vi.mock("../role", () => ({ joinedIn: (id: string) => (app.state.joined as { room: string }[]).find((v) => v.room === id), isGuestIn: (id: string) => role.guest.includes(id), admittedOwner: () => null, featuresIn: () => ({ library: false }) }));
const chat = vi.hoisted(() => ({ turns: [] as unknown[], by: {} as Record<string, unknown[]> }));
vi.mock("../chat", () => ({ chat: { threads: { get: (id: string) => chat.by[id] ?? chat.turns, has: () => true } }, threadTurns: (id: string) => chat.by[id] ?? chat.turns, writableAgents: () => new Set(), beadPriority: () => null }));
vi.mock("./chatView", () => ({ showInChat: vi.fn(), showAnswerInChat: vi.fn() }));
vi.mock("./hands", () => ({ handsIn: () => [], handsTaskIds: () => new Set() }));
vi.mock("./libraryView", () => ({ libraryItemsIn: () => [], libraryTile: vi.fn() }));
vi.mock("./beadChip", () => ({ beadChip: vi.fn() }));
vi.mock("./needsYouTasks", () => ({ needsYouTasks: () => [] }));
vi.mock("./agentChatLogPanel", () => ({ hideAgentChatLog: vi.fn() }));
vi.mock("./agentPanel", () => ({ closeAgentPanel: vi.fn() }));

const who = vi.hoisted(() => ({ id: "user_me" as string | null }));
vi.mock("../signin", async (real) => ({ ...(await real<object>()), signedInPerson: () => (who.id ? { user_id: who.id } : null) }));

const DRODIO = { handle: "cs_1", name: "DROdio" };
const ADA = { handle: "cs_2", name: "Ada Park" };
const HEY = "Hey @DROdio, I wanted to share this with you...";
const settle = () => new Promise((r) => setTimeout(r, 0));

describe("who Send DM can write to", () => {
  let answers: Record<string, unknown>;
  beforeEach(() => {
    vi.resetModules();
    who.id = "user_me";
    app.call.mockReset();
    answers = { support_dm_team: { ok: true, members: [DRODIO, ADA] }, self_dm_list: [], dm_conversation: { me: "me", messages: [] }, dm_conversations: { me: "me", conversations: [] } };
    app.call.mockImplementation(async (cmd: string) => {
      const a = answers[cmd];
      if (a instanceof Error) throw { kind: "failed", message: a.message };
      return a ?? null;
    });
    app.state.projects = [{ id: "p", name: "Demo" }, { id: "q", name: "Solo" }];
    app.state.selected = "p";
    app.state.joined = [];
    room.members = { p: [{ id: "user_sam", name: "Sam Ortiz", admitted: true }, { id: "user_wren", name: "Wren Ito", admitted: false }] };
    role.guest = [];
    chat.turns = [];
    chat.by = {};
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

  it.each([["the lookup is slow", false], ["the lookup fails", true]])("what is typed while the team is looked up again is the founder's alone, when %s", async (_, fails) => {
    const { s, draw, pick } = await load();
    await s.writeToFounder(HEY);
    s.closeSupport();
    draw();
    let end!: () => void;
    app.call.mockImplementationOnce(() => new Promise((_ok, no) => { end = () => no({ kind: "failed", message: "offline" }); }));
    const finding = s.writeToFounder(HEY);
    draw();
    if (fails) {
      end();
      await finding;
    }
    // Untouched, the greeting names the founder, so it doesn't go along either.
    await pick("Ada Park");
    expect(draw().querySelector("textarea")!.value).toBe("");
    app.call.mockImplementationOnce(() => new Promise(() => {}));
    void s.writeToFounder(HEY);
    draw().querySelector("textarea")!.value = "secret for the founder";
    await pick("Ada Park");
    expect(draw().querySelector("h3")!.textContent).toBe("Ada Park");
    expect(draw().querySelector("textarea")!.value).toBe("");
    await pick("DROdio");
    expect(draw().querySelector("textarea")!.value).toBe("secret for the founder");
  });

  it("words typed to someone in a project are shown to no other account", async () => {
    const { s, pick } = await load();
    const { dmPanel } = await import("./dmPanel");
    await s.writeToFounder(HEY);
    await pick("Sam Ortiz · Demo");
    const box = () => dmPanel(app.state.projects[0] as never)!.querySelector("textarea")!;
    expect(box().value).toBe("");
    box().value = "early";
    who.id = "user_bo";
    expect(box().value).toBe("");
    who.id = "user_me";
    expect(box().value).toBe("early");
  });

  it("words typed before the sign-in is known are back once it is, in a conversation closed meanwhile", async () => {
    who.id = null;
    const { s, draw } = await load();
    s.setSupportAccount(() => who.id);
    const { openDm, closeDm } = await import("../dm");
    openDm("p", "user_sam");
    draw().querySelector("textarea")!.value = "early";
    closeDm();
    who.id = "user_me";
    openDm("p", "user_sam");
    expect(draw().querySelector("textarea")!.value).toBe("early");
  });

  it("words typed before the sign-in is known are the first account's alone, though it never opens them", async () => {
    who.id = null;
    const { s, draw, pick } = await load();
    s.setSupportAccount(() => who.id);
    await s.writeToFounder(HEY);
    draw().querySelector("textarea")!.value = "for the founder";
    await pick("Sam Ortiz · Demo");
    draw().querySelector("textarea")!.value = "for Sam";
    const { openDm, closeDm } = await import("../dm");
    closeDm();
    for (const [id, words] of [["user_me", null], ["user_bo", ["", HEY]], ["user_me", ["for Sam", "for the founder"]]] as const) {
      who.id = id;
      draw();
      if (!words) continue;
      openDm("p", "user_sam");
      expect(draw().querySelector("textarea")!.value).toBe(words[0]);
      await s.writeToFounder(HEY);
      expect(draw().querySelector("textarea")!.value).toBe(words[1]);
      s.closeSupport();
      closeDm();
      draw();
    }
  });

  it("a send begun before the sign-in is known that fails after it goes back to that account alone", async () => {
    who.id = null;
    const { s, draw } = await load();
    s.setSupportAccount(() => who.id);
    const { openDm, closeDm } = await import("../dm");
    openDm("p", "user_sam");
    draw().querySelector("textarea")!.value = "Lunch?";
    let fail!: (e: unknown) => void;
    app.call.mockImplementationOnce(() => new Promise((_, no) => { fail = no; }));
    draw().querySelector<HTMLButtonElement>(".dm-send")!.click();
    closeDm();
    who.id = "user_me";
    draw();
    fail({ kind: "failed", message: "offline" });
    await settle();
    // Signed out, then someone else in.
    who.id = null;
    draw();
    for (const [id, words] of [["user_bo", ""], ["user_me", "Lunch?"]]) {
      who.id = id;
      draw();
      openDm("p", "user_sam");
      expect(draw().querySelector("textarea")!.value).toBe(words);
      closeDm();
    }
  });

  it("opens the founder's conversation when only a later page of messages can't be read", async () => {
    const { s, draw } = await load();
    let pages = 0;
    app.call.mockImplementation(async (cmd: string) => {
      if (cmd === "support_dm_team") return answers.support_dm_team;
      if (cmd !== "support_dm_list") return answers[cmd] ?? null;
      if (pages++) throw { kind: "failed", message: "offline" };
      return { ok: true, member: null, conversations: [], last: 1, next: 1 };
    });
    await s.writeToFounder(HEY);
    expect(pages).toBe(2);
    expect(chosen(draw())).toBe("DROdio");
  });

  it("says so, and writes to no one yet, when it can't tell whether this person is the founder", async () => {
    answers.support_dm_list = new Error("offline");
    const { s, draw } = await load();
    await s.writeToFounder(HEY);
    expect(chosen(draw())).toBe("Choose who to write to");
    expect(draw().querySelector<HTMLElement>(".dm-error")!.hidden).toBe(false);
    expect(draw().querySelector<HTMLButtonElement>(".support-dm-send")!.disabled).toBe(true);
  });

  it("words typed to a person while a message is on its way stay in the box", async () => {
    const { s, draw, pick } = await load();
    await s.writeToFounder(HEY);
    await pick("Sam Ortiz · Demo");
    let sent!: (v: unknown) => void;
    app.call.mockImplementationOnce(() => new Promise((ok) => { sent = ok; }));
    const box = draw().querySelector("textarea")!;
    box.value = "Lunch?";
    draw().querySelector<HTMLButtonElement>(".dm-send")!.click();
    box.value = "Or dinner?";
    sent(null);
    await settle();
    expect(draw().querySelector("textarea")!.value).toBe("Or dinner?");
  });

  it("what the founder types while the team is looked up goes along to their notes", async () => {
    answers.support_dm_list = { ok: true, member: "cs_1", conversations: [], last: 0, next: null };
    const { s, draw } = await load();
    let found!: (v: unknown) => void;
    app.call.mockImplementationOnce(() => new Promise((ok) => { found = ok; }));
    const finding = s.writeToFounder(HEY);
    draw().querySelector("textarea")!.value = "typed early";
    found(answers.support_dm_team);
    await finding;
    expect(chosen(draw())).toBe("Yourself");
    expect(draw().querySelector("textarea")!.value).toBe("typed early");
  });

  it("a send to the founder that fails after the panel closed says why once Send DM finds them again", async () => {
    const { s, draw } = await load();
    await s.writeToFounder(HEY);
    draw().querySelector("textarea")!.value = "the Board feels great";
    let fail!: (e: unknown) => void;
    app.call.mockImplementationOnce(() => new Promise((_, no) => { fail = no; }));
    draw().querySelector<HTMLButtonElement>(".support-dm-send")!.click();
    s.closeSupport();
    draw();
    fail({ kind: "account", message: "yoke.is is busy." });
    await settle();
    await s.writeToFounder(HEY);
    expect(draw().querySelector("textarea")!.value).toBe("the Board feels great");
    expect(draw().querySelector(".dm-error")!.textContent).toContain("busy");
  });

  it("words typed to the founder before the sign-in is known are back once it is, though the panel closed", async () => {
    let account: string | null = null;
    const { s, draw } = await load();
    s.setSupportAccount(() => account);
    await s.writeToFounder(HEY);
    draw().querySelector("textarea")!.value = "typed early";
    s.closeSupport();
    draw();
    account = "user_me";
    await s.writeToFounder(HEY);
    expect(draw().querySelector("textarea")!.value).toBe("typed early");
  });

  it("the founder's first Send DM after launch opens their notes, before their messages were ever read", async () => {
    answers.support_dm_list = { ok: true, member: "cs_1", conversations: [], last: 0, next: null };
    const { s, draw } = await load();
    await s.writeToFounder(HEY);
    expect(chosen(draw())).toBe("Yourself");
    expect(offered(draw())[0]).toEqual(["Yoke team", ["Ada Park"]]);
  });

  it.each([DRODIO, ADA])("removes only the former member when $name leaves while To is open", async (former) => {
    answers.support_dm_list = { ok: true, member: former.handle, conversations: [], last: 0, next: null };
    const { s, draw } = await load();
    await s.writeToFounder(HEY);
    const panel = draw();
    const list = panel.querySelector("select");
    const picked = chosen(panel);
    const box = panel.querySelector("textarea")!;
    box.value = "Keep these words";
    expect(offered(panel)[0]).toEqual(["Yoke team", [former === DRODIO ? ADA.name : DRODIO.name]]);

    answers.support_dm_list = { ok: true, member: null, conversations: [], last: 0, next: null };
    await s.refreshSupport();
    expect(s.supportMember()).toBeNull();
    expect(draw()).toBe(panel);
    expect(panel.querySelector("select")).toBe(list);
    expect(chosen(panel)).toBe(picked);
    expect(offered(panel)).toEqual([
      ["Yoke team", [former === DRODIO ? ADA.name : DRODIO.name]],
      ["People in your projects", ["Sam Ortiz · Demo"]],
      ["Only on this Mac", ["Yourself"]],
    ]);
    expect(box.value).toBe("Keep these words");
  });

  it.each([
    ["DROdio left", DRODIO, ADA, [null]], ["Ada left", ADA, DRODIO, [null]],
    ["DROdio left and came back", DRODIO, ADA, [null, "cs_3"]], ["Ada left and came back", ADA, DRODIO, [null, "cs_3"]],
  ])("a team lookup answered after %s doesn't offer their old entry", async (_, former, other, reads) => {
    const { s, draw, pick } = await load();
    const read = (member: string | null) => { answers.support_dm_list = { ok: true, member, conversations: [], last: 0, next: null }; return s.refreshSupport(); };
    await read(former.handle);
    await s.writeToFounder(HEY);
    for (const use of [true, false]) {
      let answer!: (v: unknown) => void;
      answers.support_dm_team = new Promise((ok) => { answer = ok; });
      const lookup = s.writeToFounder(HEY);
      if (use) await pick(other.name);
      if (use) draw().querySelector("textarea")!.value = "Keep these words";
      for (const member of reads) await read(member);
      answer({ ok: true, members: [DRODIO, ADA] });
      await lookup;
      expect(offered(draw())[0]).toEqual(["Yoke team", [other.name]]);
      if (use) expect([chosen(draw()), draw().querySelector("textarea")!.value]).toEqual([other.name, "Keep these words"]);
      else expect(s.supportOpen()?.to?.handle).not.toBe(former.handle);
    }
  });

  it("keeps the available team after a read for someone who was never a member", async () => {
    answers.support_dm_list = { ok: true, member: null, conversations: [], last: 0, next: null };
    const { s, draw } = await load();
    await s.writeToFounder(HEY);
    await s.refreshSupport();
    expect(offered(draw())[0]).toEqual(["Yoke team", [DRODIO.name, ADA.name]]);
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
    answers.support_dm_team = new Promise((r) => { found = r; });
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
    const joined = { room: "g", member: "user_me", host_id: "user_host", host: { name: "Mo" }, admitted: true, removed: false };
    app.state.joined = [joined];
    chat.turns = [{ author: { role: "guest", id: "user_kim", name: "Kim" } }, { author: { role: "guest", id: "user_me", name: "Me" } }, { author: { role: "guest", id: "user_kim", name: "Kim" } }];
    const { s, draw } = await load();
    const { dmLists } = await import("../dm");
    await s.writeToFounder(HEY);
    const people = () => offered(draw()).find(([l]) => l === "People in your projects")?.[1] as string[] | undefined;
    // Someone whose name this Mac doesn't know can't be told from another, so they aren't listed.
    dmLists.set("g", { me: "user_me", conversations: [{ with: "user_unnamed", unread: 0, last: { id: "0", from: "user_unnamed", to: "user_me", text: "hi", at: 1, delivered: true, when: 1 } }] });
    expect(people()).toEqual(["Kim · Theirs", "Mo · Theirs"]);
    // Still waiting, or taken out: the relay would refuse every message.
    for (const out of [{ admitted: false }, { removed: true }, { not_let_in: true }, { other_account: true }]) {
      app.state.joined = [{ ...joined, ...out }];
      expect(people(), JSON.stringify(out)).toBeUndefined();
    }
    app.state.joined = [{ ...joined, access: "viewer" }];
    expect(people()).toBeUndefined();
    dmLists.set("g", { me: "user_me", conversations: [{ with: "user_host", unread: 0, last: { id: "1", from: "user_host", to: "user_me", text: "hi", at: 1, delivered: true, when: 1 } }] });
    expect(people()).toEqual(["Mo · Theirs"]);
  });

  it("someone invited to a project writes from its Help to the people in it alone, not those of another or the Yoke team", async () => {
    const { draw } = await load();
    const { guestDm } = await import("./toRow");
    const [mine, theirs] = [{ id: "p", name: "Demo" }, { id: "g", name: "Theirs" }];
    app.state.projects = [mine, theirs];
    app.state.selected = "g";
    role.guest = ["g"];
    const joined = { room: "g", member: "user_me", host_id: "user_host", host: { name: "Mo" }, admitted: true, removed: false };
    app.state.joined = [joined];
    chat.turns = [{ author: { role: "guest", id: "user_kim", name: "Kim" } }];
    expect(guestDm(mine as never), "their own project's Help keeps the full list").toBeNull();
    guestDm(theirs as never)!();
    expect(chosen(draw())).toBe("Mo · Theirs");
    expect(offered(draw())).toEqual([["People in this project", ["Kim · Theirs", "Mo · Theirs"]]]);
    draw().querySelector("textarea")!.value = "Hi Mo";
    draw().querySelector<HTMLButtonElement>(".dm-send")!.click();
    await settle();
    expect(app.call).toHaveBeenCalledWith("dm_send", { id: "g", to: "user_host", text: "Hi Mo" });
    // Send DM from their own project's Help afterwards isn't held to the other one.
    const { writeToFounder } = await import("../supportDm");
    await writeToFounder(HEY);
    expect(offered(draw()).map(([l]) => l)).toEqual(["Yoke team", "People in your projects", "Only on this Mac"]);
    app.state.joined = [{ ...joined, access: "viewer" }];
    expect(guestDm(theirs as never), "a Viewer no one has written to").toBeNull();
  });

  it("someone in a group with them is offered and named by the name the host has now, never by an id", async () => {
    app.state.projects = [{ id: "g", name: "Theirs" }];
    app.state.selected = "g";
    role.guest = ["g"];
    const names = { user_me: "Me", user_kim: "Quiet Kim", user_lee: "Lee Park", user_x: "user_x", user_y: "Someone with no name", user_ana: "Someone with no name" };
    app.state.joined = [{ room: "g", member: "user_me", host_id: "user_host", host: { name: "Mo" }, admitted: true, removed: false, channels: { channels: [{ id: "general", name: "General", at: 0 }], placed: {}, names } }];
    // Lee wrote before taking a new name, and Ana while having one.
    chat.turns = [{ author: { role: "guest", id: "user_lee", name: "Lee" } }, { author: { role: "guest", id: "user_ana", name: "Ana" } }, { author: { role: "guest", id: "user_y", name: "Someone with no name" } }];
    const { s, draw, pick } = await load();
    await s.writeToFounder(HEY);
    expect(offered(draw()).find(([l]) => l === "People in your projects")?.[1]).toEqual(["Ana · Theirs", "Lee Park · Theirs", "Mo · Theirs", "Quiet Kim · Theirs"]);
    await pick("Quiet Kim · Theirs");
    expect(draw().querySelector("h3")!.textContent).toBe("Quiet Kim");
  });

  it("someone in several shared projects is offered each one's people by their own place in it", async () => {
    app.state.projects = [{ id: "g", name: "Theirs" }, { id: "k", name: "Hers" }];
    app.state.selected = "g";
    role.guest = ["g", "k"];
    const g = { room: "g", member: "me_g", host_id: "host_g", host: { name: "Mo" }, admitted: true, removed: false };
    const k = { room: "k", member: "me_k", host_id: "host_k", host: { name: "Kay" }, admitted: true, removed: false };
    app.state.joined = [g, k];
    const wrote = (id: string, name: string) => ({ author: { role: "guest", id, name } });
    chat.by = { g: [wrote("me_g", "Me"), wrote("kim", "Kim")], k: [wrote("me_k", "Me"), wrote("lee", "Lee"), wrote("ana", "Ana")] };
    const { s, draw } = await load();
    const { dmLists } = await import("../dm");
    const from = (who: string, me: string) => ({ me, conversations: [{ with: who, unread: 0, last: { id: who, from: who, to: me, text: "hi", at: 1, delivered: true, when: 1 } }] });
    // Someone who wrote to them in one project only, by a name its chat gives.
    chat.by.k.push({ author: { role: "host", id: "bo", name: "Bo" } });
    dmLists.set("k", from("bo", "me_k"));
    await s.writeToFounder(HEY);
    const people = () => offered(draw()).find(([l]) => l === "People in your projects")?.[1];
    expect(people()).toEqual(["Ana · Hers", "Bo · Hers", "Kay · Hers", "Kim · Theirs", "Lee · Hers", "Mo · Theirs"]);
    // Out of the first, or waiting in it, says nothing about the second; and the other way round.
    app.state.joined = [{ ...g, removed: true }, k];
    expect(people()).toEqual(["Ana · Hers", "Bo · Hers", "Kay · Hers", "Lee · Hers"]);
    app.state.joined = [g, { ...k, admitted: false }];
    expect(people()).toEqual(["Kim · Theirs", "Mo · Theirs"]);
    // A Viewer in one answers whoever wrote to them there, and writes to anyone in the other.
    app.state.joined = [g, { ...k, access: "viewer" }];
    expect(people()).toEqual(["Bo · Hers", "Kim · Theirs", "Mo · Theirs"]);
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
