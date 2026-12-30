// @vitest-environment happy-dom
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { parseMarkdown } from "../markdown";
const app = { call: vi.fn(async () => null), render: vi.fn(), refreshProject: vi.fn(), setView: vi.fn(), state: { role: "host", joined: [] as unknown[], projects: [] as unknown[], selected: "p", status: new Map(), beads: new Map(), rooms: new Map() } };
vi.mock("../app", () => app);
vi.mock("./liveView", () => ({ openLive: vi.fn(), liveCook: () => null, liveView: () => null }));
const railUpdates: { text: string }[][] = [];
vi.mock("./promptRail", () => ({ promptRail: () => ({ el: document.createElement("div"), update: (prompts: { text: string }[]) => railUpdates.push(prompts.slice()), layout: () => {}, back: () => {} }) }));
const readNewReply = vi.fn();
vi.mock("./readAloudSwitch", async (original) => ({ ...(await original<object>()), readNewReply }));
afterEach(async () => {
  app.state.status.clear(); app.state.projects = []; app.state.role = "host";
  const { chat } = await import("../chat");
  chat.threads.delete("p"); chat.beadIds.delete("p"); chat.beadColumns.delete("p"); chat.live.clear();
});
// The chat view pulls in most of the app: load it once, outside any one test's time limit.
beforeAll(async () => { await import("./threadTestHelpers"); }, 60_000);
const project = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" }, chief: "AD" };
const agent = (state: "idle" | "busy" | "blocked") => ({ name: "cx-g", role: "cook" as const, backend: "codex", state, active: null });
const asked = (id: string, at: number, text: string) => ({ type: "sent", id, at, text, to: "p", label: "AD" });
const answer = (id: string, at: number, text: string) => ({ type: "reply", id, at, file: `${id}.md`, seq: null, is_final: true, text });

async function setup(events: unknown[]) {
  const { chat } = await import("../chat");
  const { chatView } = await import("./threadTestHelpers");
  app.state.projects = [project];
  app.state.status.set("p", { kitchen_id: "k", agents: [agent("idle")] });
  chat.threads.set("p", events as never);
  const msg = (key: string) => chatView(project).querySelector<HTMLElement>(`[data-msg="${key}"]`);
  return { chat, chatView, msg };
}

it("keeps an answered turn's elements across redraws that change nothing it shows", async () => {
  const { msg } = await setup([asked("a", 1, "Ask cx-g"), answer("a", 2, "Done, see yoke-1")]);
  const first = msg("a#0");
  expect(first).not.toBeNull();
  expect(msg("a#0")).toBe(first);
  expect(msg("a")).toBe(msg("a"));
});

it.each(["sent", "posted"])("draws a legacy %s image and keeps a failed image short on redraw", async (form) => {
  // Over the 32 KB from which a parse is kept with its message; megabytes take seconds on a slow machine.
  const image = `data:image/png;base64,${(form === "sent" ? "A" : "B").repeat(64 * 1024)}`;
  const event = form === "sent" ? asked("legacy", 1, image) : { type: "posted", id: "legacy", at: 1, file: "legacy.md", text: image };
  const { chat, msg } = await setup([event, ...(form === "sent" ? [answer("legacy", 2, "Got it")] : [])]);
  const body = () => msg(form === "sent" ? "legacy" : "legacy#0")!.querySelector(form === "sent" ? ".bubble" : ".reply-body")!;
  const bubble = body();
  const img = bubble.querySelector("img");
  expect(img).not.toBeNull();
  expect(img!.getAttribute("src")?.length).toBe(image.length);
  expect(bubble.textContent).not.toContain("data:image/");
  img!.dispatchEvent(new Event("error"));
  expect(bubble.textContent).toContain("This image can't be shown.");
  for (let n = 0; n < 800; n++) parseMarkdown(`Cache churn ${n}`);
  const exec = RegExp.prototype.exec;
  let validations = 0;
  const watch = vi.spyOn(RegExp.prototype, "exec").mockImplementation(function (this: RegExp, text: string) {
    if (typeof text === "string" && text.length >= image.length && this.source.startsWith("^data:image") && this.source.includes(";base64,")) validations++;
    return Reflect.apply(exec, this, [text]);
  });
  try {
    chat.threads.set("p", [...chat.threads.get("p")!, { type: "posted", id: "next", at: 3, file: "next.md", text: "New event" }]);
    expect(body()).toBe(bubble);
    // A reaction to the message has it made again.
    chat.threads.set("p", [...chat.threads.get("p")!, { type: "reaction", id: "r", at: 4, target: form === "sent" ? "message|legacy" : "posted|legacy", emoji: "👍", on: true }]);
    const rebuilt = body();
    expect(rebuilt).not.toBe(bubble);
    expect(rebuilt.querySelector(".media-missing")?.textContent).toBe("This image can't be shown.");
    expect(rebuilt.textContent).not.toContain("data:image/");
    expect(validations).toBe(0);
  } finally {
    watch.mockRestore();
  }
});

