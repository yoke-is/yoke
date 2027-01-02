// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ call: vi.fn(), render: vi.fn(), onProjectReadable: vi.fn(), projectReadable: vi.fn(() => true), state: { relayUp: false, status: new Map<string, unknown>() } }));
vi.mock("./app", () => app);
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));
vi.mock("./chat", () => ({ replaceThread: vi.fn() }));
vi.mock("./context", () => ({ controlContext: vi.fn(), withContext: (el: HTMLElement) => el }));

const auth = vi.hoisted(() => ({ signedIn: vi.fn((_what: string, then: () => void) => then()), awaitsSignIn: () => false, signedInPerson: () => null }));
vi.mock("./signin", () => auth);

const { watchRelay, prepareInvite, roomFacts, heldRequests, memberAvatars, waitingCards, liveServerMove, liveServerMoveKey, PEEK_RETRY_MS } = await import("./room");

afterEach(() => vi.useRealTimers());

describe("room controls and the relay", () => {
  it("checks at launch and hourly, and redraws only when the answer changes", async () => {
    vi.useFakeTimers();
    app.state.relayUp = false;
    app.render.mockClear();
    app.call.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(true).mockResolvedValueOnce(true);
    watchRelay(1000);
    await vi.advanceTimersByTimeAsync(0);
    expect([app.state.relayUp, app.render.mock.calls.length]).toEqual([false, 0]);
    await vi.advanceTimersByTimeAsync(1000);
    expect([app.state.relayUp, app.render.mock.calls.length]).toEqual([true, 1]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(app.render).toHaveBeenCalledTimes(1);
    expect(app.call).toHaveBeenCalledWith("relay_up");
  });

  it("while the relay doesn't answer, asks again soon, backing off up to the hourly check", async () => {
    vi.useFakeTimers();
    app.state.relayUp = false;
    app.call.mockReset();
    app.call.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(false).mockResolvedValueOnce(true).mockResolvedValue(true);
    watchRelay(10_000, 1000);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(app.call).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1999);
    expect(app.call).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect([app.state.relayUp, app.call.mock.calls.length]).toEqual([true, 3]);
    // Up: back to the slow check.
    await vi.advanceTimersByTimeAsync(9999);
    expect(app.call).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(app.call).toHaveBeenCalledTimes(4);
  });
});

