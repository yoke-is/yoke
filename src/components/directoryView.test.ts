// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";

const membersFail = vi.hoisted(() => ({ on: false }));
const app = vi.hoisted(() => ({
  state: {
    role: "host",
    mode: { kind: "people" } as { kind: "people"; person?: string },
    selected: "p" as string | null,
    joined: [] as Record<string, unknown>[],
    projects: [{ id: "p", name: "Yoke", chief: "AD", kitchen: { host: "local", name: "p" } }, { id: "q", name: "Site", chief: "AS", kitchen: { host: "local", name: "q" } }],
    status: new Map<string, unknown>([["q", { agents: [{ name: "sous", role: "sous", state: "idle" }, { name: "moss", role: "eng", state: "idle", owner: { name: "Kim", user_id: "kim", this_mac: false } }] }], ["p", { agents: [{ name: "fern", role: "eng", state: "busy", active: "t-1", task: "yoke-9", owner: { name: "Ana", user_id: "ana", this_mac: false } }, { name: "sous", role: "sous", state: "idle" }, { name: "wren", role: "eng", state: "stopped" }, { name: "lark", role: "eng", state: "idle", blocked: "Claude stopped picking up tickets" }, { name: "kit", role: "eng", state: "idle", owner: { name: "mac-user", this_mac: true } }] }]]),
  },
  call: vi.fn(async (cmd: string, args?: { photo?: string; id?: string }) => {
    if (cmd === "host_name") return "DROdio";
    if (cmd === "guest_members" && membersFail.on) throw { message: "DROdio's Yoke didn't answer." };
    if (cmd === "guest_members") return [
      { id: "u1", name: "Sam", admitted: true, role: "owner" },
      { id: "kim", name: "Kim", admitted: true, role: "collaborator" },
      { id: "pat", name: "Pat", admitted: false, role: "viewer" },
    ];
    if (cmd === "room_view" && args?.id === "q") return { members: [{ id: "kim", name: "Kim", admitted: true, role: "collaborator" }] };
    if (cmd === "room_view") return { members: [
      { id: "ana", name: "Ana Lee", admitted: true, role: "owner", photo: "https://img.clerk.com/ana" },
      { id: "another", name: "Ana Lee", admitted: true, role: "viewer", photo: "https://img.clerk.com/another" },
    ] };
    if (cmd === "person_photo") return args?.photo?.endsWith("/another") ? "data:another" : "data:ana";
    if (cmd === "auth_photo") return "data:me";
    return null;
  }),
  render: vi.fn(),
  setMode: vi.fn(),
  selectedProject: () => app.state.projects.find((p) => p.id === app.state.selected),
  // As the app has it: your own inbox under People is the Inbox, outside a project you joined.
  inboxShown: () => { const m = app.state.mode as { kind: string; person?: string; inbox?: boolean }; return m.kind === "people" && !!m.inbox && m.person === "you" && !app.state.joined.length; },
}));
vi.mock("../app", () => app);
vi.mock("../availability", () => ({ availability: { value: { mode: "away" } } }));
vi.mock("../agents", () => ({ agents: { briefs: new Map(), aliases: {} } }));
vi.mock("../chat", () => ({ chat: { beadIds: new Map([["p", new Set(["yoke-9"])]]), beadClaims: new Map() }, beadTitle: (_p: string, id: string) => (id === "yoke-9" ? "Tidy the map" : undefined) }));
const checkIns = vi.hoisted(() => ({ read: undefined as unknown }));
vi.mock("../checkIns", () => ({ checkIns: () => checkIns.read }));
vi.mock("../signin", () => ({ signedInPerson: () => ({ user_id: "u1" }) }));
// A person's page shows their panel's sections (personPanel.test.ts covers what they hold).
const personDetails = vi.hoisted(() => vi.fn((_p: unknown, who: { name: string; role: string; id?: string }) => [Object.assign(document.createElement("p"), { className: "person-stub", textContent: `${who.role}:${who.id ?? ""}` })]));
vi.mock("./personPanel", () => ({ personDetails }));
const openAgent = vi.hoisted(() => vi.fn());
const openPerson = vi.hoisted(() => vi.fn());
const openPersonInbox = vi.hoisted(() => vi.fn());
vi.mock("./directoryOpen", () => ({ openAgent, openPerson, openPersonInbox }));
const inboxView = vi.hoisted(() => vi.fn(() => Object.assign(document.createElement("main"), { className: "form-view inbox", textContent: "The Inbox" })));
vi.mock("./inboxView", () => ({ inboxView }));
const shippingSection = vi.hoisted(() => vi.fn((_p: unknown, name: string) => { const s = document.createElement("section"); s.className = "ship-stats"; s.textContent = `Shipped by ${name}`; return s; }));
vi.mock("./shippingStats", () => ({ shippingSection }));

