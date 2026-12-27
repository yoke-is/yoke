// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({
  state: { role: "host", projects: [] as unknown[], joined: [] as unknown[], selected: "h", relayUp: true, mode: { kind: "view" } },
  call: vi.fn(), render: vi.fn(),
}));
vi.mock("../app", () => app);
const { waitingBar, waitingList } = await import("./waitingPeople");

const harbor = { id: "h", name: "Harbor", kitchen: { host: "local", name: "h" } };
const garden = { id: "g", name: "Garden", kitchen: { host: "local", name: "g" } };
const ana = { id: "ana", name: "Ana", admitted: true, role: "owner" };
const wren = { id: "wren", name: "Wren Ito", admitted: false, role: "collaborator" };
const gil = { id: "gil", name: "Gil", admitted: false, role: "viewer" };
const bo = { id: "bo", name: "Bo", admitted: false, role: "viewer" };
interface Room { members: { id: string; admitted: boolean }[] }
let rooms: Record<string, Room>;
/** What room_act does: a promise a test settles, or null to answer at once. */
let hold: Promise<void> | null;
let heard: ((e: { payload: string }) => void) | undefined;
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async (event: string, on: typeof heard) => (event === "room-changed" && (heard = on), () => {})) }));
const { watchRooms, waitingCards } = await import("../room");
const { roomFacts } = await import("../room");
const { tellOfWaiting } = await import("../attention");
const { told, putAway } = await import("../waitingAsks");
watchRooms();

const settle = () => new Promise((r) => setTimeout(r));
/** The relay told the host's app that a room changed. */
const changed = async (id: string) => { heard!({ payload: id }); await settle(); };
const rows = () => [...(waitingBar()?.querySelectorAll(".limit-moved strong") ?? [])].map((e) => e.textContent);
const press = (name: string, el = waitingBar()) => [...el!.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === name)!;

/** A button by the words on it. */
const byWords = (words: string, el: Element) => [...el.querySelectorAll("button")].find((b) => b.textContent === words)!;

beforeEach(async () => {
  told.clear(); putAway.clear();
  hold = null;
  rooms = { h: { members: [ana] }, g: { members: [] } };
  Object.assign(app.state, { projects: [harbor, garden], joined: [], role: "host" });
  document.querySelectorAll(".toast").forEach((e) => e.remove());
  app.call.mockReset().mockImplementation(async (cmd: string, a: { id: string; act?: string; member?: string }) => {
    if (cmd === "room_view") return { online: true, held: [], ...rooms[a.id] };
    if (cmd === "chat_history") return [];
    if (cmd !== "room_act") return null;
    if (hold) await hold;
    rooms[a.id] = { members: a.act === "admit" ? rooms[a.id].members.map((m) => (m.id === a.member ? { ...m, admitted: true } : m)) : rooms[a.id].members.filter((m) => m.id !== a.member) };
    return { online: true, held: [], ...rooms[a.id] };
  });
  await changed("h"); await changed("g");
  waitingBar();
});

it("names each person who starts waiting, in any project of the host's, and lets one in", async () => {
  expect(waitingBar()).toBeNull();
  rooms.g = { members: [wren] };
  rooms.h = { members: [ana, bo] };
  await changed("g"); await changed("h");
  expect(rows()).toEqual(["Bo is waiting to join Harbor", "Wren Ito is waiting to join Garden"]);
  expect(waitingBar()!.textContent).toContain("as Collaborator. Let them in if you know who they are");
  expect(document.querySelector(".waiting-live")!.textContent).toBe("Bo is waiting to join Harbor. Wren Ito is waiting to join Garden.");
  press("Let Wren Ito in").click(); await settle();
  expect(app.call).toHaveBeenCalledWith("room_act", { id: "g", act: "admit", member: "wren" });
  expect(rows()).toEqual(["Bo is waiting to join Harbor"]);
});