it("opening existing room controls neither signs in nor creates another room", async () => {
  app.call.mockReset(); auth.signedIn.mockClear();
  app.call.mockResolvedValue({ online: true, members: [], held: [] });
  await prepareInvite({ id: "existing", name: "Yoke" } as any);
  // It reads who has joined since, and nothing more; the invites are read when Share draws.
  expect(app.call.mock.calls).toEqual([["room_view", { id: "existing" }], ["room_act", { id: "existing", act: "refresh" }]]);
  expect(auth.signedIn).not.toHaveBeenCalled();
});
it("a task's move to the live server reads the room first, then moves it on the second press and says so", async () => {
  app.call.mockReset(); auth.signedIn.mockClear();
  let answer!: (r: unknown) => void;
  app.call.mockImplementation((cmd: string) => cmd === "room_view" ? new Promise((r) => (answer = r))
    : cmd === "room_move" ? Promise.resolve({ online: true, members: [], held: [], moved: true }) : Promise.resolve(null));
  const p = { id: "staging-move", name: "Yoke", kitchen: { host: "local" }, task_tracker: "beads" } as any;
  // While the room is being read there is nothing to press yet.
  expect([liveServerMove(p), liveServerMoveKey(p)]).toEqual([null, "unread"]);
  expect(app.call).toHaveBeenCalledWith("room_view", { id: "staging-move" });
  answer({ online: true, members: [], held: [], movable: true });
  await vi.waitFor(() => expect(liveServerMoveKey(p)).toBe("movable"));
  // Every step says what stays, since a task shows none of Share's note.
  const stays = " The project's tasks and chat stay on this Mac.";
  const button = () => liveServerMove(p)!.querySelector("button")!;
  expect(liveServerMove(p)!.textContent).toBe(`Move sharing to the live server${stays}`);
  const first = button();
  expect(first.textContent).toBe("Move sharing to the live server");
  first.click();
  expect(liveServerMoveKey(p)).toBe("confirming");
  const ask = liveServerMove(p)!;
  expect(ask.textContent).toBe(`Only sharing moves. It can't be moved back. Move sharing · Cancel${stays}`);
  expect(app.call).not.toHaveBeenCalledWith("room_move", expect.anything());
  [...ask.querySelectorAll("button")].find((b) => b.textContent === "Move sharing")!.click();
  expect(liveServerMoveKey(p)).toBe("moving");
  expect(liveServerMove(p)!.textContent).toBe(`Moving sharing to the live server…${stays}`);
  expect(button().disabled).toBe(true);
  await vi.waitFor(() => expect(liveServerMoveKey(p)).toBe("moved"));
  expect(app.call).toHaveBeenCalledWith("room_move", { id: "staging-move" });
  expect(liveServerMove(p)!.textContent).toBe(`Sharing moved to Yoke's live server.${stays}`);
});
it("Share says that the move is of sharing, and that the project's tasks and chat stay here", () => {
  app.call.mockReset();
  app.call.mockResolvedValue({ online: true, members: [], held: [], movable: true });
  const p = { id: "staging-share", name: "Yoke", kitchen: { host: "local" }, task_tracker: "beads" } as any;
  roomFacts(p);
  return vi.waitFor(() => {
    const note = [...roomFacts(p).querySelectorAll(".room-note")].find((n) => n.textContent!.includes("test server"))!;
    expect(note.textContent).toBe("This project is shared through Yoke's test server. Move sharing to Yoke's live server: everyone you let in keeps their access without a new link, and secret links you already sent still bring people in. The project's tasks and chat stay on this Mac. Move sharing to the live server");
  });
});
it("says the tasks and chat stay on this Mac only when that is where they are", async () => {
  app.call.mockReset();
  app.call.mockResolvedValue({ online: true, members: [], held: [], movable: true });
  const project = (id: string, host: string, task_tracker: string, chat = "jsonl") => ({ id, name: "Yoke", kitchen: { host }, task_tracker, storage: { chat } }) as any;
  const words = async (p: any) => {
    liveServerMove(p);
    await vi.waitFor(() => expect(liveServerMoveKey(p)).toBe("movable"));
    return liveServerMove(p)!.textContent;
  };
  expect(await words(project("stays-here", "local", "beads"))).toContain("The project's tasks and chat stay on this Mac.");
  const elsewhere = [project("on-imac", "imac", "beads"), project("in-linear", "local", "linear"), project("in-postgres", "local", "postgres"),
    project("chat-postgres", "local", "beads", "postgres"), project("chat-webdav", "local", "beads", "webdav")];
  for (const p of elsewhere) expect(await words(p)).toBe("Move sharing to the live server The project's tasks and chat stay where they are.");
  // Share's note and the result say it the same way.
  const note = [...roomFacts(elsewhere[0]).querySelectorAll(".room-note")].find((n) => n.textContent!.includes("test server"))!;
  expect(note.textContent).toContain("The project's tasks and chat stay where they are.");
  app.call.mockResolvedValue({ online: true, members: [], held: [], moved: true });
  const moved = project("moved-imac", "imac", "beads");
  liveServerMove(moved);
  await vi.waitFor(() => expect(liveServerMoveKey(moved)).toBe("moved"));
  expect(liveServerMove(moved)!.textContent).toBe("Sharing moved to Yoke's live server. The project's tasks and chat stay where they are.");
});
it("a task offers no move for a room that was never on the test server, or no room", async () => {
  app.call.mockReset();
  app.call.mockResolvedValueOnce({ online: true, members: [], held: [] }).mockResolvedValueOnce(null);
  const live = { id: "on-live", name: "Yoke" } as any;
  const none = { id: "no-room", name: "Yoke" } as any;
  liveServerMove(live);
  liveServerMove(none);
  await vi.waitFor(() => expect([liveServerMoveKey(live), liveServerMoveKey(none)]).toEqual(["none", "none"]));
  expect([liveServerMove(live), liveServerMove(none)]).toEqual([null, null]);
});
it("failed sharing-state reads show a retryable error without creating a room", async () => {
  app.call.mockReset(); auth.signedIn.mockClear(); app.call.mockRejectedValue(new Error("locked"));
  await prepareInvite({ id: "unreadable", name: "Yoke" } as any);
  expect(app.call.mock.calls.map(([cmd]) => cmd)).toEqual(["room_view"]);
  expect(auth.signedIn).not.toHaveBeenCalled();
});