it("puts another invited person's photo on their message in an invited Owner's window, in a chat first drawn when the list couldn't be read", async () => {
  const { msg } = await setup([{ ...asked("a", 1, "Is French next?"), author: { id: "kim", name: "Kim Lee", role: "guest" } }, answer("a", 2, "Yes")]);
  const photo = "data:image/png;base64,a2lt";
  let fails = true;
  const asks = () => (app.call.mock.calls as unknown[][]).filter(([cmd]) => cmd === "guest_members").length;
  app.call.mockClear();
  app.call.mockImplementation((async (cmd: string) => {
    if (cmd === "person_photo") return photo;
    if (cmd !== "guest_members") return null;
    if (fails) throw { message: "The project owner's Yoke didn't answer." };
    return [{ id: "kim", name: "Kim Lee", admitted: true, role: "viewer", photo: "https://img.clerk.com/kim" }];
  }) as never);
  const face = () => msg("a")!.querySelector(".who .member-avatar")!;
  const joined = app.state.joined;
  const owner = { room: "p", member: "me", name: "Sam", connected: true, host_online: false, admitted: true, access: "owner", outbox: [] };
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    app.state.role = "guest";
    app.state.joined = [owner] as never;
    expect(face().textContent).toBe("KL");
    expect(asks()).toBe(0);
    // The owner's Yoke comes online, and the first ask fails.
    app.state.joined = [{ ...owner, host_online: true }] as never;
    face();
    await vi.advanceTimersByTimeAsync(0);
    expect(asks()).toBe(1);
    face();
    expect(asks()).toBe(1);
    // A minute on, the window redraws by itself, and the list and then the photo arrive.
    fails = false;
    app.render.mockClear();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(app.render).toHaveBeenCalled();
    for (let i = 0; i < 3; i++) {
      face();
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(asks()).toBe(2);
    expect(face().querySelector("img")?.getAttribute("src")).toBe(photo);
  } finally {
    vi.useRealTimers();
    app.state.joined = joined;
    app.call.mockImplementation(async () => null);
  }
});