it("Not now puts them away, removes no one, and leaves them at the top of People", async () => {
  rooms.h = { members: [ana, wren] };
  await changed("h");
  press("Not now: Wren Ito").click();
  expect(waitingBar()).toBeNull();
  expect(app.call.mock.calls.some(([cmd]) => cmd === "room_act")).toBe(false);
  expect(document.querySelector(".toast")!.textContent).toBe("Wren Ito is still waiting, at the top of People in Harbor.");
  expect(waitingList(harbor as never)!.textContent).toContain("Wren Ito Collaborator");
  // Gone and back, they stay put away, and in People.
  rooms.h = { members: [ana] };
  await changed("h");
  expect(waitingBar()).toBeNull();
  expect(waitingList(harbor as never)).toBeNull();
  rooms.h = { members: [ana, wren] };
  await changed("h");
  expect(waitingBar()).toBeNull();
  // Someone else is still asked about.
  rooms.h = { members: [ana, wren, bo] };
  await changed("h");
  expect(rows()).toEqual(["Bo is waiting to join Harbor"]);
  // Answered, they are asked about the next time they wait.
  press("Remove Wren Ito", waitingList(harbor as never)).click(); await settle();
  expect(rows()).toEqual(["Bo is waiting to join Harbor"]);
  rooms.h = { members: [ana, wren] };
  await changed("h");
  expect(rows()).toEqual(["Wren Ito is waiting to join Harbor"]);
});

// Every way someone put away can be answered, outside the bar and People too.
const answers: [string, () => Promise<void> | void][] = [
  ["Admit on their card in the chat", () => byWords("Admit Gil", waitingCards(harbor as never)[0]).click()],
  ["Remove on their card in the chat", () => byWords("Remove", waitingCards(harbor as never)[0]).click()],
  ["another of the host's devices", async () => { rooms.h = { members: [ana, { ...gil, admitted: true }] }; await changed("h"); }],
];
for (const [how, answered] of answers) it(`asks again about someone put away who waits again after ${how}`, async () => {
  rooms.h = { members: [ana, gil] };
  await changed("h");
  press("Not now: Gil").click();
  expect(waitingBar()).toBeNull();
  await answered(); await settle();
  rooms.h = { members: [ana] };
  await changed("h");
  rooms.h = { members: [ana, gil] };
  await changed("h");
  expect(rows()).toEqual(["Gil is waiting to join Harbor"]);
});

it("says whom the host removed before, in the bar, People, the chat's card and Share, until they are let in", async () => {
  rooms.h = { members: [ana, bo, { ...wren, returning: true } as never] };
  await changed("h");
  const places = () => ({
    bar: [...(waitingBar()?.querySelectorAll(".limit-moved") ?? [])], people: [...(waitingList(harbor as never)?.querySelectorAll("li") ?? [])],
    chat: waitingCards(harbor as never), share: [...roomFacts(harbor as never).querySelectorAll(".share-person")].filter((r) => !r.textContent!.includes("Ana")),
  });
  for (const [where, found] of Object.entries(places())) {
    const marked = found.map((e) => [e.textContent!.includes("Wren Ito"), /You removed them before|Removed before/.test(e.textContent!)]);
    expect(marked.sort(), where).toEqual([[false, false], [true, true]]);
  }
  expect(document.querySelector(".waiting-live")!.textContent).toBe("Bo is waiting to join Harbor. Wren Ito is waiting to join Harbor. You removed them before.");
  rooms.h = { members: [ana, { ...wren, admitted: true }] };
  await changed("h");
  expect(Object.values(places()).flat().map((e) => e.textContent).join()).not.toMatch(/emoved/);
});

it("asks again about someone put away once a removal elsewhere is behind their waiting, and not each time they come back", async () => {
  const back = { ...gil, returning: true };
  const list = async (...m: object[]) => { rooms.h = { members: [ana, ...m] as never }; await changed("h"); };
  await list(gil);
  press("Not now: Gil").click();
  // Removed on another device, or by an invited Admin: this window only sees them go.
  await list();
  await list(back);
  expect(rows()).toEqual(["Gil is waiting to join Harbor"]);
  press("Not now: Gil").click();
  await list(); await list(back);
  expect(waitingBar()).toBeNull();
});