it("reads the selected project's room once, then lists each person with their roles, inbox and agents in a line; an agent row opens it", async () => {
  const { directoryView } = await import("./directoryView");
  directoryView();
  await vi.waitFor(() => expect(app.render).toHaveBeenCalled());
  const el = directoryView();
  const people = [...el.querySelectorAll("section.dir-person")];
  expect(people.map((s) => s.getAttribute("aria-label"))).toEqual(["DROdio", "Ana Lee", "Ana Lee"]);
  await vi.waitFor(() => expect([...directoryView().querySelectorAll("h2 .member-avatar")].map((a) => a.querySelector("img")?.getAttribute("src") ?? a.textContent)).toEqual(["data:me", "data:ana", "data:another"]));
  expect(people[0].textContent).toContain("Away");
  expect(people[0].querySelector(".dir-roles")!.textContent).toBe("Owner in Yoke: manages the project and approves what ships");
  expect(people[1].textContent).toContain("Admin in Yoke: invites people, sets the project's jobs and edits the Library");
  expect(people[2].textContent).toContain("Viewer in Yoke: can look, not act");
  // The list shows the person: an agent keeps its row only when it needs a person; the rest are a count
  // that opens their page.
  expect(people.map((s) => s.querySelector(".dir-agent-count")?.textContent)).toEqual(["3 more agents", "1 agent", "No agents"]);
  expect([...people[0].querySelectorAll(".dir-agent")].map((r) => [r.querySelector(".dir-agent-name")!.textContent, r.querySelector(".dir-status")!.textContent, r.querySelector(".dir-status")!.classList.contains("dir-needs")])).toEqual([["lark", "Not taking tickets", true]]);
  expect(people[1].querySelector(".dir-agent")).toBeNull();
  people[0].querySelector<HTMLButtonElement>(".dir-agent")!.click();
  expect(openAgent).toHaveBeenCalledWith("p", "lark");
  people[1].querySelector<HTMLButtonElement>(".dir-agent-count")!.click();
  expect(openPerson).toHaveBeenLastCalledWith("p", "id:ana");
  expect(app.call.mock.calls.filter(([c]) => c === "room_view")).toHaveLength(1);
  // Each person has an inbox.
  expect(people.map((s) => s.querySelector(".dir-inbox")?.getAttribute("title") ?? null)).toEqual(["Open your inbox", "Open Ana Lee's inbox", "Open Ana Lee's inbox"]);
  people[2].querySelector<HTMLButtonElement>(".dir-inbox")!.click();
  expect(openPersonInbox).toHaveBeenLastCalledWith("p", "id:another");
  // Every agent is on the person's page.
  try {
    app.state.mode = { kind: "people", person: "you" };
    const page = directoryView();
    // The Concierge goes by its project's name for it, and opens by its runtime name.
    page.querySelector<HTMLButtonElement>(".dir-agent")!.click();
    expect(openAgent).toHaveBeenLastCalledWith("p", "sous");
    // Only idle reads as Free; a stopped agent says so, and one needing a person stands out.
    const rows = [...page.querySelectorAll(".dir-agent")].map((r) => [r.querySelector(".dir-agent-name")!.textContent, r.querySelector(".dir-does")!.textContent, r.querySelector(".dir-status")!.textContent, r.querySelector(".dir-status")!.classList.contains("dir-needs")]);
    expect(rows).toEqual([["AD", "Concierge", "Free", false], ["wren", "eng", "Stopped", false], ["lark", "eng", "Not taking tickets", true], ["kit", "eng", "Free", false]]);
    app.state.mode = { kind: "people", person: "id:ana" };
    const fern = directoryView().querySelector<HTMLButtonElement>(".dir-agent")!;
    expect(fern.textContent).toContain("Working");
    expect(fern.textContent).toContain("Yoke: Tidy the map");
  } finally { app.state.mode = { kind: "people" }; }
});