it("puts the host's photo on their messages to a guest, also on ones drawn before it loaded", async () => {
  const { chat, msg } = await setup([
    { ...asked("a", 1, "Ship it"), author: { name: "DROdio", role: "host" } }, answer("a", 2, "Shipped"),
    { ...asked("b", 3, "Thanks"), author: { id: "m2", name: "Kim", role: "guest" } }, answer("b", 4, "Any time"),
  ]);
  const face = (key: string) => msg(key)!.querySelector(".who .member-avatar");
  const photo = "data:image/png;base64,ZGFu";
  let arrive = (_: string) => {};
  app.call.mockImplementation(((cmd: string) => (cmd === "person_photo" ? new Promise<string>((r) => (arrive = r)) : Promise.resolve(null))) as never);
  const { viewer } = chat;
  const joined = { room: "p", member: "m1", name: "Sam", outbox: [] };
  try {
    // Without a sign-in to give the host's own photo, theirs carries initials, as a guest's does.
    expect(face("a")!.textContent).toBe("D");
    expect(face("b")!.textContent).toBe("K");
    chat.viewer = { id: "m1", name: "Sam", role: "guest" };
    Object.assign(app.state, { role: "guest", joined: [{ ...joined, host: { name: "DROdio", photo: "https://img.clerk.com/dan" } }] });
    expect(face("a")!.textContent).toBe("D");
    expect(face("b")!.textContent).toBe("K");
    arrive(photo);
    await new Promise((r) => setTimeout(r, 0));
    expect(face("a")!.querySelector("img")?.getAttribute("src")).toBe(photo);
    // The name beside it says who it is; the picture says nothing more to a screen reader.
    expect(face("a")!.getAttribute("aria-hidden")).toBe("true");
    // A host whose Yoke doesn't share who they are, until it is updated: their initials. This one has no photo.
    Object.assign(app.state, { joined: [{ ...joined, host: null }] });
    expect(face("a")!.textContent).toBe("D");
    expect(face("a")!.querySelector("img")).toBeNull();
    Object.assign(app.state, { joined: [{ ...joined, host: { name: "DROdio", photo: null } }] });
    expect(face("a")?.textContent).toBe("D");
  } finally {
    chat.viewer = viewer;
    Object.assign(app.state, { role: "host", joined: [] });
    app.call.mockImplementation(async () => null);
  }
});

it("says the role of someone who joined beside their message, also on one drawn before it was known or changed", async () => {
  const { stopOwnerAgent } = await import("../room");
  const { msg } = await setup([
    { ...asked("a", 1, "Ship it"), author: { id: "m2", name: "Kim", role: "guest" } }, answer("a", 2, "Shipped"),
    { ...asked("b", 3, "Me too"), author: { id: "gone", name: "Lee", role: "guest" } }, answer("b", 4, "Yes"),
  ]);
  const at = (key: string) => msg(key)!.querySelector(".who-at")!.textContent!;
  const room = async (view: object | null) => {
    app.call.mockImplementation(((cmd: string) => Promise.resolve(cmd === "room_act" ? view : null)) as never);
    // Any action in Share answers with the room as it is now.
    await stopOwnerAgent(project as never, { member: "m2", name: "x" } as never);
  };
  const kim = (role: string) => room({ online: true, held: [], members: [{ id: "m2", name: "Kim", admitted: true, role }] });
  const time = at("a");
  expect(time).toMatch(/^\d/);
  try {
    await kim("owner");
    expect(at("a")).toBe(`admin, ${time}`);
    expect(at("b")).toBe(time);
    await kim("viewer");
    expect(at("a")).toBe(`viewer, ${time}`);
  } finally {
    await room(null);
    app.call.mockImplementation(async () => null);
  }
});

it("repaints a kept turn's agent pill when the agent's state changes", async () => {
  const { msg } = await setup([{ type: "posted", id: "a", at: 1, file: "a.md", text: "cx-g is on it" }]);
  const pill = msg("a#0")!.querySelector<HTMLElement>(".agent-pill")!;
  const before = [...pill.classList].find((c) => c.startsWith("mark-"));
  app.state.status.set("p", { kitchen_id: "k", agents: [agent("blocked")] });
  const again = msg("a#0")!;
  expect(again.querySelector(".agent-pill")).toBe(pill);
  const after = [...pill.classList].filter((c) => c.startsWith("mark-"));
  expect(after).toHaveLength(1);
  expect(after[0]).not.toBe(before);
  expect(pill.getAttribute("aria-label")).toMatch(/^Details for cx-g: /);
});