it("shows the sharing-state read error in the invite controls", async () => {
  app.call.mockReset(); app.call.mockRejectedValue(new Error("Sharing store is locked"));
  const p = { id: "read-error", name: "Yoke" } as any;
  await prepareInvite(p);
  expect(roomFacts(p).textContent).toContain("Could not read this project's sharing state. Try again.");
  expect(roomFacts(p).textContent).not.toContain("Sharing store is locked");
  app.call.mockResolvedValue({ online: true, members: [], held: [] });
  await prepareInvite(p);
  expect(roomFacts(p).textContent).not.toContain("Could not read");
});
it("concurrent invite actions create a missing room only once", async () => {
  app.call.mockReset(); auth.signedIn.mockClear();
  let finish!: (view: any) => void;
  const pending = new Promise(resolve => { finish = resolve; });
  app.call.mockImplementation((cmd: string) => cmd === "room_view" ? Promise.resolve(null) : pending);
  const p = { id: "new-concurrent", name: "Yoke" } as any;
  await Promise.all([prepareInvite(p), prepareInvite(p)]);
  expect(app.call.mock.calls.filter(([cmd]) => cmd === "room_create")).toHaveLength(1);
  finish({ online: true, members: [], held: [] });
  await Promise.resolve();
});

it("a later successful read clears an earlier read error", async () => {
  const { listen } = await import("@tauri-apps/api/event");
  const { watchRooms } = await import("./room");
  vi.mocked(listen).mockClear();
  watchRooms();
  const changed = vi.mocked(listen).mock.calls.find(([name]) => name === "room-changed")![1] as (e: { payload: string }) => Promise<void>;
  app.call.mockReset(); app.call.mockRejectedValue(new Error("Sharing store is locked"));
  const p = { id: "read-then-ok", name: "Yoke" } as any;
  await prepareInvite(p);
  expect(roomFacts(p).textContent).toContain("Could not read this project's sharing state.");
  app.call.mockReset(); app.call.mockResolvedValue(null);
  await changed({ payload: p.id });
  expect(roomFacts(p).textContent).not.toContain("Could not read");
});

it("takes in what guests sent for a project's canvases once it can be read, and once it listens for more", async () => {
  const { listen } = await import("@tauri-apps/api/event");
  const { watchRooms } = await import("./room");
  let listening!: () => void;
  vi.mocked(listen).mockReset();
  vi.mocked(listen).mockImplementation((name) => new Promise((done) => { if (name === "room-canvas") listening = () => done(() => {}); }));
  app.onProjectReadable.mockReset();
  app.call.mockReset(); app.call.mockResolvedValue({ parts: [], cursors: [] });
  const takes = () => app.call.mock.calls.filter(([cmd]) => cmd === "room_canvas_take").map(([, a]) => a);
  watchRooms();
  const arrived = vi.mocked(listen).mock.calls.find(([name]) => name === "room-canvas")![1] as (e: { payload: string }) => void;
  await new Promise((done) => setTimeout(done));
  expect(app.onProjectReadable).not.toHaveBeenCalled();
  listening();
  await vi.waitFor(() => expect(app.onProjectReadable).toHaveBeenCalledTimes(1));
  // Too early: left for when it can be read.
  app.projectReadable.mockReturnValue(false);
  arrived({ payload: "shared" });
  await new Promise((done) => setTimeout(done, 50));
  expect(takes()).toEqual([]);
  app.onProjectReadable.mock.calls[0][0]("shared");
  await vi.waitFor(() => expect(takes()).toEqual([{ id: "shared" }]));
  app.projectReadable.mockReturnValue(true);
  arrived({ payload: "shared" });
  await vi.waitFor(() => expect(takes()).toHaveLength(2));
  vi.mocked(listen).mockReset();
});