it("lists only the selected project's people, their role there and their agents in it", async () => {
  const { directoryView } = await import("./directoryView");
  app.state.selected = "q";
  try {
    // Kim's card shows from her agent at once; her role there once Site's room is read.
    await vi.waitFor(() => expect(directoryView().querySelector('section[aria-label="Kim"] .dir-roles')).not.toBeNull());
    const el = directoryView();
    expect(el.getAttribute("aria-label")).toBe("People in Site");
    expect([...el.querySelectorAll("section.dir-person")].map((s) => s.getAttribute("aria-label"))).toEqual(["DROdio", "Kim"]);
    expect([...el.querySelectorAll(".dir-roles li")].map((r) => r.textContent)).toEqual([
      "Owner in Site: manages the project and approves what ships",
      "Collaborator in Site: messages the agents and adds to the Library",
    ]);
    expect([...el.querySelectorAll(".dir-agent-count")].map((n) => n.textContent)).toEqual(["1 agent", "1 agent"]);
    expect(el.textContent).not.toContain("Yoke");
    expect(el.textContent).not.toContain("Ana Lee");
  } finally { app.state.selected = "p"; }
});

it("says a joined project's people are the owner's to list, and asks to add a project when there is none", async () => {
  const { directoryView } = await import("./directoryView");
  try {
    app.state.joined = [{ room: "q" }];
    app.state.selected = "q";
    const joined = directoryView();
    expect(joined.getAttribute("aria-label")).toBe("People in Site");
    expect(joined.querySelector("section.dir-person")).toBeNull();
    expect(joined.textContent).toBe("You can't see who's in Site here.");
    app.state.joined = [];
    app.state.selected = null;
    const none = directoryView();
    expect(none.querySelector("section.dir-person")).toBeNull();
    expect(none.textContent).toBe("Add a project to see who's in it.");
  } finally {
    app.state.joined = [];
    app.state.selected = "p";
  }
});

it("lists an admitted Owner's joined project from the host's member list: the host first, then the room, with the viewer as you", async () => {
  const { directoryView } = await import("./directoryView");
  try {
    app.state.joined = [{ room: "q", member: "u1", access: "owner", admitted: true, removed: false, host: { name: "DROdio", photo: null }, host_id: "host-id" }];
    app.state.selected = "q";
    await vi.waitFor(() => expect(directoryView().querySelectorAll("section.dir-person")).toHaveLength(3));
    const el = directoryView();
    expect(el.getAttribute("aria-label")).toBe("People in Site");
    expect([...el.querySelectorAll("section.dir-person")].map((s) => s.getAttribute("aria-label"))).toEqual(["DROdio", "Kim", "Sam"]);
    expect([...el.querySelectorAll(".dir-roles li")].map((r) => r.textContent)).toEqual([
      "Owner in Site: manages the project and approves what ships",
      "Collaborator in Site: messages the agents and adds to the Library",
      "Admin in Site: invites people, sets the project's jobs and edits the Library",
    ]);
    expect(el.querySelector('section[aria-label="Sam"] h2')!.textContent).toContain("(you)");
    expect(el.querySelector('section[aria-label="DROdio"] h2')!.textContent).not.toContain("(you)");
    // The Concierge, with no owner recorded, runs on the host's Mac; Kim's agent is hers.
    expect(el.querySelector('section[aria-label="DROdio"] .dir-agent-count')!.textContent).toBe("1 agent");
    expect(el.querySelector('section[aria-label="Kim"] .dir-agent-count')!.textContent).toBe("1 agent");
    app.state.mode = { kind: "people", person: "id:kim" };
    expect([...directoryView().querySelectorAll(".dir-agent-name")].map((n) => n.textContent)).toEqual(["moss"]);
    app.state.mode = { kind: "people" };
    expect(app.call).toHaveBeenCalledWith("guest_members", { id: "q", act: "list" });
  } finally {
    app.state.joined = [];
    app.state.selected = "p";
  }
});