it("rebuilds every turn when something it is drawn from changes: task ids, the roster, the viewer's role, the thread", async () => {
  const { chat, msg, chatView } = await setup([asked("a", 1, "Ask cx-g"), answer("a", 2, "Filed yoke-1")]);
  const first = msg("a#0")!;
  expect(first.querySelector(".task-id-pill")).toBeNull();
  // Task ids load: the id becomes a chip.
  chat.beadIds.set("p", new Set(["yoke-1"]));
  const withIds = msg("a#0")!;
  expect(withIds).not.toBe(first);
  const { beadLabel } = await import("../boardLogic");
  expect(withIds.querySelector(".task-id-pill .pill-id")?.textContent).toBe(beadLabel("yoke-1"));
  // The roster loses the agent: its name is plain text again.
  const named = msg("a")!;
  expect(named.querySelector(".agent-pill")).not.toBeNull();
  app.state.status.set("p", { kitchen_id: "k", agents: [] });
  expect(msg("a")!.querySelector(".agent-pill")).toBeNull();
  // Role and thread growth.
  const kept = msg("a#0")!;
  app.state.role = "guest";
  expect(msg("a#0")).not.toBe(kept);
  app.state.role = "host";
  // A new message in the thread draws the turn again; it comes out the same, so it keeps its nodes.
  const before = msg("a#0")!;
  chat.threads.set("p", [...chat.threads.get("p")!, asked("b", 3, "next")] as never);
  expect(chatView(project).querySelector('[data-msg="a#0"]')).toBe(before);
});

it("moves only the clock of a waiting message when a redraw lands on a new second", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: 1_700_000_000_000 });
  try {
    const { msg } = await setup([asked("w", Date.now() - 1000, "Anyone?")]);
    const first = msg("w")!;
    const wait = () => first.parentElement!.querySelector<HTMLElement>(".working")!;
    const line = wait();
    const clock = line.querySelector("[data-since]")!;
    expect(clock.textContent).toBe("1 s");
    vi.setSystemTime(1_700_000_002_000);
    expect(msg("w")).toBe(first);
    expect(wait()).toBe(line);
    expect(line.querySelector("[data-since]")).toBe(clock);
    expect(clock.textContent).toBe("3 s");
    // Words beside the clock that change still draw the message again.
    const { chat } = await import("../chat");
    chat.pollError.set("w", "offline");
    try {
      const again = msg("w")!;
      expect(again).not.toBe(first);
      expect(again.parentElement!.textContent).toContain("can't check for a reply right now (offline)");
    } finally {
      chat.pollError.delete("w");
    }
  } finally {
    vi.useRealTimers();
  }
});

it("still gives the prompt rail and read-aloud every kept turn on each draw", async () => {
  const { msg } = await setup([asked("a", 1, "First ask"), answer("a", 2, "Done"), asked("b", 3, "Second ask"), answer("b", 4, "Also done")]);
  railUpdates.length = 0;
  readNewReply.mockClear();
  const first = msg("b");
  const second = msg("b");
  expect(second).toBe(first);
  expect(railUpdates.at(-1)!.map((x) => x.text).sort()).toEqual(["First ask", "Second ask"]);
  const drawn = readNewReply.mock.calls.map((c) => c[2] as string);
  // Every final reply, on both draws.
  expect(drawn.filter((k) => k === "p:a#0")).toHaveLength(2);
  expect(drawn.filter((k) => k === "p:b#0")).toHaveLength(2);
});

it("leaves out what was said inside an Inbox card, and shows the message that took it to the main chat", async () => {
  const { encodeCardChat } = await import("../cardChatLogic");
  const card = encodeCardChat({ card: "ask:p:q7", about: "vale asks: merge now?" });
  const moved = encodeCardChat({ card: "ask:p:q7", about: "vale asks: merge now?", moved: ["c", "c#0"] });
  const { chat, chatView, msg } = await setup([
    asked("a", 1, "Ship it"), answer("a", 2, "Shipped"),
    { ...asked("c", 3, "Why now?"), context: card }, answer("c", 4, "The release waits on it."),
  ]);
  expect(msg("a")).not.toBeNull();
  expect(msg("c")).toBeNull();
  expect(msg("c#0")).toBeNull();
  chat.threads.set("p", [...(chat.threads.get("p") ?? []), { ...asked("m", 5, "Taking our discussion to the main chat."), context: moved }] as never);
  const el = chatView(project);
  expect(el.querySelector('[data-msg="c"]')).toBeNull();
  const shown = el.querySelector<HTMLElement>('[data-msg="m"]');
  expect(shown).not.toBeNull();
  expect(el.textContent).toContain("From an Inbox card");
});