describe("member avatars in the project header", () => {
  const p = { id: "avatars", name: "Site" } as Parameters<typeof memberAvatars>[0];
  it("draws nothing without a room, then one circle per admitted member, names on hover", async () => {
    app.call.mockReset();
    app.call.mockResolvedValueOnce({ online: true, held: [], members: [
      { id: "a", name: "Sam Ortiz", admitted: true }, { id: "b", name: "Wren Ito", admitted: false }, { id: "c", name: "Priya Nair", admitted: true },
    ] });
    app.state.relayUp = false;
    expect(memberAvatars(p)).toBeNull();
    expect(app.call).not.toHaveBeenCalled();
    app.state.relayUp = true;
    expect(memberAvatars(p)).toBeNull();
    const row = await vi.waitFor(() => { const el = memberAvatars(p); if (!el) throw new Error("no avatars yet"); return el; });
    const circles = [...row.querySelectorAll(".member-avatar")];
    expect(circles.map((c) => [c.textContent, c.getAttribute("title")])).toEqual([["SO", "Sam Ortiz"], ["PN", "Priya Nair"]]);
  });

  it("spells a member recorded as drodio as DROdio, on a circle, among those past the last one, and on what they asked", async () => {
    const member = (id: string, name: string) => ({ id, name, admitted: true });
    const crowd = [..."abcdefgh"].map((id) => member(id, `Guest ${id}`));
    app.state.relayUp = true;
    const pick = { open: () => {}, pressed: () => false };
    const drawn = async (id: string, members: object[]) => {
      app.call.mockReset();
      app.call.mockResolvedValue({ online: true, members, held: [{ id: "m1", member: "z", text: "hi", at: 1 }] });
      const q = { id, name: "Site" } as Parameters<typeof memberAvatars>[0];
      return vi.waitFor(() => { const el = memberAvatars(q, pick); if (!el) throw new Error("no avatars yet"); return [el.outerHTML, heldRequests([q as never])[0].who]; });
    };
    for (const [html, who] of [await drawn("first", [member("z", "drodio"), ...crowd]), await drawn("last", [...crowd, member("z", "drodio")])]) {
      expect(html).toContain("DROdio");
      expect(html).not.toContain("drodio");
      expect(who).toBe("DROdio");
    }
  });

  it("opens a member's panel from their circle, and marks the open one as pressed", async () => {
    app.call.mockReset();
    app.call.mockResolvedValue({ online: true, held: [], members: [
      { id: "a", name: "Sam Ortiz", admitted: true }, { id: "c", name: "Priya Nair", admitted: true },
    ] });
    app.state.relayUp = true;
    const q = { id: "pick", name: "Site" } as Parameters<typeof memberAvatars>[0];
    const picked: string[] = [];
    const pick = { open: (m: { id: string }) => picked.push(m.id), pressed: (m: { id: string }) => m.id === "c" };
    const row = await vi.waitFor(() => { const el = memberAvatars(q, pick); if (!el) throw new Error("no avatars yet"); return el; });
    const circles = [...row.querySelectorAll<HTMLButtonElement>("button.member-avatar")];
    expect(circles.map((c) => [c.textContent, c.getAttribute("aria-label"), c.getAttribute("title"), c.getAttribute("aria-pressed")])).toEqual([
      ["SO", "Sam Ortiz", "About Sam Ortiz", "false"], ["PN", "Priya Nair", "About Priya Nair", "true"],
    ]);
    circles[1].click();
    expect(picked).toEqual(["c"]);
    expect(memberAvatars(q)!.querySelector("button")).toBeNull();
  });

  it("shows a member's photo in place of their initials, there and in Invite people, also while they wait to be let in", async () => {
    app.call.mockReset();
    app.call.mockImplementation(async (cmd: string, { photo }: { photo?: string } = {}) => {
      if (cmd === "person_photo") return photo === "https://img.clerk.com/gone" ? null : `data:${photo}`;
      if (cmd === "room_view") return { online: true, held: [], members: [
        { id: "a", name: "Sam Ortiz", admitted: true, photo: "https://img.clerk.com/sam" }, { id: "b", name: "Wren Ito", admitted: false, photo: "https://img.clerk.com/wren" },
        { id: "c", name: "Priya Nair", admitted: true, photo: "https://img.clerk.com/gone" }, { id: "d", name: "Bo Chen", admitted: true, photo: null },
      ] };
      return cmd === "room_domains" ? null : [];
    });
    app.state.relayUp = true;
    const q = { id: "photos", name: "Site" } as Parameters<typeof memberAvatars>[0];
    const face = (el: ParentNode) => el.querySelector(".member-avatar img")?.getAttribute("src") ?? el.querySelector(".member-avatar")!.textContent;
    const header = () => [...memberAvatars(q)!.querySelectorAll(".member-avatar")].map((c) => [c.getAttribute("aria-label"), c.querySelector("img")?.getAttribute("src") ?? c.textContent]);
    const people = () => [...roomFacts(q).querySelectorAll(".share-person")].map((r) => [r.querySelector(".share-person-name")!.textContent, face(r)]);
    await vi.waitFor(() => expect(header()).toEqual([["Sam Ortiz", "data:https://img.clerk.com/sam"], ["Priya Nair", "PN"], ["Bo Chen", "BC"]]));
    await vi.waitFor(() => expect(people()).toEqual([
      ["Sam Ortiz", "data:https://img.clerk.com/sam"], ["Wren Ito", "data:https://img.clerk.com/wren"], ["Priya Nair", "PN"], ["Bo Chen", "BC"],
    ]));
  });
});