it("asks again about someone put away once the project was no longer shared and is shared again", async () => {
  const other = { ...wren };
  rooms.h = { members: [ana, gil] }; rooms.g = { members: [other] };
  await changed("h"); await changed("g");
  press("Not now: Gil").click(); press("Not now: Wren Ito").click();
  const shared = app.call.getMockImplementation()!;
  app.call.mockImplementation(async (cmd: string, a: { id: string }) => (cmd === "room_view" && a.id === "h" ? null : shared(cmd, a)));
  await changed("h");
  app.call.mockImplementation(shared);
  await changed("h"); await changed("g");
  expect(rows(), "and no one in another project").toEqual(["Gil is waiting to join Harbor"]);
});

it("a Remove that fails leaves them put away", async () => {
  rooms.h = { members: [ana, gil] };
  await changed("h");
  press("Not now: Gil").click();
  hold = Promise.reject({ message: "Can't reach Yoke's server." });
  press("Remove Gil", waitingList(harbor as never)).click(); await settle();
  rooms.h = { members: [ana] };
  await changed("h");
  rooms.h = { members: [ana, gil] };
  await changed("h");
  expect(waitingBar()).toBeNull();
});

it("Remove in People takes them out", async () => {
  rooms.h = { members: [ana, wren] };
  await changed("h");
  press("Remove Wren Ito", waitingList(harbor as never)).click(); await settle();
  expect(app.call).toHaveBeenCalledWith("room_act", { id: "h", act: "revoke", member: "wren" });
  expect(waitingList(harbor as never)).toBeNull();
});

it("shows everyone who waits, however many, and the same bar until something about them changes", async () => {
  const five = ["Ada", "Bea", "Cy", "Dot", "Eli"].map((name) => ({ id: name, name, admitted: false, role: "viewer" }));
  rooms.h = { members: five };
  await changed("h");
  expect(rows()).toHaveLength(5);
  expect(waitingBar()!.querySelectorAll("button")).toHaveLength(10);
  expect(waitingList(harbor as never)!.querySelectorAll("li")).toHaveLength(5);
  const bar = waitingBar();
  expect(waitingBar()).toBe(bar);
  rooms.h = { members: five.map((m) => (m.id === "Ada" ? { ...m, name: "Ada Moss" } : m)) };
  await changed("h");
  expect(rows()[0]).toBe("Ada Moss is waiting to join Harbor");
});

/** The button pressed, as it was drawn before the press. */
let drawn: HTMLButtonElement;
// What can happen while Let in is on its way, against how it ends.
const meanwhile: [string, () => Promise<void> | void][] = [
  ["nothing", () => {}],
  ["a second press", () => press("Let Wren Ito in").click()],
  ["a second press before the redraw", () => drawn.click()],
  ["a press in People", () => press("Let Wren Ito in", waitingList(harbor as never)).click()],
  ["another person starting to wait", async () => { rooms.h = { members: [...rooms.h.members, bo] as never }; await changed("h"); }],
];
for (const [what, happens] of meanwhile) for (const ends of ["works", "fails"] as const) {
  it(`${what} while Let in is under way, which ${ends}: asked once, and said right`, async () => {
    rooms.h = { members: [ana, wren] };
    await changed("h");
    let done!: () => void, fail!: (e: unknown) => void;
    hold = new Promise((r, j) => { done = r; fail = j; });
    drawn = press("Let Wren Ito in");
    drawn.click();
    expect(press("Let Wren Ito in").disabled).toBe(true);
    expect(press("Not now: Wren Ito").disabled).toBe(true);
    await happens();
    ends === "works" ? done() : fail({ message: "Can't reach Yoke's server." });
    await settle();
    expect(app.call.mock.calls.filter(([cmd]) => cmd === "room_act")).toHaveLength(1);
    const others = what.startsWith("another") ? ["Bo is waiting to join Harbor"] : [];
    expect(rows()).toEqual(ends === "works" ? others : ["Wren Ito is waiting to join Harbor", ...others]);
    if (ends === "works") return;
    expect(waitingBar()!.querySelector("[role=alert]")!.textContent).toBe("Can't reach Yoke's server.");
    expect(press("Let Wren Ito in").disabled).toBe(false);
  });
}