it("says when the host's app couldn't list the people, and asks again on Try again", async () => {
  const { directoryView, leaveDirectory } = await import("./directoryView");
  leaveDirectory();
  membersFail.on = true;
  try {
    app.state.joined = [{ room: "q", member: "u1", access: "owner", admitted: true, removed: false, host: { name: "DROdio", photo: null }, host_id: "host-id" }];
    app.state.selected = "q";
    await vi.waitFor(() => expect(directoryView().querySelector(".dir-failed")).not.toBeNull());
    // A person's page says it too, rather than reading for ever.
    app.state.mode = { kind: "people", person: "id:ana" };
    expect(directoryView().querySelector(".dir-failed")).not.toBeNull();
    expect(directoryView().textContent).not.toContain("Reading who's in this project");
    app.state.mode = { kind: "people" };
    const note = directoryView().querySelector<HTMLElement>(".dir-failed")!;
    expect(note.textContent).toBe("Couldn't ask DROdio's Yoke who's here: DROdio's Yoke didn't answer. Try again");
    membersFail.on = false;
    note.querySelector("button")!.click();
    await vi.waitFor(() => expect(directoryView().querySelector('section[aria-label="Sam"]')).not.toBeNull());
    expect(directoryView().querySelector(".dir-failed")).toBeNull();
  } finally {
    membersFail.on = false;
    app.state.mode = { kind: "people" };
    app.state.joined = [];
    app.state.selected = "p";
  }
});

it("opens a person's page from their name, and shows that person alone with what they shipped", async () => {
  const { directoryView, shownPerson } = await import("./directoryView");
  await vi.waitFor(() => expect(directoryView().querySelectorAll("section.dir-person")).toHaveLength(3));
  const names = [...directoryView().querySelectorAll<HTMLButtonElement>(".dir-person-name")];
  expect(names.map((n) => n.textContent)).toEqual(["DROdio", "Ana Lee", "Ana Lee"]);
  // Two people share a name: each name opens its own person's page.
  names[2].click();
  expect(openPerson).toHaveBeenLastCalledWith("p", "id:another");
  expect(shownPerson()).toBeNull();
  try {
    app.state.mode = { kind: "people", person: "id:another" };
    const page = directoryView();
    expect(page.getAttribute("aria-label")).toBe("Ana Lee in Yoke");
    expect(page.querySelectorAll("section.dir-person")).toHaveLength(1);
    expect(page.querySelector(".dir-person-name")).toBeNull();
    expect(page.querySelector(".dir-roles")!.textContent).toBe("Viewer in Yoke: can look, not act");
    // Two people are named Ana Lee, and shipped work is counted by name: neither page shows both's.
    expect(page.querySelector(".ship-stats")).toBeNull();
    expect(page.querySelector(".dir-shared-name")!.textContent).toBe("More than one person here is named Ana Lee, and shipped work is counted by name, so it isn't shown for either.");
    expect(shownPerson()).toBe("Ana Lee");
    // The same sections as their side panel, for the member this page is about.
    expect(page.querySelector(".person-details .person-stub")!.textContent).toBe("guest:another");

    app.state.mode = { kind: "people", person: "you" };
    const mine = directoryView();
    expect(mine.getAttribute("aria-label")).toBe("DROdio in Yoke");
    expect(mine.textContent).toContain("Away");
    expect(mine.querySelector(".dir-agent")!.textContent).toContain("Concierge");
    // The graph comes right after their name, above their roles and agents.
    expect([...mine.querySelector(".dir-person")!.children].map((c) => c.className || c.tagName)).toEqual(["H2", "ship-stats", "dir-roles", "dir-agents", "dir-links"]);
    expect(mine.querySelector(".ship-stats")!.textContent).toBe("Shipped by DROdio");
    expect(shippingSection).toHaveBeenLastCalledWith(expect.objectContaining({ id: "p" }), "DROdio");
    expect(mine.querySelector(".person-stub")!.textContent).toBe("host:");

    // Someone who has left the room: say so, and go back to everyone.
    app.state.mode = { kind: "people", person: "id:gone" };
    const gone = directoryView();
    expect(gone.textContent).toContain("This person isn't in Yoke now.");
    expect(shownPerson()).toBeNull();
    gone.querySelector<HTMLButtonElement>("button")!.click();
    expect(app.setMode).toHaveBeenLastCalledWith({ kind: "people" });
  } finally {
    app.state.mode = { kind: "people" };
  }
});