it("tells the project's creator how someone with no name came in, beside that person alone", async () => {
  app.call.mockReset();
  const at = new Date(new Date().getFullYear(), 11, 3, 15).getTime();
  app.call.mockImplementation(async (cmd: string) => {
    if (cmd === "room_view") return { online: true, held: [], came: { b: { by: "address", at } }, members: [
      { id: "a", name: "Sam Ortiz", admitted: true }, { id: "b", name: "Someone with no name", admitted: true },
    ] };
    return [];
  });
  app.state.relayUp = true;
  const q = { id: "came", name: "Site" } as Parameters<typeof roomFacts>[0];
  memberAvatars(q);
  const rows = () => [...roomFacts(q).querySelectorAll(".share-person")].map((r) => [r.querySelector(".share-person-name")!.textContent, r.querySelector(".share-person-came")?.textContent ?? null]);
  await vi.waitFor(() => expect(rows()).toEqual([["Sam Ortiz", null], ["Someone with no name", "Joined by email invite on Dec 3"]]));
});

it("a header read refused while the swarm is being prepared is tried again at the next redraw", async () => {
  vi.useFakeTimers();
  app.state.relayUp = true;
  app.call.mockReset();
  const p = { id: "preparing", name: "Site" } as Parameters<typeof memberAvatars>[0];
  app.call.mockRejectedValueOnce({ kind: "preparing", message: "This project's swarm is being prepared. Try again shortly." });
  app.call.mockResolvedValue({ online: true, held: [], members: [{ id: "a", name: "Sam Ortiz", admitted: true }] });
  expect(memberAvatars(p)).toBeNull();
  await vi.advanceTimersByTimeAsync(0);
  memberAvatars(p);
  await vi.advanceTimersByTimeAsync(0);
  expect(memberAvatars(p)?.textContent).toBe("SO");
});

