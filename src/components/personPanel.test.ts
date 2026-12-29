// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ render: vi.fn(), setMode: vi.fn(), state: { role: "host", joined: [] as unknown[], projects: [] as unknown[], mode: { kind: "view" } as { kind: string } } }));
vi.mock("../app", () => app);
const room = vi.hoisted(() => ({ members: [{ id: "g1", name: "Mark Ku", admitted: true, role: "collaborator" }] as unknown, shared: true }));
vi.mock("../room", () => ({ roomMembers: () => room.members, isShared: () => room.shared }));
const dm = vi.hoisted(() => ({ lists: new Map<string, unknown>(), openDm: vi.fn() }));
vi.mock("../dm", () => ({ dmLists: dm.lists, openDm: dm.openDm }));
const role = vi.hoisted(() => ({ guest: false }));
vi.mock("../role", async () => {
  const { ownerWords } = await import("../ownerWords");
  const joinedIn = (id: string) => (app.state.joined as { room: string; host: { name: string } }[]).find((v) => v.room === id);
  const callOwner = (text: string, id: string) => (role.guest ? ownerWords(text, joinedIn(id)?.host.name) : text);
  return { admittedOwner: () => null, joinedIn, isGuestIn: () => role.guest, featuresIn: () => ({ library: true }), callOwner };
});
const chat = vi.hoisted(() => ({ events: [] as unknown[], turns: [] as unknown[] }));
vi.mock("../chat", () => ({ chat: { threads: { get: () => chat.events } }, threadTurns: () => chat.turns, writableAgents: () => new Set(["ap"]), beadPriority: () => null }));
const known = vi.hoisted(() => ({ list: [] as unknown[] }));
const jump = vi.hoisted(() => ({ showInChat: vi.fn(), showAnswerInChat: vi.fn() }));
vi.mock("./chatView", () => ({ ...jump, knownMentions: () => known.list }));
const hands = vi.hoisted(() => ({ rows: [] as HTMLElement[] }));
vi.mock("./hands", () => ({ handsIn: () => hands.rows, handsTaskIds: () => new Set(["t2"]) }));
const library = vi.hoisted(() => ({ items: [] as unknown, fresh: [] as boolean[] }));
vi.mock("./libraryView", async () => {
  const { h } = await import("../dom");
  return { libraryItemsIn: (_p: unknown, fresh?: boolean) => (library.fresh.push(!!fresh), library.items), libraryTile: (_p: unknown, i: { id: string; title: string }) => h("button", { class: "lib-tile", "data-item": i.id }, i.title) };
});
vi.mock("./beadChip", async () => {
  const { h } = await import("../dom");
  return { beadChip: (id: string) => h("span", { class: "bead-chip" }, id) };
});
vi.mock("./needsYouTasks", () => ({ needsYouTasks: () => ["t1", "t2"] }));

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" } };
const mark = { id: "g1", name: "Mark Ku", role: "guest" as const };
const host = { name: "DROdio", role: "host" as const };
const sent = (id: string, at: number, author: unknown, text = id) => ({ id, at, text, to: "p", label: "AP", replies: [], answered: false, author });

beforeEach(() => {
  // A fresh module each test: which sections are open is kept in it.
  vi.resetModules();
  role.guest = false;
  library.fresh = [];
  known.list = [{ handle: "Mark", label: "Mark Ku", project: "p", person: { name: "Mark Ku" } }];
  chat.events = [];
  chat.turns = [];
  library.items = [];
  hands.rows = [];
  app.state.mode = { kind: "view" };
  vi.clearAllMocks();
});

