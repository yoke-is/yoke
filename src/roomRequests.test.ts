// @vitest-environment happy-dom
// How a request held for the host's Approve reaches the host: the Inbox's list, and the banner.
import { beforeEach, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({
  call: vi.fn(), render: vi.fn(), onProjectReadable: vi.fn(), inboxShown: vi.fn(() => false), select: vi.fn(), setMode: vi.fn(), setView: vi.fn(), showNotice: vi.fn(),
  state: { relayUp: true, role: "host", projects: [] as { id: string; name: string }[], mode: { kind: "view" }, view: "chat" },
}));
vi.mock("./app", () => app);
const events = vi.hoisted(() => ({ listen: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => events);
const chat = vi.hoisted(() => ({ replaceThread: vi.fn() }));
vi.mock("./chat", () => chat);
const signin = vi.hoisted(() => ({ person: null as { user_id: string } | null }));
vi.mock("./signin", async (real) => ({ ...(await real<typeof import("./signin")>()), signedInPerson: () => signin.person }));
const toast = vi.hoisted(() => vi.fn());
vi.mock("./components/toast", () => ({ toast }));

const { heldRequests, roomFacts, watchRooms } = await import("./room");

const andi = { id: "u-andi", name: "Andi", admitted: true, role: "owner" };
const hire = (id: string, name: string, at = Date.now() + 1000) => ({ member: andi.id, id, text: `Add a Claude agent called ${name}`, hire: { name, backend: "claude" }, held_at: at });
const room = (...held: object[]) => ({ online: true, members: [andi], held });
const listed = (p: object) => heldRequests([p as never]).map((x) => x.held.id);
const banners = () => app.call.mock.calls.filter(([cmd]) => cmd === "notify").map(([, args]) => args);

let n = 0;
function project() {
  const p = { id: `p${++n}`, name: "Yoke" };
  app.state.projects = [p];
  return p;
}
function changed(id: string) {
  events.listen.mockClear();
  watchRooms();
  return (events.listen.mock.calls.find(([name]) => name === "room-changed")![1] as (e: { payload: string }) => Promise<void>)({ payload: id });
}
const answers = (f: (cmd: string) => unknown) => app.call.mockImplementation(async (cmd: string) => f(cmd));

/** A project whose room this window has read, with nothing waiting in it. */
async function openProject() {
  const p = project();
  answers((cmd) => (cmd === "room_view" ? room() : []));
  await changed(p.id);
  app.render.mockClear();
  chat.replaceThread.mockClear();
  return p;
}

beforeEach(() => {
  app.call.mockReset();
  app.render.mockClear();
  app.inboxShown.mockReturnValue(false);
  toast.mockClear();
  chat.replaceThread.mockReset();
  vi.spyOn(document, "hasFocus").mockReturnValue(false);
});

it("lists a new request before the project's chat has been read again", async () => {
  const p = await openProject();
  let finish!: (events: never[]) => void;
  answers((cmd) => (cmd === "chat_history" ? new Promise((r) => (finish = r)) : cmd === "room_view" ? room(hire("h1", "builder-andi")) : null));
  const done = changed(p.id);
  await vi.waitFor(() => expect(listed(p)).toEqual(["h1"]));
  expect(app.render).toHaveBeenCalled();
  expect(chat.replaceThread).not.toHaveBeenCalled();
  finish([]);
  await done;
  expect(chat.replaceThread).toHaveBeenCalledTimes(1);
});

it("lists a new request when the project's chat can't be read", async () => {
  const p = await openProject();
  answers((cmd) => {
    if (cmd === "chat_history") throw new Error("too long");
    return cmd === "room_view" ? room(hire("h1", "builder-andi")) : null;
  });
  await changed(p.id);
  expect(listed(p)).toEqual(["h1"]);
});

it("redraws once, not twice, when a change leaves the room as it was", async () => {
  const p = await openProject();
  answers((cmd) => (cmd === "room_view" ? room() : []));
  await changed(p.id);
  expect(app.render).toHaveBeenCalledTimes(1);
});

it("reads the room again when a request comes while it is being read", async () => {
  const p = await openProject();
  const reads: ((v: object) => void)[] = [];
  answers((cmd) => (cmd === "room_view" ? new Promise((r) => reads.push(r)) : []));
  const first = changed(p.id);
  const second = changed(p.id);
  await vi.waitFor(() => expect(reads.length).toBe(1));
  // Read before the request came.
  reads[0]!(room());
  await vi.waitFor(() => expect(reads.length).toBe(2));
  reads[1]!(room(hire("h1", "builder-andi")));
  await Promise.all([first, second]);
  expect(listed(p)).toEqual(["h1"]);
});

it("reads the room again when a request comes during a read that fails, and tells of it once", async () => {
  const p = await openProject();
  const reads: { ok: (v: object) => void; fail: (e: Error) => void }[] = [];
  answers((cmd) => (cmd === "room_view" ? new Promise((ok, fail) => reads.push({ ok, fail })) : []));
  const first = changed(p.id);
  const second = changed(p.id);
  await vi.waitFor(() => expect(reads.length).toBe(1));
  reads[0]!.fail(new Error("Sharing store is locked"));
  await vi.waitFor(() => expect(reads.length).toBe(2));
  reads[1]!.ok(room(hire("h1", "builder-andi")));
  await Promise.all([first, second]);
  expect(listed(p)).toEqual(["h1"]);
  expect(banners().length).toBe(1);
  // The failure is over: Share shows the room, not the error.
  expect(roomFacts(p as never).textContent).not.toContain("Could not read");
});

it("an open Share drops the error of a failed read once the next read works, though the room is as it was", async () => {
  const p = await openProject();
  const reads: { ok: (v: object) => void; fail: (e: Error) => void }[] = [];
  answers((cmd) => (cmd === "room_view" ? new Promise((ok, fail) => reads.push({ ok, fail })) : cmd === "chat_history" ? [] : null));
  let drawn = "";
  const draw = () => void (drawn = roomFacts(p as never).textContent ?? "");
  app.render.mockImplementation(draw);
  try {
    const both = [changed(p.id), changed(p.id)];
    await vi.waitFor(() => expect(reads.length).toBe(1));
    reads[0]!.fail(new Error("Sharing store is locked"));
    await vi.waitFor(() => expect(reads.length).toBe(2));
    // Something else redraws between the two reads.
    draw();
    expect(drawn).toContain("Could not read");
    reads[1]!.ok(room());
    await Promise.all(both);
    expect(drawn).not.toContain("Could not read");
  } finally {
    app.render.mockReset();
  }
});

it("after a read that failed with no change since, reads again by itself later, not at once", async () => {
  vi.useFakeTimers();
  try {
    const p = await openProject();
    let held: object[] | null = null;
    answers((cmd) => {
      if (cmd === "room_view") {
        if (!held) throw new Error("Sharing store is locked");
        return room(...held);
      }
      return cmd === "chat_history" ? [] : null;
    });
    app.call.mockClear();
    app.render.mockImplementation(() => void roomFacts(p as never));
    const reads = () => app.call.mock.calls.filter(([cmd]) => cmd === "room_view").length;
    await changed(p.id);
    // No fast loop: an open Share that draws the error doesn't read again.
    await vi.advanceTimersByTimeAsync(29_000);
    expect(reads()).toBe(1);
    expect(roomFacts(p as never).textContent).toContain("Could not read this project's sharing state. Try again.");
    // A request held meanwhile, with no room change to say so.
    held = [hire("h1", "builder-andi", Date.now() + 1000)];
    await vi.advanceTimersByTimeAsync(1_000);
    expect(reads()).toBe(2);
    expect(listed(p)).toEqual(["h1"]);
    expect(banners().length).toBe(1);
    expect(roomFacts(p as never).textContent).not.toContain("Could not read");
    // Read, it isn't read again, or told of again.
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(reads()).toBe(2);
    expect(banners().length).toBe(1);
  } finally {
    app.render.mockReset();
    vi.useRealTimers();
  }
});

it("a read that keeps failing is tried less and less often, and one timer at a time", async () => {
  vi.useFakeTimers();
  try {
    const p = await openProject();
    answers((cmd) => {
      if (cmd === "room_view") throw new Error("Sharing store is locked");
      return cmd === "chat_history" ? [] : null;
    });
    app.call.mockClear();
    let draws = 0;
    app.render.mockImplementation(() => void (++draws, roomFacts(p as never)));
    const reads = () => app.call.mock.calls.filter(([cmd]) => cmd === "room_view").length;
    // Two changes that both fail leave one retry, not two.
    await changed(p.id);
    await changed(p.id);
    expect(reads()).toBe(2);
    // 30 s, then 1 min, then 2 min after that.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(reads()).toBe(3);
    await vi.advanceTimersByTimeAsync(59_000);
    expect(reads()).toBe(3);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(reads()).toBe(4);
    await vi.advanceTimersByTimeAsync(119_000);
    expect(reads()).toBe(4);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(reads()).toBe(5);
    // Never more than one every 15 minutes, however long it fails.
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    // At 4, 8, 15, 15 and 15 minutes after each.
    expect(reads()).toBe(10);
    expect(draws).toBeLessThan(20);
    expect(roomFacts(p as never).textContent).toContain("Could not read this project's sharing state. Try again.");
  } finally {
    app.render.mockReset();
    vi.useRealTimers();
  }
});

it("stops reading a failing room again once its project is removed or its person signs out, even mid-read", async () => {
  vi.useFakeTimers();
  try {
    const failing = (cmd: string) => {
      if (cmd === "room_view") throw new Error("Sharing store is locked");
      return cmd === "chat_history" ? [] : null;
    };
    const reads = () => app.call.mock.calls.filter(([cmd]) => cmd === "room_view").length;
    // Removed while its retry waits.
    const removed = await openProject();
    answers(failing);
    await changed(removed.id);
    app.state.projects = [];
    // Signed out while a read is out: it fails after, and sets no retry.
    signin.person = { user_id: "u-host" };
    const left = await openProject();
    let fail!: (e: Error) => void;
    answers((cmd) => (cmd === "room_view" ? new Promise((_, no) => (fail = no)) : failing(cmd)));
    const out = changed(left.id);
    await vi.waitFor(() => expect(fail).toBeDefined());
    signin.person = null;
    fail(new Error("Sharing store is locked"));
    await out;
    app.call.mockClear();
    answers(failing);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(reads()).toBe(0);
  } finally {
    signin.person = null;
    vi.useRealTimers();
  }
});

it("stops reading a room again once its saved sharing is forgotten, though a read out then fails after", async () => {
  vi.useFakeTimers();
  try {
    const p = project();
    const unreadable = { kind: "unreadable_room", message: "This project's saved sharing can't be read." };
    answers((cmd) => {
      if (cmd === "room_view") throw unreadable;
      return cmd === "chat_history" ? [] : null;
    });
    await changed(p.id);
    let fail!: (e: unknown) => void;
    answers((cmd) => (cmd === "room_view" ? new Promise((_, no) => (fail = no)) : cmd === "chat_history" ? [] : null));
    const out = changed(p.id);
    await vi.waitFor(() => expect(fail).toBeDefined());
    const press = (words: string) => [...roomFacts(p as never).querySelectorAll("button")].find((b) => b.textContent === words)!.click();
    press("Forget saved sharing…");
    press("Forget");
    await vi.waitFor(() => expect(app.call.mock.calls.some(([cmd, args]) => cmd === "room_act" && (args as { act: string }).act === "close")).toBe(true));
    await vi.advanceTimersByTimeAsync(0);
    fail(unreadable);
    await out;
    app.call.mockClear();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(app.call.mock.calls.filter(([cmd]) => cmd === "room_view").length).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("lists a request kept from before Yoke opened, once a swarm that was being prepared is ready", async () => {
  const p = project();
  let ready = false;
  answers((cmd) => {
    if (cmd !== "room_view") return [];
    if (!ready) throw { kind: "preparing", message: "This project's swarm is being prepared. Try again shortly." };
    return room(hire("h1", "builder-andi", Date.now() - 60_000));
  });
  // The room connects first, so its news is refused.
  await changed(p.id);
  expect(listed(p)).toEqual([]);
  ready = true;
  await vi.waitFor(() => expect(listed(p)).toEqual(["h1"]));
  // It isn't news: the Inbox lists it, and no banner says it again at each launch.
  expect(banners()).toEqual([]);
});

it("an open Share doesn't ask over and over while the swarm is being prepared", async () => {
  const p = await openProject();
  answers((cmd) => {
    if (cmd === "room_view") throw { kind: "preparing", message: "This project's swarm is being prepared. Try again shortly." };
    return [];
  });
  app.call.mockClear();
  // Bounded, so the loop this looks for fails the test and doesn't hang it.
  let draws = 0;
  app.render.mockImplementation(() => void (++draws < 50 && roomFacts(p as never)));
  try {
    await changed(p.id);
    await new Promise((r) => setTimeout(r, 20));
  } finally {
    app.render.mockReset();
  }
  expect(draws).toBeLessThan(5);
});

it("keeps the newer chat when an older read of it ends last", async () => {
  const p = await openProject();
  const chats: ((v: unknown[]) => void)[] = [];
  answers((cmd) => (cmd === "chat_history" ? new Promise((r) => chats.push(r)) : cmd === "room_view" ? room() : null));
  const first = changed(p.id);
  const second = changed(p.id);
  await vi.waitFor(() => expect(chats.length).toBe(2));
  chats[1]!(["old", "new"]);
  await second;
  chats[0]!(["old"]);
  await first;
  expect(chat.replaceThread.mock.calls.map(([, events]) => events)).toEqual([["old", "new"]]);
});

it("shows the chat while the room is still being read", async () => {
  const p = await openProject();
  let finish!: (v: object) => void;
  answers((cmd) => (cmd === "room_view" ? new Promise((r) => (finish = r)) : ["new"]));
  const done = changed(p.id);
  await vi.waitFor(() => expect(chat.replaceThread).toHaveBeenCalledTimes(1));
  finish(room());
  await done;
});

it("says to admit someone first when they aren't let in yet", async () => {
  const p = await openProject();
  answers((cmd) => (cmd === "room_view" ? { ...room({ member: andi.id, id: "m1", text: "Hi", held_at: Date.now() + 1000 }), members: [{ ...andi, admitted: false }] } : []));
  await changed(p.id);
  expect(banners().map((b) => [b.title, b.body])).toEqual([["Andi is waiting to join Yoke", "Open Yoke to let them in."], ["Andi wrote to the Concierge · Yoke", "Admit them in Share first, or deny it in the Inbox."]]);
});

it("tells the host in the background of each person who starts waiting to join, once, also when they leave and come back", async () => {
  const p = project();
  const waiting = (...names: string[]) => answers((cmd) => (cmd === "room_view" ? { online: true, held: [], members: names.map((name) => ({ id: name, name, admitted: false })) } : []));
  waiting("Wren Ito");
  await changed(p.id);
  await changed(p.id);
  expect(banners()).toEqual([{ thread: p.id, title: "Wren Ito is waiting to join Yoke", body: "Open Yoke to let them in." }]);
  waiting("Wren Ito", "Bo");
  await changed(p.id);
  expect(banners().map((b) => b.title)).toEqual(["Wren Ito is waiting to join Yoke", "Bo is waiting to join Yoke"]);
  waiting("Bo");
  await changed(p.id);
  waiting("Bo", "Wren Ito");
  await changed(p.id);
  expect(banners()).toHaveLength(2);
  // Let in, then waiting once more: that is news.
  answers((cmd) => (cmd === "room_view" ? { online: true, held: [], members: [{ id: "Bo", name: "Bo", admitted: true }] } : []));
  await changed(p.id);
  waiting("Bo");
  await changed(p.id);
  expect(banners().slice(2).map((b) => b.title)).toEqual(["Bo is waiting to join Yoke"]);
});

it("sends no banner about someone waiting while Yoke is in front, where the bar says it", async () => {
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const p = project();
  answers((cmd) => (cmd === "room_view" ? { ...room(), members: [{ ...andi, admitted: false }] } : []));
  await changed(p.id);
  expect(banners()).toEqual([]);
});

it("tells the host of a new request once, with a banner that opens the Inbox", async () => {
  const p = project();
  answers((cmd) => (cmd === "room_view" ? room(hire("h1", "builder-andi")) : []));
  await changed(p.id);
  await changed(p.id);
  expect(banners()).toEqual([{ thread: p.id, title: "Andi asks to add a Claude agent builder-andi · Yoke", body: "Approve or deny it in the Inbox.", inbox: true }]);
  // A second one under the same person is its own news.
  answers((cmd) => (cmd === "room_view" ? room(hire("h1", "builder-andi"), hire("h2", "scout")) : []));
  await changed(p.id);
  expect(banners().map((b) => b.title)).toEqual(["Andi asks to add a Claude agent builder-andi · Yoke", "Andi asks to add a Claude agent scout · Yoke"]);
});

it("tells the host nothing of a new agent that starts by itself, until its start fails", async () => {
  const p = project();
  const asked = hire("h1", "builder-andi") as { hire: object };
  const now = (more: object, approved?: object) => answers((cmd) => (cmd === "room_view" ? room({ ...asked, approved, hire: { ...asked.hire, unasked: true, ...more } } as never) : []));
  now({}, { state: "rule" });
  await changed(p.id);
  now({ start: { state: "starting" } }, { state: "rule" });
  await changed(p.id);
  expect(banners()).toEqual([]);
  now({ start: { state: "failed", error: "No answer" } });
  await changed(p.id);
  expect(banners()).toHaveLength(1);
});

it("with Yoke in front, says it in the window instead, and says nothing when the Inbox is on screen", async () => {
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const p = project();
  answers((cmd) => (cmd === "room_view" ? room(hire("h1", "builder-andi")) : []));
  await changed(p.id);
  expect(toast.mock.calls.map(([text]) => text)).toEqual(["Andi asks to add a Claude agent builder-andi in Yoke. Approve or deny it in the Inbox."]);
  app.inboxShown.mockReturnValue(true);
  answers((cmd) => (cmd === "room_view" ? room(hire("h1", "builder-andi"), hire("h2", "scout")) : []));
  await changed(p.id);
  expect(toast).toHaveBeenCalledTimes(1);
  expect(banners()).toEqual([]);
});

it("a click on that banner opens the Inbox", async () => {
  const { watchBanners } = await import("./attention");
  events.listen.mockClear();
  const p = project();
  watchBanners(() => [p.id]);
  const open = events.listen.mock.calls.find(([name]) => name === "attention://open")![1] as (e: { payload: object }) => void;
  app.setMode.mockClear();
  open({ payload: { thread: p.id, message: null, task: null, inbox: true } });
  expect(app.setMode.mock.calls).toEqual([[{ kind: "inbox" }]]);
});