it("says a failure in a toast when they left meanwhile, with no row to say it on", async () => {
  rooms.h = { members: [ana, wren] };
  await changed("h");
  let fail!: (e: unknown) => void;
  hold = new Promise((_, j) => (fail = j));
  press("Let Wren Ito in").click();
  rooms.h = { members: [ana] };
  await changed("h");
  expect(waitingBar()).toBeNull();
  fail({ message: "They left before you let them in." }); await settle();
  expect(document.querySelector(".toast")!.textContent).toBe("They left before you let them in.");
});

it("in a project on the server, asks its creator alone", async () => {
  const people = [{ ...ana, photo: null, online: true }, { ...wren, photo: null, online: true }];
  const view = (mine: boolean) => ({ room: "h", member: "ana", admitted: true, access: "owner", server: { mine, people, requests: {} } });
  Object.assign(app.state, { projects: [harbor], role: "guest", joined: [view(false)] });
  expect(waitingBar()).toBeNull();
  app.state.joined = [view(true)];
  expect(rows()).toEqual(["Wren Ito is waiting to join Harbor"]);
  expect(waitingBar()!.textContent).not.toContain("removed them");
  Object.assign(people[1], { returning: true });
  expect(waitingBar()!.textContent).toContain("as Collaborator. You removed them before. Let them in if");
  press("Let Wren Ito in").click(); await settle();
  expect(app.call).toHaveBeenCalledWith("server_admit", { id: "h", member: "wren" });
  // Not offered again while the list that says so is on its way.
  expect(press("Let Wren Ito in").disabled).toBe(true);
});

it("keeps Not now, and an answer under way, while the web app has another project open", async () => {
  const view = (room: string, people: object[]) => ({ room, member: "ana", admitted: true, access: "owner", server: { mine: true, people, requests: {} } });
  const all = [{ ...ana, online: true }, { ...wren, online: true }, { ...bo, online: true }];
  // As guest.ts does on each read.
  const show = (room: string, people: object[]) => { app.state.joined = [view(room, people)]; tellOfWaiting(room, people as never); return rows(); };
  app.state.role = "guest";
  expect(show("h", all)).toHaveLength(2);
  press("Not now: Wren Ito").click();
  let fail!: (e: unknown) => void;
  app.call.mockImplementationOnce(() => new Promise((_, j) => (fail = j)));
  press("Let Bo in").click();
  // The other project, then this one again before its people have been read.
  expect(show("g", [ana])).toEqual([]);
  expect(show("h", [])).toEqual([]);
  expect(show("h", all)).toEqual(["Bo is waiting to join Harbor"]);
  expect(press("Let Bo in").disabled).toBe(true);
  show("g", [ana]);
  fail({ message: "Can't reach Yoke's server." }); await settle();
  expect(document.querySelector(".toast:last-of-type")!.textContent).toBe("Can't reach Yoke's server.");
  show("h", all);
  expect(press("Let Bo in").disabled).toBe(false);
  // Really gone, then back: still put away, until let in and waiting once more.
  show("h", [ana]);
  expect(show("h", all)).toEqual(["Bo is waiting to join Harbor"]);
  press("Remove Wren Ito", waitingList(harbor as never)).click(); await settle();
  expect(show("h", all)).toEqual(["Bo is waiting to join Harbor"]);
  show("h", [ana]);
  expect(show("h", all)).toHaveLength(2);
});

it("asks nothing of someone invited to a project on another person's Mac", () => {
  Object.assign(app.state, { projects: [harbor], role: "guest", joined: [{ room: "h", member: "ana", admitted: true, access: "owner" }] });
  expect(waitingBar()).toBeNull();
  expect(waitingList(harbor as never)).toBeNull();
});