it("reads a new answer aloud from the open thread, where the person sees it", async () => {
  await setup([asked("a", 1, "First ask"), answer("a", 2, "Done")]);
  const body = () => (readNewReply.mock.calls.filter((c) => c[2] === "p:a#0").at(-1)![3] as () => Element | null)();
  document.body.innerHTML = '<div class="thread-panel"><div class="thread-list"><div data-msg="a#0"><div class="reply-body">Done</div></div></div></div>';
  expect(body()).toBe(document.querySelector(".reply-body"));
});

it("shows the viewer's own photo and name on their messages, also on ones drawn before they signed in", async () => {
  const signin = await import("../signin");
  const { msg } = await setup([asked("a", 1, "Ship it"), answer("a", 2, "Shipped")]);
  const row = () => { const who = msg("a")!.querySelector(".who")!; return [who.querySelector("b")!.textContent, who.querySelector(".who-you")?.textContent, who.querySelector(".msg-face img")?.getAttribute("src")]; };
  const photo = "data:image/png;base64,YW5h";
  app.call.mockImplementation((async (cmd: string) => (cmd === "auth_person" ? { user_id: "user_1", name: "Ana Lee", email: "ana@example.com", org: null, org_name: null } : cmd === "auth_photo" ? photo : null)) as never);
  try {
    expect(row()).toEqual(["You", undefined, undefined]);
    await signin.loadPerson();
    expect(row().slice(0, 2)).toEqual(["Ana Lee", "you"]);
    await new Promise((r) => setTimeout(r, 0));
    expect(row()).toEqual(["Ana Lee", "you", photo]);
  } finally {
    signin.resetSignIn();
    app.call.mockImplementation(async () => null);
  }
});

it("gives each agent's message the mark of what runs it, and a dot once it has left", async () => {
  const { msg } = await setup([{ ...asked("a", 1, "Ask cx-g"), cook: "cx-g" }, answer("a", 2, "Done")]);
  const face = () => msg("a#0")!.querySelector(".who > .msg-face")!;
  expect([face().getAttribute("aria-label"), !!face().querySelector("svg")]).toEqual(["Codex", true]);
  app.state.status.set("p", { kitchen_id: "k", agents: [] });
  expect([face().getAttribute("aria-label"), face().childElementCount]).toEqual(["Agent", 0]);
});

it("goes on playing a recording in a kept message while the chat redraws", async () => {
  const { msg } = await setup([asked("a", 1, "Hear lib-01JZZZZZZZZZZZZZZZZZZZZZZZ"), answer("a", 2, "Heard")]);
  const note = { id: "01JZZZZZZZZZZZZZZZZZZZZZZZ", kind: "audio", title: "Voice note 0:12", mime: "audio/mp4", size: 1000, excerpt: "", added_by: "AD", added_at: 1 };
  app.call.mockImplementation((async (cmd: string) => (cmd === "library_list" ? [note] : cmd === "library_content" ? { mime: "audio/mp4", data: "AAAA" } : null)) as never);
  const plays = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  try {
    await vi.waitFor(() => expect(msg("a")!.querySelector(".lib-audio-play")).not.toBeNull());
    msg("a")!.querySelector<HTMLButtonElement>(".lib-audio-play")!.click();
    await vi.waitFor(() => expect(plays).toHaveBeenCalled());
    const player = msg("a")!.querySelector("audio");
    expect(player?.getAttribute("src")).toBe("data:audio/mp4;base64,AAAA");
    expect(msg("a")!.querySelector("audio")).toBe(player);
  } finally {
    plays.mockRestore();
    app.call.mockImplementation(async () => null);
  }
});