it("a header read that fails leaves Invite people's read alone and tries again later", async () => {
  vi.useFakeTimers();
  app.state.relayUp = true;
  app.call.mockReset();
  const p = { id: "failing", name: "Site" } as Parameters<typeof memberAvatars>[0];
  app.call.mockRejectedValueOnce({ kind: "failed", message: "The relay did not answer." });
  app.call.mockResolvedValue({ online: true, held: [], members: [{ id: "a", name: "Sam Ortiz", admitted: true }] });
  expect(memberAvatars(p)).toBeNull();
  await vi.advanceTimersByTimeAsync(0);
  expect(memberAvatars(p)).toBeNull();
  expect(app.call).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(PEEK_RETRY_MS);
  memberAvatars(p);
  await vi.advanceTimersByTimeAsync(0);
  expect(memberAvatars(p)!.textContent).toBe("SO");
  expect(roomFacts(p).textContent).not.toContain("Could not read");
});

it("past five members, one more circle counts the rest and names them", async () => {
  vi.useRealTimers();
  app.state.relayUp = true;
  app.call.mockReset();
  const names = ["Sam Ortiz", "Priya Nair", "Bo Chen", "Ada Lovelace", "Kenji Sato", "Lena Fischer", "Omar Haddad"];
  app.call.mockResolvedValue({ online: true, held: [], members: names.map((name, i) => ({ id: `m${i}`, name, admitted: true })) });
  const p = { id: "seven", name: "Site" } as Parameters<typeof memberAvatars>[0];
  memberAvatars(p);
  const row = await vi.waitFor(() => { const el = memberAvatars(p); if (!el) throw new Error("no avatars yet"); return el; });
  const last = [...row.querySelectorAll(".member-avatar")].at(-1)!;
  expect(row.querySelectorAll(".member-avatar")).toHaveLength(6);
  expect([last.textContent, last.getAttribute("title"), last.getAttribute("aria-label")]).toEqual(["+2", "Lena Fischer, Omar Haddad", "2 more: Lena Fischer, Omar Haddad"]);
});

it("the header's read never holds off a room change's read", async () => {
  vi.useRealTimers();
  app.state.relayUp = true;
  app.call.mockReset();
  let answer!: (v: unknown) => void;
  app.call.mockImplementationOnce(() => new Promise((r) => (answer = r)));
  app.call.mockResolvedValue({ online: true, held: [], members: [{ id: "n", name: "New Person", admitted: true }] });
  const p = { id: "racing", name: "Site" } as Parameters<typeof memberAvatars>[0];
  memberAvatars(p);
  // Invite people's read starts while the header's is still out, and is not dropped.
  roomFacts(p);
  await vi.waitFor(() => expect(app.call).toHaveBeenCalledTimes(2));
  answer({ online: true, held: [], members: [{ id: "o", name: "Old Read", admitted: true }] });
  await vi.waitFor(() => expect(memberAvatars(p)!.textContent).toBe("NP"));
});

it("someone waiting to join is a card in the host's chat with Admit and Remove, gone once handled", async () => {
  const p = { id: "waiting", name: "Sparkle" } as Parameters<typeof waitingCards>[0];
  const photo = "https://img.clerk.com/waiting";
  const room = (admitted: boolean) => ({ online: true, held: [], members: [{ id: "u1", name: "Sam Ortiz", admitted: true }, { id: "u2", name: "Wren Ito", photo, admitted, role: "viewer" }] });
  app.call.mockReset();
  app.call.mockImplementation((cmd: string) => Promise.resolve(cmd === "person_photo" ? "data:waiting" : cmd === "room_act" ? room(true) : room(false)));
  app.state.relayUp = true;
  const cards = await vi.waitFor(() => { const c = waitingCards(p); if (!c.length) throw new Error("not read yet"); return c; });
  expect(cards.map((c) => c.querySelector("h3")?.lastChild?.textContent)).toEqual(["Wren Ito is waiting to join"]);
  await vi.waitFor(() => expect(waitingCards(p)[0].querySelector("h3 .member-avatar img")?.getAttribute("src")).toBe("data:waiting"));
  const buttons = [...cards[0].querySelectorAll("button")];
  expect(buttons.map((b) => b.textContent)).toEqual(["Admit Wren Ito", "Remove"]);
  expect(buttons.map((b) => b.classList.contains("danger"))).toEqual([false, true]);
  buttons[0].click();
  await vi.waitFor(() => expect(waitingCards(p)).toEqual([]));
  expect(app.call).toHaveBeenCalledWith("room_act", { id: "waiting", act: "admit", member: "u2" });
});