it("opens a person's inbox: the Inbox itself for you, and what waits for anyone else", async () => {
  const { directoryView, shownPerson } = await import("./directoryView");
  await vi.waitFor(() => expect(directoryView().querySelectorAll("section.dir-person")).toHaveLength(3));
  try {
    app.state.mode = { kind: "people", person: "you", inbox: true } as typeof app.state.mode;
    expect(directoryView().textContent).toBe("The Inbox");
    expect(shownPerson()).toBe("DROdio");

    app.state.mode = { kind: "people", person: "id:ana", inbox: true } as typeof app.state.mode;
    const ana = directoryView();
    expect(ana.getAttribute("aria-label")).toBe("Ana Lee's inbox in Yoke");
    expect(ana.querySelector(".person-details .person-stub")!.textContent).toBe("guest:ana");
    // The inbox, not their page: no agents and no shipping.
    expect(ana.querySelector(".dir-agent")).toBeNull();
    expect(ana.querySelector(".ship-stats")).toBeNull();
    expect(shownPerson()).toBe("Ana Lee");

    // Their page links to it too.
    app.state.mode = { kind: "people", person: "id:ana" };
    directoryView().querySelector<HTMLButtonElement>(".dir-inbox")!.click();
    expect(openPersonInbox).toHaveBeenLastCalledWith("p", "id:ana");
  } finally {
    app.state.mode = { kind: "people" };
  }
});

it("shows an invited Owner the agents of the owner's Mac account as that Mac's, with no inbox or page of shipping", async () => {
  const { directoryView, leaveDirectory } = await import("./directoryView");
  leaveDirectory();
  const kept = app.state.status.get("q");
  try {
    app.state.joined = [{ room: "q", member: "u1", access: "owner", admitted: true, removed: false, host: { name: "DROdio", photo: null }, host_id: "host-id" }];
    app.state.selected = "q";
    app.state.status.set("q", { agents: [{ name: "kit", role: "eng", state: "idle", owner: { name: "mac-user", this_mac: true } }] });
    await vi.waitFor(() => expect(directoryView().querySelector('section[aria-label="Sam"]')).not.toBeNull());
    const card = directoryView().querySelector('section[aria-label="mac-user"]')!;
    expect(card.querySelector("h2")!.textContent).toBe("Mmac-user (account on DROdio's Mac)");
    expect(card.textContent).toContain("Agents added on DROdio's Mac before anyone signed in to Yoke on it.");
    expect(card.querySelector(".dir-inbox")).toBeNull();
    // No one makes it Accountable, and nothing in the chat is its own.
    shippingSection.mockClear();
    card.querySelector<HTMLButtonElement>(".dir-person-name")!.click();
    app.state.mode = { kind: "people", person: openPerson.mock.lastCall![1] };
    const page = directoryView();
    expect(page.getAttribute("aria-label")).toBe("mac-user in Site");
    expect(page.querySelector(".person-details")).toBeNull();
    expect(shippingSection).not.toHaveBeenCalled();
  } finally {
    app.state.status.set("q", kept);
    app.state.mode = { kind: "people" };
    app.state.joined = [];
    app.state.selected = "p";
    leaveDirectory();
  }
});

it("shows an invited Owner the host's own agents under the host: the room sends an owner's name, never their account", async () => {
  const { directoryView, leaveDirectory } = await import("./directoryView");
  leaveDirectory();
  const kept = app.state.status.get("q");
  try {
    app.state.selected = "q";
    // As `shared_agents` in src-tauri/src/room.rs sends it.
    app.state.status.set("q", { agents: [{ name: "fern", role: "eng", state: "idle", owner: { name: "DROdio", this_mac: false } }] });
    for (const host_id of [null, "host-id"]) {
      app.state.joined = [{ room: "q", member: "u1", access: "owner", admitted: true, removed: false, host: { name: "DROdio", photo: null }, host_id }];
      await vi.waitFor(() => expect(directoryView().querySelector('section[aria-label="Sam"]')).not.toBeNull());
      expect([...directoryView().querySelectorAll('section[aria-label="DROdio"] .dir-agent-count')].map((n) => n.textContent)).toEqual(["1 agent"]);
    }
  } finally {
    app.state.status.set("q", kept);
    app.state.joined = [];
    app.state.selected = "p";
    leaveDirectory();
  }
});