describe("person panel", () => {
  it("lists from the top what needs them, what only they can do, their messages, their Library items and Message", async () => {
    const { personDetails } = await import("./personPanel");
    chat.turns = [sent("m1", 1, mark, "Can we ship the onboarding?"), sent("m2", 2, host), sent("m3", 3, mark, "Here's the new copy")];
    library.items = [
      { id: "i1", title: "Onboarding.png", added_by: "Mark Ku", added_at: 1 },
      { id: "i2", title: "Not his", added_by: "AD", added_at: 2 },
    ];
    const els = personDetails(p as never, mark);
    expect(els.map((el) => el.className)).toEqual(["person-section person-needs", "person-section person-only", "person-section person-messages", "person-section person-library", "btn primary person-message"]);
    const [needs, only, messages, items, message] = els as [HTMLDetailsElement, HTMLDetailsElement, HTMLElement, HTMLElement, HTMLButtonElement];
    expect(needs.tagName).toBe("DETAILS");
    expect(needs.open).toBe(true);
    expect(only.open).toBe(false);
    expect(needs.querySelector("summary")!.textContent).toBe("Needs Mark Ku");
    expect(only.querySelector("summary")!.textContent).toBe("Only Mark Ku can do");
    // Newest first; each opens its message in the chat.
    const rows = [...messages.querySelectorAll<HTMLButtonElement>(".person-row")];
    expect(rows.map((r) => r.textContent?.replace(/^.*ago/, ""))).toEqual(["Here's the new copy", "Can we ship the onboarding?"]);
    rows[1].click();
    expect(jump.showInChat).toHaveBeenCalledWith("p", "m1");
    expect([...items.querySelectorAll(".lib-tile")].map((t) => t.textContent)).toEqual(["Onboarding.png"]);
    expect(message.textContent).toBe("Message Mark");
    message.click();
    expect(dm.openDm).toHaveBeenCalledWith("p", "g1");
  });

  it("marks the messages and questions only the host sees", async () => {
    const { personDetails } = await import("./personPanel");
    const { NEEDS_ANSWER_MARKER } = await import("../thread");
    const event = (id: string, at: number, text: string) => ({ type: "sent", id, at, text, to: "p", label: "AP" });
    const ask = (id: string, at: number) => ({ type: "reply", id, at, file: `${id}.md`, seq: null, is_final: true, text: `${NEEDS_ANSWER_MARKER}\nWhich day?` });
    chat.events = [event("m1", 1, "Ship it"), event("i1", 2, '<!-- yoke:imessage {"chat":"c","message":"m"} Private. -->\nBook it'), ask("m1", 3), ask("i1", 4)];
    chat.turns = [sent("m1", 1, host), sent("i1", 2, host)];
    const [needs, , messages] = personDetails(p as never, host, true) as HTMLElement[];
    const marks = (el: HTMLElement) => [...el.querySelectorAll<HTMLElement>("li")].filter((li) => li.querySelector(".person-row")).map((li) => "hostOnly" in li.dataset);
    expect(marks(messages)).toEqual([true, false]);
    expect(marks(needs).sort()).toEqual([false, true]);
  });

  it("opens Message's conversation beside the project when it was pressed on their People page", async () => {
    const { personDetails } = await import("./personPanel");
    app.state.mode = { kind: "people" };
    personDetails(p as never, mark).at(-1)!.click();
    expect(app.setMode).toHaveBeenCalledWith({ kind: "view" });
    expect(dm.openDm).toHaveBeenCalledWith("p", "g1");
  });

  it("keeps a section opened or closed by the person across redraws", async () => {
    const { personDetails } = await import("./personPanel");
    const [needs, only] = personDetails(p as never, mark) as HTMLDetailsElement[];
    needs.open = false;
    needs.dispatchEvent(new Event("toggle"));
    only.open = true;
    only.dispatchEvent(new Event("toggle"));
    const [again, onlyAgain] = personDetails(p as never, mark) as HTMLDetailsElement[];
    expect(again.open).toBe(false);
    expect(onlyAgain.open).toBe(true);
  });

  it("keeps each press on Needs and Only they can do when a redraw comes before the browser's toggle", async () => {
    const { personDetails } = await import("./personPanel");
    const draw = () => document.body.replaceChildren(...personDetails(p as never, mark));
    const isOpen = (kind: string) => document.querySelector<HTMLDetailsElement>(`.person-${kind}`)!.open;
    const press = (kind: string) => { document.querySelector<HTMLElement>(`.person-${kind} > summary`)!.click(); draw(); };
    // Browsers send toggle in a later task than the click, by when the redraw has replaced the fold.
    const late = (e: Event) => e.stopImmediatePropagation();
    document.addEventListener("toggle", late, true);
    try {
      draw();
      press("needs");
      expect([isOpen("needs"), isOpen("only")]).toEqual([false, false]);
      press("only");
      expect([isOpen("needs"), isOpen("only")]).toEqual([false, true]);
      press("needs");
      expect([isOpen("needs"), isOpen("only")]).toEqual([true, true]);
      press("only");
      expect([isOpen("needs"), isOpen("only")]).toEqual([true, false]);
    } finally { document.removeEventListener("toggle", late, true); document.body.replaceChildren(); }
  });

  it("under Needs, lists the questions waiting on their answer, each opening it in the chat", async () => {
    const { personDetails } = await import("./personPanel");
    const { NEEDS_ANSWER_MARKER } = await import("../thread");
    chat.events = [
      { type: "sent", id: "m1", at: 1, text: "Plan it", to: "p", label: "AP", cook: "ap", author: mark },
      { type: "reply", id: "m1", at: 2, file: "m1.md", is_final: true, seq: null, text: `Which plan?\n${NEEDS_ANSWER_MARKER}` },
    ];
    chat.turns = [sent("m1", 1, mark)];
    const needs = personDetails(p as never, mark)[0];
    const row = needs.querySelector<HTMLButtonElement>(".person-row")!;
    expect(row.textContent).toBe("APWhich plan?");
    expect(needs.querySelector(".person-count")?.textContent).toBe("1");
    row.click();
    expect(jump.showAnswerInChat).toHaveBeenCalledWith(expect.objectContaining({ project: "p", key: "m1", at: 2 }));
  });

  it("under Needs, leaves out a question to someone else of the same name", async () => {
    const { personDetails } = await import("./personPanel");
    const { NEEDS_ANSWER_MARKER } = await import("../thread");
    role.guest = true;
    known.list = [
      { handle: "Mark-Ku", label: "Mark Ku", project: "p", person: { id: "h1", name: "Mark Ku", host: true } },
      { handle: "Mark-Ku-2", label: "Mark Ku", project: "p", person: { id: "g1", name: "Mark Ku" } },
      { handle: "Mark-Ku-3", label: "Mark Ku", project: "p", person: { id: "g2", name: "Mark Ku" } },
    ];
    const lee = { id: "g9", name: "Lee", role: "guest" as const };
    const asked = (handle: string) => {
      chat.events = [
        { type: "sent", id: "m1", at: 1, text: "Plan it", to: "p", label: "AP", cook: "ap", author: lee },
        { type: "reply", id: "m1", at: 2, file: "m1.md", is_final: true, seq: null, text: `@${handle} which plan?\n${NEEDS_ANSWER_MARKER}` },
      ];
      return [{ name: "Mark Ku", role: "host" as const }, mark, { ...mark, id: "g2" }].map((who) => personDetails(p as never, who)[0].querySelectorAll(".person-row").length);
    };
    expect(asked("Mark-Ku")).toEqual([1, 0, 0]);
    expect(asked("Mark-Ku-2")).toEqual([0, 1, 0]);
    expect(asked("Mark-Ku-3")).toEqual([0, 0, 1]);
  });

  it("for the person at this Mac, says Needs you and Only you can do, with their needs-you tasks and checklist, and no Message", async () => {
    const { personDetails } = await import("./personPanel");
    const { h } = await import("../dom");
    // A checklist item and an agent's on-screen choice both count; a choice that closed doesn't.
    hands.rows = [h("ul", { class: "hands-list" }, h("li", {}, "Sign in to Apple")), h("div", { class: "hands-live" }, h("section", { class: "agent-prompt closed" }, "Overwrite it?"), h("section", { class: "agent-prompt" }, "Allow fern to run tests?"))];
    const els = personDetails(p as never, host);
    const [needs, only] = els;
    expect(needs.querySelector("summary")!.textContent).toBe("Needs you1");
    // t2 is a checklist item, so it's listed under Only you can do, not again here.
    expect([...needs.querySelectorAll(".bead-chip")].map((c) => c.textContent)).toEqual(["t1"]);
    expect(only.querySelector("summary")!.textContent).toBe("Only you can do2");
    expect(only.textContent).toContain("Sign in to Apple");
    expect(els.some((el) => el.classList.contains("person-message"))).toBe(false);
  });

  it("calls the owner by name to an invited person, once it is known", async () => {
    const { personDetails } = await import("./personPanel");
    role.guest = true;
    app.state.joined = [{ room: "other", member: "me", host: { name: "Kim" } }, { room: "p", member: "me", host: { name: "DROdio" } }];
    try {
      expect(personDetails(p as never, mark)[1].textContent).toContain("Nothing only Mark Ku can do. Yoke keeps that list for DROdio.");
    } finally {
      role.guest = false;
      app.state.joined = [];
    }
  });

  it("says plainly when nothing needs them, they wrote nothing, or added nothing", async () => {
    const { personDetails } = await import("./personPanel");
    const [needs, only, messages, items] = personDetails(p as never, mark);
    expect(needs.textContent).toContain("Nothing needs Mark Ku right now.");
    expect(only.textContent).toContain("Nothing only Mark Ku can do. Yoke keeps that list for the project owner.");
    expect(messages.textContent).toContain("Mark Ku hasn't written in this project's chat.");
    expect(items.textContent).toContain("Mark Ku hasn't added anything to the Library.");
    library.items = "loading";
    expect(personDetails(p as never, mark)[3].textContent).toContain("Reading the Library…");
    // An invited person's Yoke reads the Library only while it is open.
    library.items = "unread";
    expect(personDetails(p as never, mark)[3].textContent).toContain("Open the Library to see what Mark Ku added.");
    // There a list read earlier may be out of date, and says so.
    role.guest = true;
    app.state.joined = [{ room: "p", member: "me", host: { name: "DROdio" } }];
    library.items = [{ id: "i1", title: "Onboarding.png", added_by: "Mark Ku", added_at: 1 }];
    expect(personDetails(p as never, mark)[3].textContent).toContain("As of when you last opened the Library.");
    role.guest = false;
    app.state.joined = [];
    library.items = "disk full";
    expect(personDetails(p as never, mark)[3].textContent).toContain("Couldn't read the Library: disk full");
  });

  it("opens beside the project from the pill, titled with their name, and closes on its X", async () => {
    const { personPanel, togglePersonPanel } = await import("./personPanel");
    expect(personPanel(p as never)).toBeNull();
    togglePersonPanel(p as never, mark);
    const panel = personPanel(p as never)!;
    expect(panel.querySelector(".side-panel-head h3")!.textContent).toBe("Mark Ku");
    expect(panel.querySelector(".person-head")!.textContent).toBe("MKCollaborator");
    // A redraw keeps the same panel, so its scroll stays put; only opening it reads the Library again.
    expect(personPanel(p as never)).toBe(panel);
    expect(library.fresh).toEqual([true, false]);
    panel.querySelector<HTMLButtonElement>(".side-panel-close")!.click();
    expect(personPanel(p as never)).toBeNull();
  });
});