it("someone already let in who asks again says so on their card, before Admit", async () => {
  const p = { id: "asked-again", name: "Sparkle" } as Parameters<typeof waitingCards>[0];
  app.call.mockReset();
  app.call.mockImplementation((cmd: string) => Promise.resolve(cmd === "person_photo" ? null : { online: true, held: [], members: [{ id: "u2", name: "Wren Ito", admitted: false, role: "collaborator", asked_again: true }] }));
  app.state.relayUp = true;
  const cards = await vi.waitFor(() => { const c = waitingCards(p); if (!c.length) throw new Error("not read yet"); return c; });
  expect(cards[0].getAttribute("aria-label")).toBe("Wren Ito asked to join again");
  expect(cards[0].querySelector(".question")?.textContent).toContain("They were in before. Check with them that it's them before you admit them.");
});

it("a Viewer's card says only the role: a Viewer has no messages to wait", async () => {
  const p = { id: "waiting-viewer", name: "Sparkle" } as Parameters<typeof waitingCards>[0];
  app.call.mockReset();
  app.call.mockResolvedValue({ online: true, held: [], members: [{ id: "v", name: "Bo Chen", admitted: false, role: "viewer" }, { id: "c", name: "Ada", admitted: false, role: "collaborator" }] });
  app.state.relayUp = true;
  const cards = await vi.waitFor(() => { const c = waitingCards(p); if (!c.length) throw new Error("not read yet"); return c; });
  expect(cards.map((c) => c.querySelector("p")?.textContent)).toEqual(["As Viewer.", "As Collaborator. Their messages wait until you admit them. Then those to agents wait for your Approve, and those only to people go in the chat."]);
  // With no agents, nothing waits for Approve.
  app.state.status.set(p.id, { kitchen_id: "", agents: [] });
  const bare = waitingCards({ ...p, folder: "/s", kitchen: { host: "local", name: "no-swarm:s" } });
  expect(bare[1].querySelector("p")?.textContent).toBe("As Collaborator. Their messages wait until you admit them.");
});

it("a guest sees no one else's request to join", async () => {
  const p = { id: "waiting-guest", name: "Sparkle" } as Parameters<typeof waitingCards>[0];
  app.call.mockReset();
  app.call.mockResolvedValue({ online: true, held: [], members: [{ id: "u2", name: "Wren Ito", admitted: false }] });
  Object.assign(app.state, { relayUp: true, role: "guest" });
  expect(waitingCards(p)).toEqual([]);
  expect(app.call).not.toHaveBeenCalled();
  Object.assign(app.state, { role: undefined });
});

it("someone asking to join has the colour they keep once they're in", async () => {
  const p = { id: "asks", name: "Sparkle" } as Parameters<typeof waitingCards>[0];
  app.call.mockReset();
  app.call.mockImplementation((cmd: string) => Promise.resolve(cmd === "person_photo" ? null : { online: true, held: [], members: [{ id: "u2", name: "Wren", admitted: false }], requests: [{ member: "u2", name: "Wren Ito", email: "w@example.com", status: "open" }] }));
  app.state.relayUp = true;
  const cards = await vi.waitFor(() => { const c = waitingCards(p); if (c.length < 2) throw new Error("not read yet"); return c; });
  const [asks, waits] = cards.map((c) => c.querySelector<HTMLElement>("h3 .member-avatar")!.style.getPropertyValue("--ring"));
  expect(asks).toMatch(/^var\(--ring-/);
  expect(asks).toBe(waits);
});