it("lists who waits to be let in above everyone else, and reads the people again once they are in", async () => {
  const { directoryView, leaveDirectory } = await import("./directoryView");
  const { waitingToJoin } = await import("../room");
  leaveDirectory();
  const answers = app.call.getMockImplementation()!;
  let admitted = false;
  app.call.mockImplementation(async (cmd: string, args?: { photo?: string; id?: string }) => {
    const members = [{ id: "ana", name: "Ana Lee", admitted: true, role: "owner" }, { id: "wren", name: "Wren Ito", admitted, role: "collaborator" }];
    if (cmd === "room_act") admitted = true;
    if (cmd === "room_view" || cmd === "room_act") return { online: true, held: [], members: members.map((m) => ({ ...m, admitted: m.admitted || admitted })) } as never;
    return answers(cmd, args);
  });
  Object.assign(app.state, { relayUp: true, mode: { kind: "people" }, selected: "p", joined: [] });
  try {
    const p = app.state.projects[0] as never;
    await vi.waitFor(() => expect(waitingToJoin(p)).toHaveLength(1));
    await vi.waitFor(() => expect([...directoryView().querySelectorAll("section")].map((x) => x.getAttribute("aria-label")).slice(0, 3)).toEqual(["Waiting to be let in", "DROdio", "Ana Lee"]));
    const el = directoryView();
    expect(el.querySelector("section")!.textContent).toContain("Wren Ito Collaborator");
    [...el.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === "Let Wren Ito in")!.click();
    await vi.waitFor(() => {
      const names = [...directoryView().querySelectorAll("section")].map((s) => s.getAttribute("aria-label"));
      expect(names).toContain("Wren Ito");
      expect(names).not.toContain("Waiting to be let in");
    });
  } finally {
    app.call.mockImplementation(answers);
    leaveDirectory();
  }
});

it("says when each other member checked in, by account, and that it isn't known otherwise", async () => {
  const { directoryView, leaveDirectory } = await import("./directoryView");
  const said = () => [...directoryView().querySelectorAll("section.dir-person")].map((s) => s.querySelector(".dir-checked-in")?.textContent ?? null);
  try {
    await vi.waitFor(() => expect(directoryView().querySelectorAll("section.dir-person")).toHaveLength(3));
    // Nothing before the first answer; never a line for you, who have Here or Away.
    expect(said()).toEqual([null, null, null]);
    checkIns.read = { ages: { host: 0, people: { another: 130 } }, at: Date.now() };
    expect(said()).toEqual([null, "No recent check-in known", "Checked in 2 min ago"]);
    const lines = [...directoryView().querySelectorAll<HTMLElement>(".dir-checked-in")];
    expect(lines.map((l) => l.classList.contains("recent"))).toEqual([false, true]);
    expect(lines[1].title).toBe("When Ana Lee last used Yoke with this project open on a Mac or the web, if that was in the last hour. It doesn't mean they read a message or are free.");
    checkIns.read = null;
    expect(said()).toEqual([null, "No recent check-in known", "No recent check-in known"]);
    // An Owner's window has the host's too, and none for itself.
    app.state.joined = [{ room: "q", member: "u1", access: "owner", admitted: true, removed: false, host: { name: "DROdio", photo: null }, host_id: "host-id" }];
    app.state.selected = "q";
    checkIns.read = { ages: { host: 10, people: { u1: 0 } }, at: Date.now() };
    await vi.waitFor(() => expect(said()).toEqual(["Checked in just now", "No recent check-in known", null]));
  } finally {
    checkIns.read = undefined;
    app.state.joined = [];
    app.state.selected = "p";
    leaveDirectory();
  }
});
