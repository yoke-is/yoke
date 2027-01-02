// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { Project } from "./logic";

const app = vi.hoisted(() => ({ call: vi.fn(), render: vi.fn(), onProjectReadable: vi.fn(), state: { relayUp: true, projects: [] } }));
vi.mock("./app", () => app);
const events = vi.hoisted(() => ({ listen: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => events);
vi.mock("./chat", () => ({ replaceThread: vi.fn() }));
vi.mock("./context", () => ({ controlContext: vi.fn(), withContext: (el: HTMLElement) => el }));
/** Runs what waits on the Sign in step, as signing in again does. */
let signedInAgain: () => void = () => {};
vi.mock("./signin", () => ({
  signedIn: (_purpose: string, action: () => void) => action(),
  signInAgain: (e: unknown, _what: string, then: () => void) => {
    if ((e as { kind?: string })?.kind !== "auth") return false;
    signedInAgain = then;
    return true;
  },
  awaitsSignIn: () => false,
  signedInPerson: () => null,
}));
const { roomFacts, prepareInvite, shareAs, watchRooms, COPIED_MS } = await import("./room");
const { controlContext } = await import("./context");
const { called, onCalled, onUsed } = await import("./called");
const { featureOf } = await import("./usageLogic");
const { letIn, mayBeShared, waitingCards } = await import("./room");

const message = "Sharing is busy right now. Wait a minute, then try again.";
const throttle = { kind: "sharing_throttled", message };
const openRoom = { online: true, members: [], held: [] };
/** The dialog with an open room where Yoke emails each Email invite, as invite i1, then i2 and so on.
 *  Withdrawing one fails with `fail`, or finds it `used` already. */
function emails(fail?: unknown, used = false) {
  let n = 0;
  answers.mockImplementation(async (cmd: string) => {
    if (cmd === "room_view") return openRoom;
    if (cmd === "room_invite_email") return `i${++n}`;
    if (cmd === "room_link_revoke" && fail) throw fail;
    if (cmd === "room_link_revoke") return used;
    return null;
  });
}
/** The Withdraw button in the row of the invite emailed to `to`. */
const withdrawButton = (to: string) =>
  [...document.querySelectorAll(".share-person.invited")]
    .find((r) => r.querySelector(".share-person-name")?.textContent === to)
    ?.querySelector<HTMLButtonElement>("button");
const project = (id: string): Project => ({ id, name: "Site", folder: "/work", kitchen: { host: "local", name: "site" } });
const find = (label: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === label);
/** Email invite's button, whatever it says right now (Sending…, Sent). */
const sendButton = () => document.querySelector<HTMLButtonElement>("button.share-send")!;
function mount(p: Project, bead?: string, canvas?: string) {
  const draw = () => document.body.replaceChildren(roomFacts(p, bead, canvas));
  app.render.mockImplementation(draw);
  draw();
}

/** What each test answers, by command. The app reads the secret links and the invite history
 *  in one `room_invites` call; tests answer them as "room_links" and "room_history". Like the
 *  relay, a link made or revoked here shows in the next read. */
const answers = vi.fn();
type Made = { id: string; role: string };
let made: Made[] = [];
let gone = new Set<string>();
beforeEach(() => {
  app.call.mockReset();
  app.render.mockReset();
  answers.mockReset();
  made = [];
  gone = new Set();
  app.call.mockImplementation(async (cmd: string, a: { link?: string }) => {
    if (cmd === "room_link") {
      const l = (await answers(cmd, a)) as Made | null;
      if (l) made = [...made.filter((x) => x.role !== l.role), l];
      return l;
    }
    if (cmd === "room_link_revoke") {
      const r = await answers(cmd, a);
      if (a.link) gone.add(a.link);
      return r;
    }
    if (cmd !== "room_invites") return answers(cmd, a);
    const [listed, history] = await Promise.all([answers("room_links", a), answers("room_history", a)]);
    const kept = ((listed ?? []) as Made[]).filter((l) => !made.some((m) => m.role === l.role));
    return { links: [...kept, ...made].filter((l) => !gone.has(l.id)), history: history ?? [] };
  });
});
afterEach(() => { document.body.replaceChildren(); vi.unstubAllGlobals(); });

it("shows a plain sharing error and Retry, retries once, then clears the error on success", async () => {
  let room: typeof openRoom | null = null;
  let attempts = 0;
  let finish!: () => void;
  answers.mockImplementation(async (cmd: string) => {
    if (cmd === "room_view") return room;
    if (cmd === "room_create") {
      attempts++;
      if (attempts === 1) throw throttle;
      await new Promise<void>((resolve) => { finish = resolve; });
      return (room = openRoom);
    }
    return null;
  });
  mount(project("sharing-throttled-create"));
  await vi.waitFor(() => expect(find("Invite someone to this project")).toBeDefined());
  find("Invite someone to this project")!.click();
  await vi.waitFor(() => expect(document.querySelector(".room-note")?.textContent).toContain(message));
  expect(document.body.textContent).not.toMatch(/429|HTTP|rate_limited|relay answered/);
  const retry = find("Retry");
  expect(retry).toBeDefined();
  retry!.click();
  retry!.click();
  expect(attempts).toBe(2);
  expect(retry!.disabled).toBe(true);
  finish();
  await vi.waitFor(() => expect(find("Copy secret link")?.disabled).toBe(false));
  expect(find("Retry")).toBeUndefined();
  expect(document.querySelector(".room-note")).toBeNull();
});

const link = (role: string, joined: number | null = 0) => ({ id: `l-${role}`, role, url: `https://example.test/join/r#k=K&i=${role}`, created: 1, joined });
/** A row of the invite history, by its title. */
const row = (title: string) => [...document.querySelectorAll<HTMLElement>(".share-invite")].find((r) => r.querySelector(".share-invite-title")?.textContent === title);
const inRow = (title: string, label: string) => [...(row(title)?.querySelectorAll("button") ?? [])].find((b) => b.getAttribute("aria-label") === label);
const select = (label: string) => document.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!;
function choose(label: string, value: string) {
  const pick = select(label);
  pick.value = value;
  pick.dispatchEvent(new Event("change"));
}
/** The role picked for the next invite. */
const picked = () => document.querySelector<HTMLInputElement>(".share-role input:checked")!.value;
function pickRole(role: string) {
  const pick = document.querySelector<HTMLInputElement>(`.share-role input[value="${role}"]`)!;
  pick.checked = true;
  pick.dispatchEvent(new Event("change"));
}
/** Pick a role and press Copy secret link. */
function create(role: string) {
  pickRole(role);
  find("Copy secret link")!.click();
}

it("retries a throttled secret link for its role and copies it opening on the card it was shared from", async () => {
  const copy = vi.fn(async () => {});
  vi.stubGlobal("navigator", { clipboard: { writeText: copy } });
  let attempts = 0;
  answers.mockImplementation(async (cmd: string, a: { role: string }) => {
    if (cmd === "room_view") return openRoom;
    if (cmd === "room_links") return [];
    if (cmd === "room_link") {
      if (++attempts === 1) throw throttle;
      return link(a.role);
    }
    return null;
  });
  const p = project("sharing-throttled-link");
  mount(p, "card-7");
  await vi.waitFor(() => expect(find("Copy secret link")?.disabled).toBe(false));
  create("viewer");
  await vi.waitFor(() => expect(find("Retry")).toBeDefined());
  expect(copy).not.toHaveBeenCalled();
  expect(find("Copy secret link")).toBeDefined();
  // Retry makes the link that failed, whatever is picked by then for the next one.
  pickRole("owner");
  find("Retry")!.click();
  await vi.waitFor(() => expect(copy).toHaveBeenCalledWith("https://example.test/join/r#k=K&i=viewer&b=card-7"));
  expect(app.call.mock.calls.filter(([cmd]) => cmd === "room_link")).toEqual([
    ["room_link", { id: p.id, role: "viewer", name: p.name, lasts: null }], ["room_link", { id: p.id, role: "viewer", name: p.name, lasts: null }],
  ]);
  await vi.waitFor(() => expect(row("Viewer secret link")?.querySelector(".share-copied")?.textContent).toBe("Copied"));
  expect(find("Retry")).toBeUndefined();
  // The line names the link copied, not the role picked since.
  expect([picked(), document.querySelector(".share-next")?.textContent?.split(".")[0]]).toEqual(["owner", "Viewer link copied"]);
});

it("opens on the role a button asks for, for the link and the email alike, and on the usual one after that", async () => {
  vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn(async () => {}) } });
  answers.mockImplementation(async (cmd: string, a: { role: string }) => (cmd === "room_view" ? openRoom : cmd === "room_link" ? link(a.role) : cmd === "room_links" ? [] : cmd === "room_invite_email" ? "i1" : null));
  const p = project("sharing-opened-as");
  shareAs(p.id, "owner");
  mount(p);
  await vi.waitFor(() => expect(find("Copy secret link")?.disabled).toBe(false));
  expect(picked()).toBe("owner");
  find("Copy secret link")!.click();
  await vi.waitFor(() => expect(app.call).toHaveBeenCalledWith("room_link", { id: p.id, role: "owner", name: p.name, lasts: null }));
  const to = document.querySelector<HTMLInputElement>('.share input[type="email"]')!;
  to.value = "sam@example.com";
  to.dispatchEvent(new Event("input"));
  sendButton().click();
  await vi.waitFor(() => expect(app.call).toHaveBeenCalledWith("room_invite_email", expect.objectContaining({ role: "owner" })));
  shareAs(p.id, null);
  app.render();
  expect(picked()).toBe("collaborator");
  // A role the person picked is theirs, over a button's too: opening Share the usual way keeps it.
  shareAs(p.id, "owner");
  app.render();
  pickRole("viewer");
  shareAs(p.id, null);
  app.render();
  expect(picked()).toBe("viewer");
});

it("keeps the role the person picked when a button opens Share on its own and it closes untouched", async () => {
  answers.mockImplementation(async (cmd: string) => (cmd === "room_view" ? openRoom : cmd === "room_links" ? [] : null));
  const p = project("sharing-picked-before");
  const open = (role: "owner" | null) => { shareAs(p.id, role); app.render(); };
  shareAs(p.id, null);
  mount(p);
  await vi.waitFor(() => expect(find("Copy secret link")?.disabled).toBe(false));
  pickRole("viewer");
  // Pressed twice, the button's own role isn't taken for the person's.
  open("owner");
  open("owner");
  expect(picked()).toBe("owner");
  open(null);
  expect(picked()).toBe("viewer");
  open(null);
  expect(picked()).toBe("viewer");
});

it("leads with who to invite as, each role with what it can do, and one main action", async () => {
  vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn(async () => {}) } });
  answers.mockImplementation(async (cmd: string, a: { role: string }) => (cmd === "room_view" ? openRoom : cmd === "room_link" ? link(a.role) : cmd === "room_links" ? [] : null));
  const p = project("sharing-form");
  mount(p);
  await vi.waitFor(() => expect(find("Copy secret link")?.disabled).toBe(false));
  expect([...document.querySelectorAll("button")].filter((b) => b.textContent === "Copy secret link")).toHaveLength(1);
  expect(find("Copy secret link")!.className).toContain("primary");
  expect([...document.querySelectorAll(".share-role")].map((r) => [...r.querySelectorAll("span")].map((x) => x.textContent))).toEqual([
    ["Admin", "Full access"],
    ["Team lead", "Can add, like a Collaborator for now"],
    ["Collaborator", "Can add, can't delete"],
    ["Viewer", "Can only view"],
  ]);
  expect(document.querySelectorAll(".btn.primary")).toHaveLength(1);
  // The rest is folded: the first card alone is open.
  expect(document.querySelector(".share")!.firstElementChild!.querySelector("h3")!.textContent).toBe("Invite people");
  expect([...document.querySelectorAll<HTMLDetailsElement>(".share details")].map((d) => [d.querySelector("summary")!.textContent, d.open])).toEqual([["Link settings: new links never expire", false]]);
  expect(picked()).toBe("collaborator");
  pickRole("lead");
  app.render();
  expect(picked()).toBe("lead");
  find("Copy secret link")!.click();
  await vi.waitFor(() => expect(row("Team lead secret link")).toBeDefined());
  expect(app.call).toHaveBeenCalledWith("room_link", { id: p.id, role: "lead", name: p.name, lasts: null });
});

it("makes one link however often Create is pressed while it is being made", async () => {
  vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn(async () => {}) } });
  let answer!: (v: unknown) => void;
  answers.mockImplementation(async (cmd: string) => (cmd === "room_view" ? openRoom : cmd === "room_link" ? new Promise((r) => (answer = r)) : cmd === "room_links" ? [] : null));
  mount(project("sharing-create-once"));
  await vi.waitFor(() => expect(find("Copy secret link")?.disabled).toBe(false));
  create("viewer");
  await vi.waitFor(() => expect(find("Getting the link…")?.getAttribute("aria-disabled")).toBe("true"));
  find("Getting the link…")!.click();
  answer(link("viewer"));
  await vi.waitFor(() => expect(find("Copied")?.getAttribute("aria-disabled")).toBe("false"));
  expect(app.call.mock.calls.filter(([cmd]) => cmd === "room_link")).toHaveLength(1);
  expect(row("Viewer secret link")).toBeDefined();
});

it("says so when the role already had a link, which keeps its own length", async () => {
  const copy = vi.fn(async () => {});
  vi.stubGlobal("navigator", { clipboard: { writeText: copy } });
  answers.mockImplementation(async (cmd: string, a: { role: string }) =>
    cmd === "room_view" ? openRoom : cmd === "room_links" ? [link("owner", 2)] : cmd === "room_link" ? link(a.role, null) : null,
  );
  mount(project("sharing-already"));
  await vi.waitFor(() => expect(row("Admin secret link")).toBeDefined());
  choose("Secret link expiry", "3600000");
  create("owner");
  await vi.waitFor(() => expect(document.querySelector(".room-note")?.textContent?.trim()).toBe("Admin already had a secret link, so no new one was made. It never expires. You can change that in Invite history."));
  expect(copy).toHaveBeenCalledWith("https://example.test/join/r#k=K&i=owner");
  expect(document.querySelectorAll(".share-invite")).toHaveLength(1);
  // Said too when that link couldn't be copied.
  copy.mockRejectedValueOnce(new Error("NotAllowedError"));
  document.querySelector<HTMLButtonElement>(".share-create")!.click();
  await vi.waitFor(() => expect(document.querySelector(".room-note")?.textContent).toMatch(/^Admin already had a secret link, so no new one was made\. .*Couldn't copy\./));
});

it("each link's row copies and revokes that link alone, and says who joined only when someone did", async () => {
  const copy = vi.fn(async () => {});
  vi.stubGlobal("navigator", { clipboard: { writeText: copy } });
  const entry = (role: string, people: string[]) => ({ id: `l-${role}`, role, reusable: true, created: 1, expires: null, status: "active", revoked: null, by: "host", revoked_by: null, people });
  let revoked = false;
  let reread!: () => void;
  answers.mockImplementation(async (cmd: string) => {
    if (cmd === "room_view") return { ...openRoom, members: [{ id: "user_bo", name: "Bo", admitted: true }, { id: "user_cy", name: "Cy", admitted: true }] };
    if (cmd === "room_links") return [link("owner", 1), link("collaborator", 3), link("lead", null), link("viewer", 0)];
    if (cmd === "room_history") {
      if (revoked) await new Promise<void>((r) => (reread = r));
      return [entry("owner", ["user_bo"]), entry("collaborator", ["user_cy"]), entry("lead", []), entry("viewer", [])];
    }
    if (cmd === "room_link_revoke") revoked = true;
    return null;
  });
  const p = project("sharing-links");
  mount(p);
  await vi.waitFor(() => expect(document.querySelectorAll(".share-invite")).toHaveLength(4));
  const joined = (title: string) => [...row(title)!.querySelectorAll(".share-invite-people .share-person-name, .share-joined")].map((e) => e.textContent);
  expect(joined("Admin secret link")).toEqual(["Bo"]);
  expect(joined("Collaborator secret link")).toEqual(["Cy", "2 more joined"]);
  expect(joined("Team lead secret link")).toEqual(["Couldn't check who joined."]);
  expect(joined("Viewer secret link")).toEqual([]);
  expect(document.body.textContent).not.toContain("No one yet");
  inRow("Viewer secret link", "Copy Viewer secret link")!.click();
  await vi.waitFor(() => expect(copy).toHaveBeenCalledWith("https://example.test/join/r#k=K&i=viewer"));
  inRow("Admin secret link", "Revoke Admin secret link")!.click();
  await vi.waitFor(() => expect(document.querySelector(".room-note")?.textContent).toContain("Admin link revoked."));
  expect(app.call.mock.calls.filter(([cmd]) => cmd === "room_link_revoke")).toEqual([["room_link_revoke", { id: p.id, link: "l-owner" }]]);
  // Before the next read answers, the row already says so and offers nothing more.
  expect(reread).toBeDefined();
  expect(row("Admin secret link")!.querySelector(".share-invite-state")!.textContent).toBe("Revoked by you");
  expect(row("Admin secret link")!.querySelectorAll("button, select")).toHaveLength(0);
  expect(inRow("Collaborator secret link", "Revoke Collaborator secret link")).toBeDefined();
});

it("the history starts folded, and stays as the host leaves it when a link is made", async () => {
  vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn(async () => {}) } });
  answers.mockImplementation(async (cmd: string, a: { role: string }) => (cmd === "room_view" ? openRoom : cmd === "room_links" ? [link("owner")] : cmd === "room_link" ? link(a.role) : null));
  mount(project("sharing-fold"));
  const fold = () => document.querySelector<HTMLDetailsElement>(".share-history")!;
  await vi.waitFor(() => expect(fold()).not.toBeNull());
  expect(fold().open).toBe(false);
  create("viewer");
  await vi.waitFor(() => expect(row("Viewer secret link")).toBeDefined());
  expect(fold().open).toBe(false);
  fold().open = true;
  fold().dispatchEvent(new Event("toggle"));
  app.render();
  create("lead");
  await vi.waitFor(() => expect(row("Team lead secret link")).toBeDefined());
  expect(fold().open).toBe(true);
});

it("after a copy the button reads Copied for a moment, and a line says what to do with the link", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => void vi.useRealTimers());
  const copy = vi.fn(async () => {});
  vi.stubGlobal("navigator", { clipboard: { writeText: copy } });
  answers.mockImplementation(async (cmd: string, a: { role: string }) => (cmd === "room_view" || cmd === "room_act" ? openRoom : cmd === "room_links" ? [] : cmd === "room_link" ? link(a.role) : null));
  const settle = () => vi.advanceTimersByTimeAsync(0);
  const p = project("sharing-next-step");
  mount(p);
  await settle();
  const main = () => document.querySelector(".share-create")!.textContent;
  const next = () => document.querySelector('.share-next[role="status"]')?.textContent;
  expect([main(), next()]).toEqual(["Copy secret link", undefined]);
  create("viewer");
  await settle();
  const said = "Viewer link copied. Paste it in a message to whoever you're inviting: anyone who opens it joins as Viewer. It works until you revoke it.";
  expect([main(), next()]).toEqual(["Copied", said]);
  await vi.advanceTimersByTimeAsync(2000);
  expect([main(), next()]).toEqual(["Copy secret link", said]);
  // The same link refused right after a copy: neither may still say it was copied.
  document.querySelector<HTMLButtonElement>(".share-create")!.click();
  await settle();
  expect(main()).toBe("Copied");
  copy.mockRejectedValueOnce(new Error("NotAllowedError"));
  document.querySelector<HTMLButtonElement>(".share-create")!.click();
  await settle();
  expect([main(), next()]).toEqual(["Copy secret link", undefined]);
  create("viewer");
  await settle();
  expect(next()).toBe(said);
  // Another role's button isn't the one that was pressed; the line still names the link copied.
  pickRole("owner");
  expect([main(), next()]).toEqual(["Copy secret link", said]);
  // Share opened again within that moment starts afresh.
  pickRole("viewer");
  document.querySelector<HTMLButtonElement>(".share-create")!.click();
  await settle();
  expect([main(), next()]).toEqual(["Copied", said]);
  void prepareInvite(p);
  app.render();
  await settle();
  expect([main(), next()]).toEqual(["Copy secret link", undefined]);
  pickRole("owner");
  // A refused copy never reads Copied, and opens the history to select the link in.
  copy.mockRejectedValue(new Error("NotAllowedError"));
  document.querySelector<HTMLButtonElement>(".share-create")!.click();
  await settle();
  expect([main(), next()]).toEqual(["Copy secret link", undefined]);
  expect(document.querySelector<HTMLDetailsElement>(".share-history")!.open).toBe(true);
  expect(document.querySelector<HTMLInputElement>(".share-url")!.value).toBe("https://example.test/join/r#k=K&i=owner");
});

it("says which role's link was copied when another is picked while it is being made", async () => {
  vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn(async () => {}) } });
  let answer!: (v: unknown) => void;
  answers.mockImplementation(async (cmd: string) => (cmd === "room_view" ? openRoom : cmd === "room_links" ? [] : cmd === "room_link" ? new Promise((r) => (answer = r)) : null));
  mount(project("sharing-switch-midway"));
  await vi.waitFor(() => expect(find("Copy secret link")?.disabled).toBe(false));
  create("owner");
  await vi.waitFor(() => expect(answer).toBeDefined());
  pickRole("viewer");
  answer(link("owner"));
  await vi.waitFor(() => expect(document.querySelector(".share-next")?.textContent).toMatch(/^Admin link copied\..* joins as Admin\./));
  expect([picked(), find("Copied")]).toEqual(["viewer", undefined]);
});

it("copying a role's link again says nothing about a length unless the host picked one", async () => {
  const soon = Date.now() + 7 * 86_400_000;
  vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn(async () => {}) } });
  answers.mockImplementation(async (cmd: string) => (cmd === "room_view" ? openRoom : cmd === "room_links" ? [{ ...link("viewer", 1), expires: soon }] : cmd === "room_link" ? { ...link("viewer", null), expires: soon } : null));
  mount(project("sharing-copy-again"));
  await vi.waitFor(() => expect(row("Viewer secret link")).toBeDefined());
  create("viewer");
  await vi.waitFor(() => expect(document.querySelector(".share-next")?.textContent).toContain("It stops working "));
  expect(document.querySelector(".room-note")).toBeNull();
});

it("a links read that started before Create doesn't undo the new link", async () => {
  vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn(async () => {}) } });
  let answer!: (v: unknown) => void;
  answers.mockImplementation(async (cmd: string, a: { role: string }) => {
    if (cmd === "room_view") return openRoom;
    if (cmd === "room_links") return new Promise((r) => (answer = r));
    if (cmd === "room_link") return link(a.role);
    return cmd === "room_act" ? openRoom : null;
  });
  mount(project("sharing-race"));
  // The host makes a link while the first read is still out.
  await vi.waitFor(() => expect(answer).toBeDefined());
  create("viewer");
  await vi.waitFor(() => expect(inRow("Viewer secret link", "Revoke Viewer secret link")).toBeDefined());
  answer([]);
  await new Promise((r) => setTimeout(r, 20));
  expect(inRow("Viewer secret link", "Revoke Viewer secret link")).toBeDefined();
});

it("a failed invites read keeps the live links' rows, says it couldn't check who joined, and offers Try again", async () => {
  let fail = false;
  answers.mockImplementation(async (cmd: string) => {
    if (cmd === "room_view") return openRoom;
    if (cmd === "room_links") {
      if (fail) throw { kind: "failed", message: "Sharing can't list links right now." };
      return [link("owner", 0)];
    }
    return cmd === "room_act" ? openRoom : null;
  });
  const p = project("sharing-read-fails");
  mount(p);
  await vi.waitFor(() => expect(row("Admin secret link")).toBeDefined());
  expect(row("Admin secret link")!.querySelector(".share-joined")).toBeNull();
  fail = true;
  const { prepareInvite } = await import("./room");
  await prepareInvite(p);
  await vi.waitFor(() => expect(find("Try again")).toBeDefined());
  expect(document.body.textContent).toContain("Sharing can't list links right now.");
  expect(inRow("Admin secret link", "Revoke Admin secret link")).toBeDefined();
  expect(row("Admin secret link")!.querySelector(".share-joined")!.textContent).toBe("Couldn't check who joined.");
  fail = false;
  find("Try again")!.click();
  await vi.waitFor(() => expect(find("Try again")).toBeUndefined());
});

it("a held message from someone not listed yet reads who has joined, once", async () => {
  answers.mockImplementation(async (cmd: string) =>
    cmd === "room_view" ? { ...openRoom, held: [{ member: "user_new", id: "c1", text: "hi" }] } : cmd === "room_links" ? [] : cmd === "room_act" ? { ...openRoom, held: [{ member: "user_new", id: "c1", text: "hi" }] } : null,
  );
  const p = project("sharing-unlisted");
  mount(p);
  await vi.waitFor(() => expect(app.call).toHaveBeenCalledWith("room_act", { id: p.id, act: "refresh" }));
  app.render();
  app.render();
  expect(app.call.mock.calls.filter(([cmd]) => cmd === "room_act")).toHaveLength(1);
});

it("names the stored recipient on a held message, and Approve sends it or Deny declines it", async () => {
  const p = project("sharing-held-recipient");
  answers.mockImplementation(async (cmd: string) => cmd === "room_view" ? {
    ...openRoom,
    members: [{ id: "user_sam", name: "Sam", role: "collaborator", admitted: true }],
    held: [{ member: "user_sam", id: "m1", text: "Please review the chart.", cook: "app" }],
  } : cmd === "room_links" ? [] : null);
  mount(p);
  await vi.waitFor(() => expect(find("Approve")).toBeDefined());
  expect(document.querySelector(".room-held")?.textContent).toContain("Sam → @app");
  // One an older Yoke held has no time to show.
  expect(document.querySelector(".room-held-since")).toBeNull();
  expect(document.body.textContent).toContain("wait for your Approve before any agent starts on them");
  find("Approve")!.click();
  expect(app.call).toHaveBeenCalledWith("room_act", { id: p.id, act: "approve", member: "user_sam", msg: "m1" });
  find("Deny")!.click();
  expect(app.call).toHaveBeenCalledWith("room_act", { id: p.id, act: "discard", member: "user_sam", msg: "m1" });
});

it("shows a held message's picture between its words, never its data", async () => {
  const p = project("sharing-held-picture");
  const picture = "data:image/png;base64,iVBORw0KGgo=";
  answers.mockImplementation(async (cmd: string) => cmd === "room_view" ? {
    ...openRoom,
    members: [{ id: "user_sam", name: "Sam", role: "collaborator", admitted: true }],
    held: [{ member: "user_sam", id: "m1", text: `The totals overlap\n\n![Totals.png](${picture})`, cook: "app" }],
  } : cmd === "room_links" ? [] : null);
  mount(p);
  await vi.waitFor(() => expect(document.querySelector(".room-held img")?.getAttribute("src")).toBe(picture));
  expect(document.querySelector(".room-held")!.textContent).toBe("Sam → @app: The totals overlapTotals.png Approve · Deny");
});

it("says how long a held message has waited", async () => {
  const p = project("sharing-held-since");
  const at = Date.now() - 3 * 3_600_000;
  answers.mockImplementation(async (cmd: string) => cmd === "room_view" ? {
    ...openRoom,
    members: [{ id: "user_sam", name: "Sam", role: "collaborator", admitted: true }],
    held: [{ member: "user_sam", id: "m1", text: "hi", held_at: at }],
  } : cmd === "room_links" ? [] : null);
  mount(p);
  await vi.waitFor(() => expect(document.querySelector(".room-held-since")?.textContent).toBe("held 3 h ago"));
  expect(document.querySelector(".room-held")?.textContent).toContain("held 3 h ago · Approve");
  // The clock tick redraws it from this.
  expect(document.querySelector<HTMLElement>(".room-held-since")!.dataset.heldAt).toBe(String(at));
});

it("a person held in two projects, or held again after being listed, reads who has joined each time", async () => {
  let listed = false;
  const view = () => ({ ...openRoom, members: listed ? [{ id: "user_both", name: "Bo", role: "collaborator", admitted: false }] : [], held: [{ member: "user_both", id: "c1", text: "hi" }] });
  answers.mockImplementation(async (cmd: string) => (cmd === "room_view" || cmd === "room_act" ? view() : cmd === "room_links" ? [] : null));
  const refreshes = (id: string) => app.call.mock.calls.filter(([cmd, a]) => cmd === "room_act" && a.id === id).length;
  const first = project("sharing-held-a");
  const second = project("sharing-held-b");
  mount(first);
  await vi.waitFor(() => expect(refreshes(first.id)).toBe(1));
  mount(second);
  await vi.waitFor(() => expect(refreshes(second.id)).toBe(1));
  // Listed (opening the dialog reads again), then removed: a new held message reads again,
  // besides the read that opening the dialog makes.
  mount(first);
  listed = true;
  await prepareInvite(first);
  await vi.waitFor(() => expect(document.body.textContent).toContain("Bo"));
  expect(refreshes(first.id)).toBe(2);
  listed = false;
  await prepareInvite(first);
  await vi.waitFor(() => expect(refreshes(first.id)).toBe(4));
});

it("has no Open, Check for guests, Close room or Hold setting: every room asks before a message goes", async () => {
  answers.mockImplementation(async (cmd: string) => (cmd === "room_view" ? { ...openRoom } : cmd === "room_links" ? [] : null));
  const p = project("sharing-plain");
  mount(p);
  await vi.waitFor(() => expect(find("Copy secret link")?.disabled).toBe(false));
  const text = document.body.textContent!;
  for (const gone of ["Open ·", "Check for guests", "Close room", "Hold guest messages", "Works once"]) expect(text).not.toContain(gone);
  expect(document.querySelector("input[type=checkbox]")).toBeNull();
  expect(find("Stop holding")).toBeUndefined();
});

it("does not offer a sharing Retry for an identity refusal", async () => {
  answers.mockImplementation(async (cmd: string) => {
    if (cmd === "room_view") return null;
    if (cmd === "room_create") throw { kind: "failed", message: "Sign out and log in again." };
    return null;
  });
  mount(project("sharing-identity-refused"));
  await vi.waitFor(() => expect(find("Invite someone to this project")).toBeDefined());
  find("Invite someone to this project")!.click();
  await vi.waitFor(() => expect(document.querySelector(".room-note")?.textContent).toContain("Sign out"));
  expect(find("Retry")).toBeUndefined();
});

it("tells a host the relay no longer counts as the owner that guests can't reach the project, with no invite to copy", async () => {
  answers.mockImplementation(async (cmd: string) => (cmd === "room_view" ? { ...openRoom, online: false, cut_off: true } : null));
  mount(project("cut-off"));
  await vi.waitFor(() => expect(document.body.textContent).toContain("The people you invited can't reach this project: sharing doesn't recognize your signed-in account. Log in as whoever shared it and reopen Yoke; if that's you, use Report a problem."));
  expect(document.body.textContent).not.toContain("Connecting");
  expect(find("Copy secret link")).toBeUndefined();
});

it("keeps the role pick across redraws, and lists each person with their role", async () => {
  const room = {
    ...openRoom,
    members: [
      { id: "user_a", name: "Ada", admitted: true, role: "viewer" },
      { id: "user_b", name: "Bo", admitted: false, role: "owner" },
      { id: "user_c", name: "Cy", admitted: true },
    ],
  };
  answers.mockImplementation(async (cmd: string) => (cmd === "room_view" ? room : cmd === "room_links" ? [] : null));
  const p = project("sharing-roles");
  mount(p);
  await vi.waitFor(() => expect(document.querySelector<HTMLInputElement>(".share-role input")?.disabled).toBe(false));
  expect(picked()).toBe("collaborator");
  pickRole("viewer");
  app.render();
  expect(picked()).toBe("viewer");
  const people = [...document.querySelectorAll(".share-person")].map((r) =>
    [...r.children].map((c) => c.textContent),
  );
  // A member listed before roles existed reads as Collaborator; only one still waiting can be admitted.
  expect(people).toEqual([
    ["A", "Ada", "Viewer", "Remove"],
    ["B", "Bo", "Admin", "Admit Bo", "Remove"],
    ["C", "Cy", "Collaborator", "Remove"],
  ]);
  expect(controlContext).toHaveBeenCalledWith("Admit Bo as Admin", p);
});

it("Email invite is a button that says Sending… while it goes and Sent once the relay emailed it", async () => {
  let went: (invite: string) => void = () => {};
  answers.mockImplementation(async (cmd: string) => {
    if (cmd === "room_view") return openRoom;
    if (cmd === "room_invite_email") return new Promise((r) => (went = r));
    return null;
  });
  const p = project("sharing-email-button");
  mount(p);
  await vi.waitFor(() => expect(sendButton()?.disabled).toBe(false));
  const b = () => sendButton();
  // A button, not a link.
  expect(b().classList.contains("link")).toBe(false);
  expect(b().type).toBe("submit");
  const box = () => document.querySelector<HTMLInputElement>("input.room-email")!;
  box().value = "ada@example.com";
  b().focus();
  b().click();
  await vi.waitFor(() => expect(b().textContent).toBe("Sending…"));
  expect(b().getAttribute("aria-disabled")).toBe("true");
  // The redrawn button keeps a keyboard user's focus.
  await vi.waitFor(() => expect(document.activeElement).toBe(b()));
  // A second press while it goes sends nothing more.
  b().click();
  went("i1");
  await vi.waitFor(() => expect(b().textContent).toBe("Sent"));
  expect(b().getAttribute("aria-disabled")).toBe("false");
  expect(answers.mock.calls.filter(([cmd]) => cmd === "room_invite_email")).toHaveLength(1);
});

it("keeps the next address typed while an invite goes, without saying Sent beside it", async () => {
  let went: (invite: string) => void = () => {};
  answers.mockImplementation(async (cmd: string) => {
    if (cmd === "room_view") return openRoom;
    if (cmd === "room_invite_email") return new Promise((r) => (went = r));
    return null;
  });
  const p = project("sharing-email-next-draft");
  mount(p);
  await vi.waitFor(() => expect(sendButton()?.disabled).toBe(false));
  const box = () => document.querySelector<HTMLInputElement>("input.room-email")!;
  box().value = "ada@example.com";
  box().dispatchEvent(new Event("input"));
  sendButton().click();
  await vi.waitFor(() => expect(sendButton().textContent).toBe("Sending…"));
  box().value = "bo@example.com";
  box().dispatchEvent(new Event("input"));
  went("i1");
  await vi.waitFor(() => expect(document.querySelector(".share-sent")?.textContent).toBe("Emailed to ada@example.com"));
  expect(box().value).toBe("bo@example.com");
  expect(sendButton().textContent).toBe("Email invite");
});

it("clears the address it sent, and Sent goes back to Email invite after a moment", async () => {
  emails();
  const p = project("sharing-email-sent-expires");
  mount(p);
  await vi.waitFor(() => expect(sendButton()?.disabled).toBe(false));
  const box = () => document.querySelector<HTMLInputElement>("input.room-email")!;
  box().value = "ada@example.com";
  box().dispatchEvent(new Event("input"));
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  try {
    sendButton().click();
    for (let i = 0; i < 20 && sendButton().textContent !== "Sent"; i++) await vi.advanceTimersByTimeAsync(0);
    expect(sendButton().textContent).toBe("Sent");
    expect(box().value).toBe("");
    vi.advanceTimersByTime(COPIED_MS - 1);
    expect(sendButton().textContent).toBe("Sent");
    vi.advanceTimersByTime(1);
    expect(sendButton().textContent).toBe("Email invite");
  } finally {
    vi.useRealTimers();
  }
});

it("typing the next address takes Sent away at once", async () => {
  emails();
  const p = project("sharing-email-sent-typing");
  mount(p);
  await vi.waitFor(() => expect(sendButton()?.disabled).toBe(false));
  const box = () => document.querySelector<HTMLInputElement>("input.room-email")!;
  box().value = "ada@example.com";
  sendButton().click();
  await vi.waitFor(() => expect(sendButton().textContent).toBe("Sent"));
  box().value = "b";
  box().dispatchEvent(new Event("input"));
  expect(sendButton().textContent).toBe("Email invite");
  expect(sendButton().classList.contains("sent")).toBe(false);
});

/** What the app answers when the relay couldn't email an invite, now withdrawn. */
const notEmailed = { kind: "invite_not_emailed", message: "Yoke couldn't email the invite, so its link was turned off. You can send a new one yourself." };
const note = () => document.querySelector(".room-note");
const copyInvite = () => [...document.querySelectorAll<HTMLButtonElement>(".room-note button")].find((b) => b.textContent === "Copy invite link");
const invited = () => [...document.querySelectorAll(".share-person.invited")].map((r) => [...r.children].map((c) => c.textContent));

it("says an invite couldn't be emailed, and copies a new one's link for the host to send", async () => {
  const copy = vi.fn(async () => {});
  vi.stubGlobal("navigator", { clipboard: { writeText: copy } });
  let fail: unknown = notEmailed;
  answers.mockImplementation(async (cmd: string) => {
    if (cmd === "room_view") return openRoom;
    if (cmd === "room_invite_email") throw fail;
    if (cmd === "room_invite") return { id: "i2", link: "https://example.test/join/r#i=once" };
    if (cmd === "room_link_revoke") return false;
    return null;
  });
  const p = project("sharing-email-failed");
  mount(p, "card-2", "c2");
  await vi.waitFor(() => expect(sendButton()?.disabled).toBe(false));
  pickRole("viewer");
  document.querySelector<HTMLInputElement>("input.room-email")!.value = "bo@example.com";
  sendButton().click();
  await vi.waitFor(() => expect(note()?.textContent).toBe("Yoke couldn't email the invite, so its link was turned off. You can send a new one yourself. Copy invite link"));
  expect(note()?.getAttribute("role")).toBe("alert");
  expect(sendButton().textContent).toBe("Email invite");
  expect(sendButton().getAttribute("aria-disabled")).toBe("false");
  expect(document.querySelector(".share-sent")).toBeNull();
  expect(invited()).toEqual([]);
  copyInvite()!.click();
  await vi.waitFor(() => expect(note()?.textContent).toContain("Invite link copied. Send it only to bo@example.com: whoever opens it first can ask to join."));
  expect(app.call).toHaveBeenCalledWith("room_invite", { id: p.id, name: "Site", role: "viewer", bead: "card-2", canvas: "c2" });
  expect(copy).toHaveBeenCalledWith("https://example.test/join/r#i=once");
  expect(copyInvite()).toBeUndefined();
  // The copied one can be withdrawn as an emailed one can.
  expect(invited()).toEqual([["bo@example.com", "Viewer", "Link copied", ""]]);
  withdrawButton("bo@example.com")!.click();
  await vi.waitFor(() => expect(app.call).toHaveBeenCalledWith("room_link_revoke", { id: p.id, link: "i2" }));
  await vi.waitFor(() => expect(invited()).toEqual([]));
  // Any other refusal offers no link: it would be refused the same way.
  fail = { kind: "stopped", message: "Everything is stopped. Resume to invite someone." };
  document.querySelector<HTMLInputElement>("input.room-email")!.value = "bo@example.com";
  sendButton().click();
  await vi.waitFor(() => expect(note()?.textContent).toContain("Everything is stopped."));
  expect(copyInvite()).toBeUndefined();
});

it("keeps offering the invite link when making it fails, and shows a link the clipboard refused", async () => {
  vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn(async () => { throw new Error("refused"); }) } });
  let made: unknown = null;
  let refused = { kind: "auth", message: "Sign in again." };
  answers.mockImplementation(async (cmd: string) => {
    if (cmd === "room_view") return openRoom;
    if (cmd === "room_invite_email") throw notEmailed;
    if (cmd === "room_invite") {
      if (!made) throw refused;
      return made;
    }
    return null;
  });
  mount(project("sharing-email-failed-twice"));
  await vi.waitFor(() => expect(sendButton()?.disabled).toBe(false));
  document.querySelector<HTMLInputElement>("input.room-email")!.value = "bo@example.com";
  sendButton().click();
  await vi.waitFor(() => expect(copyInvite()).toBeDefined());
  copyInvite()!.click();
  await vi.waitFor(() => expect(note()?.textContent).toContain("Making an invite link…"));
  // The Sign in step comes up: cancelling it leaves the offer as it was.
  await vi.waitFor(() => expect(copyInvite()).toBeDefined());
  expect(note()?.textContent).toContain("Yoke couldn't email the invite,");
  // Signed in again and refused the same way: the error shows, with the offer still there.
  signedInAgain();
  await vi.waitFor(() => expect(note()?.textContent).toContain("Sign in again."));
  expect(copyInvite()).toBeDefined();
  refused = { kind: "failed", message: "Yoke can't reach the sharing service." };
  copyInvite()!.click();
  await vi.waitFor(() => expect(note()?.textContent).toContain("Yoke can't reach the sharing service."));
  made = { id: "i2", link: "https://example.test/join/r#i=once" };
  copyInvite()!.click();
  await vi.waitFor(() => expect(note()?.textContent).toContain("Couldn't copy the invite link. Select it here instead: https://example.test/join/r#i=once"));
  expect(invited()).toEqual([["bo@example.com", "Collaborator", "Link made", ""]]);
});

it("stops saying a secret link was copied once an invite link is copied, or refused, after it", async () => {
  const copy = vi.fn(async () => {});
  vi.stubGlobal("navigator", { clipboard: { writeText: copy } });
  answers.mockImplementation(async (cmd: string) => {
    if (cmd === "room_view") return openRoom;
    if (cmd === "room_links") return [link("viewer")];
    if (cmd === "room_link") return link("viewer");
    if (cmd === "room_invite_email") throw notEmailed;
    if (cmd === "room_invite") return { id: "i2", link: "https://example.test/join/r#i=once" };
    return null;
  });
  mount(project("sharing-copied-then-invite"));
  const next = () => document.querySelector(".share-next")?.textContent;
  for (const said of ["Invite link copied.", "Couldn't copy the invite link."]) {
    await vi.waitFor(() => expect(sendButton()?.disabled).toBe(false));
    pickRole("viewer");
    document.querySelector<HTMLButtonElement>(".share-create")!.click();
    await vi.waitFor(() => expect(next()).toContain("Viewer link copied"));
    document.querySelector<HTMLInputElement>("input.room-email")!.value = "bo@example.com";
    sendButton().click();
    await vi.waitFor(() => expect(copyInvite()).toBeDefined());
    expect(next()).toContain("Viewer link copied");
    if (said.startsWith("Couldn't")) copy.mockRejectedValueOnce(new Error("refused"));
    copyInvite()!.click();
    await vi.waitFor(() => expect(note()?.textContent).toContain(said));
    expect(next()).toBeUndefined();
    expect(document.querySelector(".share-create")!.textContent).toBe("Copy secret link");
  }
});

it("a secret link copied from its row ends the note about an invite link copied before, but not one still to be copied", async () => {
  const copy = vi.fn(async () => {});
  vi.stubGlobal("navigator", { clipboard: { writeText: copy } });
  answers.mockImplementation(async (cmd: string) => {
    if (cmd === "room_view") return openRoom;
    if (cmd === "room_links") return [link("owner")];
    if (cmd === "room_invite_email") throw notEmailed;
    if (cmd === "room_invite") return { id: "i2", link: "https://example.test/join/r#i=once" };
    return null;
  });
  mount(project("sharing-invite-then-copied"));
  const invite = async (said: string) => {
    await vi.waitFor(() => expect(sendButton()?.disabled).toBe(false));
    document.querySelector<HTMLInputElement>("input.room-email")!.value = "bo@example.com";
    sendButton().click();
    await vi.waitFor(() => expect(copyInvite()).toBeDefined());
    copyInvite()!.click();
    await vi.waitFor(() => expect(note()?.textContent).toContain(said));
  };
  const copyRow = async () => {
    await vi.waitFor(() => expect(inRow("Admin secret link", "Copy Admin secret link")).toBeDefined());
    inRow("Admin secret link", "Copy Admin secret link")!.click();
    await vi.waitFor(() => expect(document.querySelector(".share-next")?.textContent).toContain("Admin link copied"));
  };
  await invite("Invite link copied.");
  await copyRow();
  expect(note()).toBeNull();
  copy.mockRejectedValueOnce(new Error("refused"));
  await invite("Couldn't copy the invite link.");
  await copyRow();
  // The only place that link is shown.
  expect(note()?.textContent).toContain("https://example.test/join/r#i=once");
});

it("takes the invite link offer away once another error takes its note's place", async () => {
  vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn(async () => { throw new Error("refused"); }) } });
  let down = false;
  answers.mockImplementation(async (cmd: string) => {
    if (cmd === "room_view" && down) throw { kind: "failed", message: "gone" };
    if (cmd === "room_view") return openRoom;
    if (cmd === "room_links") return [link("owner")];
    if (cmd === "room_link") return link("owner");
    if (cmd === "room_invite_email") throw notEmailed;
    return null;
  });
  const p = project("sharing-offer-replaced");
  mount(p);
  const fail = async () => {
    await vi.waitFor(() => expect(sendButton()?.disabled).toBe(false));
    document.querySelector<HTMLInputElement>("input.room-email")!.value = "bo@example.com";
    sendButton().click();
    await vi.waitFor(() => expect(copyInvite()).toBeDefined());
  };
  await fail();
  inRow("Admin secret link", "Copy Admin secret link")!.click();
  await vi.waitFor(() => expect(note()?.textContent).toContain("Couldn't copy. Select the link in Invite history and copy it."));
  expect(copyInvite()).toBeUndefined();
  await fail();
  vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn(async () => {}) } });
  // Only a picked expiry makes the link already there worth a note.
  choose("Secret link expiry", "86400000");
  create("owner");
  await vi.waitFor(() => expect(note()?.textContent).toContain("already"));
  expect(copyInvite()).toBeUndefined();
  await fail();
  down = true;
  watchRooms();
  const changed = events.listen.mock.calls.filter(([name]) => name === "room-changed").at(-1)![1] as (e: { payload: string }) => Promise<void>;
  await changed({ payload: p.id });
  await vi.waitFor(() => expect(note()?.textContent).toContain("Could not read this project's sharing state."));
  expect(copyInvite()).toBeUndefined();
});

it("offers no invite link beside the note of another action that ends after the send failed", async () => {
  let refuse: (e: unknown) => void = () => {};
  let revoked: () => void = () => {};
  answers.mockImplementation(async (cmd: string) => {
    if (cmd === "room_view") return openRoom;
    if (cmd === "room_links") return [link("owner")];
    if (cmd === "room_invite_email") return new Promise((_, no) => (refuse = no));
    if (cmd === "room_link_revoke") return new Promise((r) => (revoked = () => r(false)));
    return null;
  });
  mount(project("sharing-offer-overlap"));
  await vi.waitFor(() => expect(row("Admin secret link")).toBeDefined());
  document.querySelector<HTMLInputElement>("input.room-email")!.value = "bo@example.com";
  sendButton().click();
  await vi.waitFor(() => expect(sendButton().textContent).toBe("Sending…"));
  inRow("Admin secret link", "Revoke Admin secret link")!.click();
  refuse(notEmailed);
  await vi.waitFor(() => expect(copyInvite()).toBeDefined());
  revoked();
  await vi.waitFor(() => expect(note()?.textContent).toContain("Admin link revoked."));
  expect(copyInvite()).toBeUndefined();
});

it("makes one invite link however often Copy invite link is pressed while it is made", async () => {
  vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn(async () => {}) } });
  let made: (v: unknown) => void = () => {};
  answers.mockImplementation(async (cmd: string) => {
    if (cmd === "room_view") return openRoom;
    if (cmd === "room_invite_email") throw notEmailed;
    if (cmd === "room_invite") return new Promise((r) => (made = r));
    return null;
  });
  mount(project("sharing-copy-twice"));
  await vi.waitFor(() => expect(sendButton()?.disabled).toBe(false));
  document.querySelector<HTMLInputElement>("input.room-email")!.value = "bo@example.com";
  sendButton().click();
  await vi.waitFor(() => expect(copyInvite()).toBeDefined());
  const button = copyInvite()!;
  button.click();
  button.click();
  await vi.waitFor(() => expect(note()?.textContent).toContain("Making an invite link…"));
  expect(copyInvite()).toBeUndefined();
  made({ id: "i2", link: "https://example.test/join/r#i=once" });
  await vi.waitFor(() => expect(invited()).toEqual([["bo@example.com", "Collaborator", "Link copied", ""]]));
  expect(answers.mock.calls.filter(([cmd]) => cmd === "room_invite")).toHaveLength(1);
});

it("says an Admit's invite couldn't be emailed, keeps the request, and copies a Viewer link to send", async () => {
  const copy = vi.fn(async () => {});
  vi.stubGlobal("navigator", { clipboard: { writeText: copy } });
  const asking = { ...openRoom, requests: [{ member: "u9", name: "Cy", email: "cy@example.com", status: "open" }] };
  answers.mockImplementation(async (cmd: string) => {
    if (cmd === "room_view") return asking;
    if (cmd === "room_join_request") throw { kind: "invite_not_emailed", message: "Yoke couldn't email them the invite, so its link was turned off and their request is open again. You can send a new one yourself." };
    if (cmd === "room_invite") return { id: "i3", link: "https://example.test/join/r#i=cy" };
    return null;
  });
  const p = project("sharing-admit-failed");
  mount(p);
  const admit = () => [...document.querySelectorAll<HTMLButtonElement>(".share-person.request button")].find((b) => b.textContent === "Admit Cy");
  await vi.waitFor(() => expect(admit()).toBeDefined());
  admit()!.click();
  await vi.waitFor(() => expect(note()?.textContent).toContain("their request is open again."));
  expect(admit()).toBeDefined();
  copyInvite()!.click();
  await vi.waitFor(() => expect(copy).toHaveBeenCalledWith("https://example.test/join/r#i=cy"));
  expect(app.call).toHaveBeenCalledWith("room_invite", { id: p.id, name: "Site", role: "viewer" });
});

it.each([
  ["viewer", "a Viewer invite", "They're let in when they use it.", "they're let in when they use it"],
  ["collaborator", "a Collaborator invite", "They're a Collaborator, so once they use it they wait for your Admit again.", "once they use it they wait for your Admit again"],
  ["owner", "an Admin invite", "They're an Admin, so once they use it they wait for your Admit again.", "once they use it they wait for your Admit again"],
])("shows a member asking to get back in, and invites them as the %s they are", async (role, invite, then, tip) => {
  const copy = vi.fn(async () => {});
  vi.stubGlobal("navigator", { clipboard: { writeText: copy } });
  const asking = {
    ...openRoom,
    members: [{ id: "u9", name: "Cy", role, admitted: true }],
    requests: [{ member: "u9", name: "Cy", email: "cy@example.com", status: "open", back: true, item: null }],
  };
  answers.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === "room_view") return asking;
    if (cmd === "room_join_request" && args?.act === "admit") throw { kind: "invite_not_emailed", message: "Not emailed." };
    if (cmd === "room_invite") return { id: "i3", link: "https://example.test/join/r#i=cy" };
    return null;
  });
  const p = project(`sharing-back-in-${role}`);
  mount(p);
  const row = () => document.querySelector(".share-person.request");
  const press = (words: string) => [...row()!.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === words)!.click();
  await vi.waitFor(() => expect(row()?.textContent).toContain("cy@example.comAsked to get back in"));
  const [card] = waitingCards(p);
  expect(card!.querySelector("h3")!.textContent).toContain("Cy asked to get back in");
  expect(card!.querySelector(".question")!.textContent).toBe(
    `cy@example.com. They're in this project already, but the Mac they're on can't open it. Admit sends them ${invite}. ${then}`,
  );
  expect(controlContext).toHaveBeenCalledWith(`Send Cy ${invite}; ${tip}`, p);
  // An invite that can't be emailed is offered as a link in that role too, never a lower one.
  press("Admit Cy");
  await vi.waitFor(() => expect(copyInvite()).toBeDefined());
  copyInvite()!.click();
  await vi.waitFor(() => expect(copy).toHaveBeenCalled());
  expect(app.call).toHaveBeenCalledWith("room_invite", { id: p.id, name: "Site", role });
  press("Dismiss");
  await vi.waitFor(() => expect(note()?.textContent).toContain("Dismissed Cy's request to get back in."));
});

it("emails an invite with the picked role, and asks for an address first", async () => {
  emails();
  const p = project("sharing-email");
  mount(p, "card-2");
  await vi.waitFor(() => expect(sendButton()?.disabled).toBe(false));
  pickRole("owner");
  sendButton().click();
  expect(app.call.mock.calls.some(([cmd]) => cmd === "room_invite_email")).toBe(false);
  document.querySelector<HTMLInputElement>("input.room-email")!.value = " ada@example.com ";
  sendButton().click();
  const sent = () => document.querySelector(".share-sent")?.textContent;
  await vi.waitFor(() => expect(sent()).toBe("Emailed to ada@example.com"));
  expect(app.call).toHaveBeenCalledWith("room_invite_email", { id: p.id, name: "Site", email: "ada@example.com", role: "owner", bead: "card-2" });
  expect(invited()).toEqual([["ada@example.com", "Admin", "Emailed", ""]]);
  // It stays: through redraws and the next sharing action, which clears the dialog's note.
  app.render();
  sendButton().click();
  document.querySelector<HTMLInputElement>("input.room-email")!.value = "bo@example.com";
  sendButton().click();
  await vi.waitFor(() => expect(sent()).toBe("Emailed to bo@example.com"));
  expect(invited()).toEqual([["ada@example.com", "Admin", "Emailed", ""], ["bo@example.com", "Admin", "Emailed", ""]]);
  expect(document.querySelector(".room-note")).toBeNull();
  // The same address again is another invite, and the first one's link still works: both stay.
  pickRole("viewer");
  document.querySelector<HTMLInputElement>("input.room-email")!.value = "ada@example.com";
  sendButton().click();
  await vi.waitFor(() => expect(invited()).toEqual([
    ["ada@example.com", "Admin", "Emailed", ""],
    ["bo@example.com", "Admin", "Emailed", ""],
    ["ada@example.com", "Viewer", "Emailed", ""],
  ]));
});

it("withdraws an emailed invite from its row, so its link stops working", async () => {
  emails();
  const p = project("sharing-email-withdraw");
  mount(p);
  await vi.waitFor(() => expect(sendButton()?.disabled).toBe(false));
  const sent = () => document.querySelector(".share-sent")?.textContent;
  const rows = () => [...document.querySelectorAll(".share-person.invited .share-person-name")].map((c) => c.textContent);
  for (const to of ["ada@example.com", "bo@example.com"]) {
    document.querySelector<HTMLInputElement>("input.room-email")!.value = to;
    sendButton().click();
    await vi.waitFor(() => expect(sent()).toBe(`Emailed to ${to}`));
  }
  const withdraw = (to: string) => withdrawButton(to)!;
  // An earlier one: its own invite goes, and the line about the latest stays.
  withdraw("ada@example.com").click();
  await vi.waitFor(() => expect(rows()).toEqual(["bo@example.com"]));
  expect(app.call).toHaveBeenCalledWith("room_link_revoke", { id: p.id, link: "i1" });
  expect(document.querySelector(".room-note")?.textContent).toContain("The Collaborator invite to ada@example.com no longer works.");
  expect(sent()).toBe("Emailed to bo@example.com");
  // The latest: its line goes too, rather than saying it was emailed as if it still worked.
  withdraw("bo@example.com").click();
  await vi.waitFor(() => expect(rows()).toEqual([]));
  expect(app.call).toHaveBeenCalledWith("room_link_revoke", { id: p.id, link: "i2" });
  expect(sent()).toBeUndefined();
});

it("keeps an invite's row when it couldn't be withdrawn, and says so", async () => {
  emails(throttle);
  mount(project("sharing-email-withdraw-fails"));
  await vi.waitFor(() => expect(sendButton()?.disabled).toBe(false));
  document.querySelector<HTMLInputElement>("input.room-email")!.value = "ada@example.com";
  sendButton().click();
  await vi.waitFor(() => expect(withdrawButton("ada@example.com")).toBeDefined());
  withdrawButton("ada@example.com")!.click();
  await vi.waitFor(() => expect(document.querySelector(".room-note")?.textContent).toContain(message));
  expect(withdrawButton("ada@example.com")).toBeDefined();
  expect(document.querySelector(".share-sent")?.textContent).toBe("Emailed to ada@example.com");
});

it("says when someone had already used the invite it withdraws, since that doesn't take them out", async () => {
  emails(undefined, true);
  mount(project("sharing-email-withdraw-used"));
  await vi.waitFor(() => expect(sendButton()?.disabled).toBe(false));
  document.querySelector<HTMLInputElement>("input.room-email")!.value = "ada@example.com";
  sendButton().click();
  await vi.waitFor(() => expect(withdrawButton("ada@example.com")).toBeDefined());
  withdrawButton("ada@example.com")!.click();
  await vi.waitFor(() => expect(document.querySelector(".room-note")?.textContent).toContain("The Collaborator invite to ada@example.com was already used. To take out whoever used it, use Remove under People."));
  expect(withdrawButton("ada@example.com")).toBeUndefined();
});

it("says the invite was emailed when Yoke sent it itself", async () => {
  emails();
  const p = project("sharing-email-sent");
  mount(p);
  await vi.waitFor(() => expect(sendButton()?.disabled).toBe(false));
  document.querySelector<HTMLInputElement>("input.room-email")!.value = "ada@example.com";
  sendButton().click();
  await vi.waitFor(() => expect(document.querySelector(".share-sent")?.textContent).toBe("Emailed to ada@example.com"));
  expect(invited()).toEqual([["ada@example.com", "Collaborator", "Emailed", ""]]);
});

it("opened from a canvas, copies and emails a link that opens on that canvas", async () => {
  const copy = vi.fn(async () => {});
  vi.stubGlobal("navigator", { clipboard: { writeText: copy } });
  answers.mockImplementation(async (cmd: string, a: { role: string }) => (cmd === "room_view" ? openRoom : cmd === "room_links" ? [] : cmd === "room_link" ? link(a.role) : null));
  const p = project("sharing-canvas");
  mount(p, "card-2", "c2");
  await vi.waitFor(() => expect(find("Copy secret link")?.disabled).toBe(false));
  create("collaborator");
  await vi.waitFor(() => expect(copy).toHaveBeenCalledWith("https://example.test/join/r#k=K&i=collaborator&b=card-2&c=c2"));
  await vi.waitFor(() => expect(row("Collaborator secret link")?.querySelector(".share-copied")?.textContent).toBe("Copied"));
  document.querySelector<HTMLInputElement>("input.room-email")!.value = "ada@example.com";
  sendButton().click();
  await vi.waitFor(() => expect(app.call).toHaveBeenCalledWith("room_invite_email", { id: p.id, name: "Site", email: "ada@example.com", role: "collaborator", bead: "card-2", canvas: "c2" }));
});

it("keeps a half-typed address and its focus through a redraw, and clears it once the invite is sent", async () => {
  emails();
  const p = project("sharing-email-draft");
  mount(p);
  await vi.waitFor(() => expect(sendButton()?.disabled).toBe(false));
  const box = () => document.querySelector<HTMLInputElement>("input.room-email")!;
  box().focus();
  box().value = "ada@exa";
  box().dispatchEvent(new Event("input"));
  app.render();
  await Promise.resolve();
  expect(box().value).toBe("ada@exa");
  expect(document.activeElement).toBe(box());
  box().value = "ada@example.com";
  box().dispatchEvent(new Event("input"));
  // The relay makes the invite, then doesn't email it: the history is read again, the address
  // stays typed, and nothing says Emailed.
  const invite = { id: "once", role: "collaborator", reusable: false, created: Date.now(), expires: Date.now() + 86_400_000, status: "active", revoked: null, by: "host", revoked_by: null, people: [] };
  let made = false;
  answers.mockImplementation(async (cmd: string) => {
    if (cmd === "room_view") return openRoom;
    if (cmd === "room_history") return made ? [invite] : [];
    if (cmd === "room_invite_email") {
      made = true;
      throw notEmailed;
    }
    return null;
  });
  sendButton().click();
  await vi.waitFor(() => expect(document.querySelector(".share-history summary")?.textContent).toBe("Invite history (1)"));
  expect(box().value).toBe("ada@example.com");
  expect(document.querySelector(".share-sent")).toBeNull();
  // Sent again, and this time it goes.
  answers.mockImplementation(async (cmd: string) => (cmd === "room_view" ? openRoom : cmd === "room_history" ? [invite] : null));
  sendButton().click();
  await vi.waitFor(() => expect(document.querySelector(".share-sent")?.textContent).toBe("Emailed to ada@example.com"));
  expect(box().value).toBe("");
});

describe("copying a secret link", () => {
  /** The browser's clipboard as WebKit has it: `write` takes items whose text may still be coming. */
  function clipboard() {
    const written: Promise<string>[] = [];
    class Item { constructor(readonly data: Record<string, Promise<Blob>>) {} }
    const write = vi.fn(async (items: Item[]) => {
      const text = items[0].data["text/plain"].then((b) => b.text());
      written.push(text);
      await text;
    });
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("ClipboardItem", Item);
    vi.stubGlobal("navigator", { clipboard: { write, writeText } });
    return { written, write, writeText };
  }

  it("Create starts the clipboard write in the click, before the relay answers, then shows Copied", async () => {
    const clip = clipboard();
    let answer!: (l: unknown) => void;
    answers.mockImplementation(async (cmd: string) =>
      cmd === "room_view" ? openRoom : cmd === "room_links" ? [] : cmd === "room_link" ? new Promise((r) => (answer = r)) : null,
    );
    mount(project("copy-in-click"));
    await vi.waitFor(() => expect(find("Copy secret link")?.disabled).toBe(false));
    create("viewer");
    // WebKit refuses a write that starts after the relay's answer: it must already be under way.
    expect(clip.write).toHaveBeenCalledTimes(1);
    answer(link("viewer"));
    await expect(clip.written[0]).resolves.toBe("https://example.test/join/r#k=K&i=viewer");
    await vi.waitFor(() => expect(row("Viewer secret link")!.querySelector(".share-copied")?.textContent).toBe("Copied"));
    expect(clip.writeText).not.toHaveBeenCalled();
    expect(document.querySelector(".room-note")).toBeNull();
  });

  it("the copy icon copies at once and shows a check that a redraw keeps, then goes back", async () => {
    const clip = clipboard();
    answers.mockImplementation(async (cmd: string) => (cmd === "room_view" ? openRoom : cmd === "room_links" ? [link("owner")] : null));
    mount(project("copy-icon"));
    await vi.waitFor(() => expect(row("Admin secret link")).toBeDefined());
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      inRow("Admin secret link", "Copy Admin secret link")!.click();
      expect(clip.writeText).toHaveBeenCalledWith("https://example.test/join/r#k=K&i=owner");
      await vi.advanceTimersByTimeAsync(0);
      expect(row("Admin secret link")!.querySelector(".share-copied")?.textContent).toBe("Copied");
      // The dialog redraws often: the check is kept outside the row.
      document.body.replaceChildren(roomFacts(project("copy-icon")));
      expect(row("Admin secret link")!.querySelector(".share-copied")?.textContent).toBe("Copied");
      vi.advanceTimersByTime(COPIED_MS - 1);
      expect(row("Admin secret link")!.querySelector(".share-copied")).not.toBeNull();
      vi.advanceTimersByTime(1);
      expect(row("Admin secret link")!.querySelector(".share-copied")).toBeNull();
      expect(inRow("Admin secret link", "Copy Admin secret link")).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a copy that works clears an earlier Couldn't copy", async () => {
    const clip = clipboard();
    clip.writeText.mockRejectedValueOnce(new Error("NotAllowedError"));
    answers.mockImplementation(async (cmd: string) => (cmd === "room_view" ? openRoom : cmd === "room_links" ? [link("owner")] : null));
    mount(project("copy-twice"));
    await vi.waitFor(() => expect(row("Admin secret link")).toBeDefined());
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      inRow("Admin secret link", "Copy Admin secret link")!.click();
      await vi.advanceTimersByTimeAsync(0);
      expect(document.querySelector(".room-note")?.textContent).toContain("Couldn't copy");
      inRow("Admin secret link", "Copy Admin secret link")!.click();
      await vi.advanceTimersByTimeAsync(0);
      expect(row("Admin secret link")!.querySelector(".share-copied")).not.toBeNull();
      expect(document.querySelector(".room-note")).toBeNull();
      vi.advanceTimersByTime(COPIED_MS);
      expect(row("Admin secret link")!.querySelector(".share-copied")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a refused write after Create falls back to a plain write, and says so when that fails too", async () => {
    const clip = clipboard();
    clip.write.mockRejectedValueOnce(new Error("NotAllowedError"));
    clip.writeText.mockRejectedValueOnce(new Error("NotAllowedError"));
    answers.mockImplementation(async (cmd: string, a: { role: string }) =>
      cmd === "room_view" ? openRoom : cmd === "room_links" ? [] : cmd === "room_link" ? link(a.role) : null,
    );
    mount(project("create-copy-refused"));
    await vi.waitFor(() => expect(find("Copy secret link")?.disabled).toBe(false));
    create("owner");
    await vi.waitFor(() => expect(document.querySelector(".room-note")?.textContent).toContain("Couldn't copy. Select the link in Invite history and copy it."));
    expect(clip.writeText).toHaveBeenCalledWith("https://example.test/join/r#k=K&i=owner");
    expect(row("Admin secret link")!.querySelector(".share-copied")).toBeNull();
    expect(document.body.textContent).not.toContain("NotAllowed");
  });

  it("without ClipboardItem, Create copies with a plain write", async () => {
    const copy = vi.fn(async () => {});
    vi.stubGlobal("navigator", { clipboard: { writeText: copy } });
    answers.mockImplementation(async (cmd: string, a: { role: string }) =>
      cmd === "room_view" ? openRoom : cmd === "room_links" ? [] : cmd === "room_link" ? link(a.role) : null,
    );
    mount(project("create-plain-write"));
    await vi.waitFor(() => expect(find("Copy secret link")?.disabled).toBe(false));
    create("viewer");
    await vi.waitFor(() => expect(row("Viewer secret link")!.querySelector(".share-copied")?.textContent).toBe("Copied"));
    expect(copy).toHaveBeenCalledWith("https://example.test/join/r#k=K&i=viewer");
  });

  it("a link the relay doesn't make ends the started write with nothing copied", async () => {
    const clip = clipboard();
    answers.mockImplementation(async (cmd: string) => {
      if (cmd === "room_link") throw { kind: "failed", message: "Sharing can't make links right now." };
      return cmd === "room_view" ? openRoom : cmd === "room_links" ? [] : null;
    });
    mount(project("create-fails"));
    await vi.waitFor(() => expect(find("Copy secret link")?.disabled).toBe(false));
    create("viewer");
    await expect(clip.written[0]).rejects.toEqual({ kind: "failed", message: "Sharing can't make links right now." });
    await vi.waitFor(() => expect(document.querySelector(".room-note")?.textContent).toContain("Sharing can't make links right now."));
    expect(clip.writeText).not.toHaveBeenCalled();
  });

  it("says so when the clipboard refuses, and shows the link to select", async () => {
    const clip = clipboard();
    clip.writeText.mockRejectedValueOnce(new Error("NotAllowedError: The request is not allowed"));
    answers.mockImplementation(async (cmd: string) => (cmd === "room_view" ? openRoom : cmd === "room_links" ? [link("owner")] : null));
    mount(project("copy-refused"));
    await vi.waitFor(() => expect(row("Admin secret link")).toBeDefined());
    inRow("Admin secret link", "Copy Admin secret link")!.click();
    await vi.waitFor(() => expect(document.querySelector(".room-note")?.textContent).toContain("Couldn't copy. Select the link in Invite history and copy it."));
    expect(document.body.textContent).not.toContain("NotAllowed");
    // The row shows the link to select, until a copy works.
    expect(row("Admin secret link")!.querySelector<HTMLInputElement>("input.share-url")!.value).toBe("https://example.test/join/r#k=K&i=owner");
    inRow("Admin secret link", "Copy Admin secret link")!.click();
    await vi.waitFor(() => expect(row("Admin secret link")!.querySelector(".share-copied")).not.toBeNull());
    expect(document.querySelector("input.share-url")).toBeNull();
  });
});

it("lists every invite with who made it, where it stands and who joined, and reads it again after a revoke", async () => {
  const dec = (d: number) => new Date(2026, 11, d, 12).getTime();
  let revoked = false;
  const room = { ...openRoom, members: [{ id: "user_bo", name: "Bo", admitted: true }, { id: "user_cy", name: "Cy", admitted: false }, { id: "user_ana", name: "Ana", admitted: true }] };
  const history = () => [
    { id: "l-owner", role: "owner", reusable: true, created: dec(14), expires: null, status: revoked ? "revoked" : "active", revoked: revoked ? dec(15) : null, by: { owner: "user_ana" }, revoked_by: revoked ? "host" : null, people: ["user_bo", "user_cy", "user_gone"] },
    { id: "once", role: "viewer", reusable: false, created: dec(10), expires: dec(17), status: "expired", revoked: null, by: null, revoked_by: null, people: [] },
  ];
  answers.mockImplementation(async (cmd: string) => {
    if (cmd === "room_view" || cmd === "room_act") return room;
    if (cmd === "room_links") return revoked ? [] : [link("owner", 2)];
    if (cmd === "room_history") return history();
    if (cmd === "room_link_revoke") return void (revoked = true);
    return null;
  });
  const p = project("sharing-history");
  mount(p);
  await vi.waitFor(() => expect(document.querySelector(".share-history summary")?.textContent).toBe("Invite history (2)"));
  const fold = document.querySelector<HTMLDetailsElement>(".share-history")!;
  fold.querySelector("summary")!.click();
  const rows = () => [...document.querySelectorAll(".share-invite")].map((r) => r.textContent);
  expect(rows()).toEqual([
    "Admin secret linkOpen · never expiresMade by Ana · Dec 14Change to…1 minute1 hour1 day1 week1 month1 yearNeverBoIn the projectCyWaiting for Admit",
    "Viewer single-use inviteExpired Dec 17Made Dec 10",
  ]);
  inRow("Admin secret link", "Revoke Admin secret link")!.click();
  await vi.waitFor(() => expect(rows()[0]).toContain("Revoked Dec 15 by you"));
  // It stays open across the redraw.
  expect(document.querySelector<HTMLDetailsElement>(".share-history")!.open).toBe(true);
  expect(app.call.mock.calls.filter(([cmd]) => cmd === "room_invites").length).toBeGreaterThanOrEqual(2);
});

it("keeps each press on the invite history when a redraw comes before the browser's toggle", async () => {
  const invite = { id: "a1", role: "viewer", reusable: true, created: 1, expires: null, status: "active", revoked: null, by: "host", revoked_by: null, people: [] };
  answers.mockImplementation(async (cmd: string) => (cmd === "room_view" ? openRoom : cmd === "room_history" ? [invite] : null));
  mount(project("sharing-history-press"));
  const fold = () => document.querySelector<HTMLDetailsElement>(".share-history")!;
  await vi.waitFor(() => expect(fold()).not.toBeNull());
  // Browsers send toggle in a later task than the click, by when the redraw has replaced the fold.
  const late = (e: Event) => e.stopImmediatePropagation();
  document.addEventListener("toggle", late, true);
  try {
    const before = fold().open;
    for (const open of [!before, before]) {
      fold().querySelector<HTMLElement>("summary")!.click();
      app.render();
      expect(fold().open).toBe(open);
    }
  } finally { document.removeEventListener("toggle", late, true); }
});

it("makes a link that lasts the length picked, shows when it stops, and changes or renews one from the history", async () => {
  vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn(async () => {}) } });
  // Late enough that an hour ends tomorrow, which the line then says.
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 11, 14, 23, 30) });
  onTestFinished(() => void vi.useRealTimers());
  const hour = 3_600_000;
  const soon = Date.now() + hour;
  const entry = (id: string, status: string, expires: number | null) => ({ id, role: "viewer", reusable: true, created: 1, expires, status, revoked: null, by: "host", revoked_by: null, people: [] });
  answers.mockImplementation(async (cmd: string, a: { role: string }) => {
    if (cmd === "room_view" || cmd === "room_act") return openRoom;
    if (cmd === "room_links") return [];
    if (cmd === "room_link") return { ...link(a.role), expires: soon };
    // The new link's row comes only once the link has been made.
    if (cmd === "room_history") return [...(app.call.mock.calls.some(([c]) => c === "room_link") ? [entry("l-viewer", "active", soon)] : []), entry("l-old", "expired", 1)];
    if (cmd === "room_link_lasts") return Date.now() + 86_400_000;
    return null;
  });
  const p = project("sharing-lasts");
  mount(p);
  await vi.waitFor(() => expect(find("Copy secret link")?.disabled).toBe(false));
  const pick = select("Secret link expiry");
  expect([...pick.options].map((o) => o.textContent)).toEqual(["1 minute", "1 hour", "1 day", "1 week", "1 month", "1 year", "Never"]);
  expect(pick.value).toBe("never");
  pick.value = String(hour);
  pick.dispatchEvent(new Event("change"));
  create("viewer");
  await vi.waitFor(() => expect(row("Viewer secret link")?.querySelector(".share-invite-state")?.textContent).toMatch(/^Open · expires Dec 15, 12:30/));
  expect(app.call).toHaveBeenCalledWith("room_link", { id: p.id, role: "viewer", name: p.name, lasts: hour });
  // The choice stays for the next link, across the redraw.
  expect(select("Secret link expiry").value).toBe(String(hour));
  const change = await vi.waitFor(() => document.querySelector<HTMLSelectElement>('select[aria-label="Change to: Viewer secret link"]')!);
  change.value = "86400000";
  change.dispatchEvent(new Event("change"));
  await vi.waitFor(() => expect(document.querySelector(".room-note")?.textContent?.trim()).toBe("Viewer secret link now works for 1 day from now."));
  expect(app.call).toHaveBeenCalledWith("room_link_lasts", { id: p.id, link: "l-viewer", lasts: 86_400_000 });
  // A link that ran out is renewed from its row, here until it's revoked.
  const renew = document.querySelector<HTMLSelectElement>('select[aria-label="Renew for: Viewer secret link"]')!;
  renew.value = "never";
  renew.dispatchEvent(new Event("change"));
  await vi.waitFor(() => expect(app.call).toHaveBeenCalledWith("room_link_lasts", { id: p.id, link: "l-old", lasts: null }));
  await vi.waitFor(() => expect(document.querySelector(".room-note")?.textContent?.trim()).toBe("Viewer secret link now works until it's revoked."));
});

it("revokes every open link from the invite history at once, and offers it only while one is open", async () => {
  let open = true;
  const entry = (id: string, reusable: boolean, status: string) => ({ id, role: "viewer", reusable, created: 1, expires: null, status, revoked: null, by: "host", revoked_by: null, people: [] });
  answers.mockImplementation(async (cmd: string) => {
    if (cmd === "room_view" || cmd === "room_act") return openRoom;
    if (cmd === "room_links") return open ? [link("owner", 0), link("viewer", 0)] : [];
    if (cmd === "room_history")
      return open ? [entry("l-owner", true, "active"), entry("l-viewer", true, "active"), entry("once", false, "used")] : [entry("l-owner", true, "revoked"), entry("l-viewer", true, "revoked"), entry("once", false, "used")];
    if (cmd === "room_links_revoke_all") return (open = false), { links: 2, invites: 0 };
    return null;
  });
  const p = project("sharing-revoke-all");
  mount(p);
  await vi.waitFor(() => expect(find("Revoke all links")).toBeTruthy());
  find("Revoke all links")!.click();
  await vi.waitFor(() => expect(document.querySelector(".room-note")?.textContent).toContain("2 secret links revoked. No one else can join with them. People already in the project stay until you remove them."));
  expect(app.call).toHaveBeenCalledWith("room_links_revoke_all", { id: p.id });
  await vi.waitFor(() => expect(find("Revoke all links")).toBeUndefined());
  expect(document.querySelector(".share-history")).not.toBeNull();
  expect(document.querySelectorAll(".share-revoke")).toHaveLength(0);
});

it("offers Revoke all links while a link shows as expired, since the relay's clock may still let people in", async () => {
  const entry = { id: "l-viewer", role: "viewer", reusable: true, created: 1, expires: 2, status: "expired", revoked: null, by: "host", revoked_by: null, people: [] };
  answers.mockImplementation(async (cmd: string) => (cmd === "room_view" ? openRoom : cmd === "room_links" ? [] : cmd === "room_history" ? [entry] : null));
  mount(project("sharing-revoke-all-expired"));
  await vi.waitFor(() => expect(find("Revoke all links")).toBeTruthy());
});

it("reads the invites again when Revoke all links fails partway, and shows why", async () => {
  let closed = false;
  const entry = (status: string) => ({ id: "l-owner", role: "owner", reusable: true, created: 1, expires: null, status, revoked: null, by: "host", revoked_by: null, people: [] });
  answers.mockImplementation(async (cmd: string) => {
    if (cmd === "room_view" || cmd === "room_act") return openRoom;
    if (cmd === "room_links") return closed ? [] : [link("owner", 0)];
    if (cmd === "room_history") return [entry(closed ? "revoked" : "active")];
    if (cmd === "room_links_revoke_all") {
      closed = true;
      throw { message: "Sharing is busy right now." };
    }
    return null;
  });
  mount(project("sharing-revoke-all-fails"));
  await vi.waitFor(() => expect(find("Revoke all links")).toBeTruthy());
  const reads = () => app.call.mock.calls.filter(([cmd]) => cmd === "room_invites").length;
  const before = reads();
  find("Revoke all links")!.click();
  await vi.waitFor(() => expect(document.querySelector(".room-note")?.textContent).toContain("Sharing is busy right now."));
  await vi.waitFor(() => expect(find("Revoke all links")).toBeUndefined());
  expect(reads()).toBeGreaterThan(before);
});

it("reads the invites again when they changed during a read, and says so when they can't load", async () => {
  let answer!: (v: unknown) => void;
  let reads = 0;
  answers.mockImplementation(async (cmd: string) => {
    if (cmd === "room_view" || cmd === "room_act") return openRoom;
    if (cmd === "room_links") return [];
    if (cmd === "room_history") {
      if (++reads === 1) return new Promise((r) => (answer = r));
      throw { message: "Sharing is busy right now." };
    }
    return null;
  });
  const p = project("sharing-history-stale");
  mount(p);
  await vi.waitFor(() => expect(reads).toBe(1));
  // A change while the first read is out: its answer may be from before it.
  await prepareInvite(p);
  answer([]);
  await vi.waitFor(() => expect(reads).toBe(2));
  // A failed read: the error and Try again show under the form, and no history that may be
  // out of date.
  await vi.waitFor(() => expect(document.querySelector(".share .room-note[role=alert]")?.textContent).toContain("Sharing is busy right now."));
  expect(document.querySelector(".share-history")).toBeNull();
});

it("shows each person as the room has them now, and forgets the history when the room goes", async () => {
  const dec = (d: number) => new Date(2026, 11, d, 12).getTime();
  let room: typeof openRoom | null = { ...openRoom, members: [{ id: "user_cy", name: "Cy", admitted: false }] as never[] };
  answers.mockImplementation(async (cmd: string) => {
    if (cmd === "room_view" || cmd === "room_act") return room;
    if (cmd === "room_links") return [];
    if (cmd === "room_history") return [{ id: "l", role: "viewer", reusable: true, created: dec(14), expires: null, status: "active", revoked: null, by: "host", revoked_by: null, people: ["user_cy"] }];
    return null;
  });
  const p = project("sharing-history-live");
  mount(p);
  await vi.waitFor(() => expect(document.querySelector(".share-invite")?.textContent).toContain("CyWaiting for Admit"));
  // Admitted: the row names them as the room has them now, from the room's members.
  room = { ...openRoom, members: [{ id: "user_cy", name: "Cy", admitted: true }] as never[] };
  find("Admit Cy")!.click();
  await vi.waitFor(() => expect(document.querySelector(".share-invite")?.textContent).toContain("CyIn the project"));
  // Sharing stopped, then shared again: the new room's history is still being read, and
  // nothing of the old room's shows meanwhile.
  const old = [{ id: "l", role: "viewer", reusable: true, created: dec(14), expires: null, status: "active", revoked: null, by: "host", revoked_by: null, people: [] }];
  answers.mockImplementation(async (cmd: string) => (cmd === "room_history" ? old : cmd === "room_links" ? [] : null));
  await prepareInvite(p);
  await vi.waitFor(() => expect(find("Invite someone to this project")).toBeDefined());
  answers.mockImplementation(async (cmd: string) =>
    cmd === "room_create" || cmd === "room_view" ? openRoom : cmd === "room_links" ? [] : cmd === "room_history" ? new Promise(() => {}) : null,
  );
  find("Invite someone to this project")!.click();
  await vi.waitFor(() => expect(document.querySelector(".share-link-form")).not.toBeNull());
  expect(document.querySelector(".share-history")).toBeNull();
});

it("drops a links read error that arrives after the room went", async () => {
  let fail!: (e: unknown) => void;
  answers.mockImplementation(async (cmd: string) => {
    if (cmd === "room_view") return openRoom;
    if (cmd === "room_links") return new Promise((_, reject) => (fail = reject));
    if (cmd === "room_history") return [];
    return null;
  });
  const p = project("sharing-links-late-error");
  mount(p);
  await vi.waitFor(() => expect(fail).toBeDefined());
  // The room goes while the read is out; its failure then belongs to no room.
  answers.mockImplementation(async (cmd: string) => (cmd === "room_act" ? null : cmd === "room_history" ? [] : null));
  await prepareInvite(p);
  fail({ message: "The old room's links failed." });
  await new Promise((r) => setTimeout(r));
  answers.mockImplementation(async (cmd: string) =>
    cmd === "room_create" || cmd === "room_view" ? openRoom : cmd === "room_links" ? new Promise(() => {}) : cmd === "room_history" ? [] : null,
  );
  find("Invite someone to this project")!.click();
  await vi.waitFor(() => expect(document.querySelector(".share-link-form")).not.toBeNull());
  expect(document.body.textContent).not.toContain("The old room's links failed.");
});

it("reads the history again when someone joins, and hides it while a read is failing", async () => {
  const dec = (d: number) => new Date(2026, 11, d, 12).getTime();
  const inWeek = Date.now() + 7 * 86_400_000;
  let room = { ...openRoom, members: [] as never[] };
  let used = false;
  let failing = false;
  answers.mockImplementation(async (cmd: string) => {
    if (cmd === "room_view" || cmd === "room_act") return room;
    if (cmd === "room_links") return [];
    if (cmd === "room_history") {
      if (failing) throw { message: "Sharing is busy right now." };
      return [{ id: "once", role: "viewer", reusable: false, created: dec(14), expires: inWeek, status: used ? "used" : "active", revoked: null, by: "host", revoked_by: null, people: used ? ["user_dee"] : [] }];
    }
    return null;
  });
  const p = project("sharing-history-joined");
  mount(p);
  await prepareInvite(p);
  await vi.waitFor(() => expect(document.querySelector(".share-invite-state")?.textContent).toBe(`Open · expires ${new Date(inWeek).toLocaleDateString([], { month: "short", day: "numeric" })}`));
  // Dee opens the invite: the room tells the window, which reads the room, and so the history.
  watchRooms();
  const changed = events.listen.mock.calls.find(([name]) => name === "room-changed")![1] as (e: { payload: string }) => Promise<void>;
  used = true;
  room = { ...openRoom, members: [{ id: "user_dee", name: "Dee", admitted: false }] as never[] };
  await changed({ payload: p.id });
  await vi.waitFor(() => expect(document.querySelector(".share-invite")?.textContent).toContain("UsedMade by you · Dec 14DeeWaiting for Admit"));
  // With Share closed nothing draws it, so a room change reads nothing; opened again, it reads.
  const reads = () => app.call.mock.calls.filter(([cmd]) => cmd === "room_invites").length;
  const before = reads();
  app.render.mockImplementation(() => {});
  await changed({ payload: p.id });
  await new Promise((r) => setTimeout(r));
  expect(reads()).toBe(before);
  app.render.mockImplementation(() => document.body.replaceChildren(roomFacts(p)));
  app.render();
  await vi.waitFor(() => expect(reads()).toBe(before + 1));
  failing = true;
  room = { ...openRoom, members: [{ id: "user_dee", name: "Dee", admitted: false, role: "owner" }] as never[] };
  await changed({ payload: p.id });
  await vi.waitFor(() => expect(document.querySelector(".share .room-note[role=alert]")?.textContent).toContain("Sharing is busy right now."));
  expect(document.querySelector(".share-invite")).toBeNull();
  // Try again: the old rows stay hidden while it runs, and the button says so.
  let answer!: () => void;
  answers.mockImplementation(async (cmd: string) => {
    if (cmd === "room_view" || cmd === "room_act") return room;
    if (cmd === "room_history") return new Promise((_, reject) => (answer = () => reject({ message: "Still busy." })));
    return [];
  });
  find("Try again")!.click();
  await vi.waitFor(() => expect(find("Trying…")?.disabled).toBe(true));
  expect(document.querySelector(".share-invite")).toBeNull();
  answer();
  await vi.waitFor(() => expect(find("Try again")).toBeDefined());
  // Someone joins while the read is failing: no read until Try again, so a struggling relay
  // isn't asked on every change.
  failing = false;
  answers.mockImplementation(async (cmd: string) => {
    if (cmd === "room_view" || cmd === "room_act") return room;
    // Eve came through an invite of her own: a single-use invite lets in one person.
    if (cmd === "room_history")
      return [
        { id: "twice", role: "viewer", reusable: false, created: dec(15), expires: dec(22), status: "used", revoked: null, by: "host", revoked_by: null, people: ["user_eve"] },
        { id: "once", role: "viewer", reusable: false, created: dec(14), expires: dec(21), status: "used", revoked: null, by: "host", revoked_by: null, people: ["user_dee"] },
      ];
    return [];
  });
  room = { ...openRoom, members: [{ id: "user_dee", name: "Dee", admitted: false, role: "owner" }, { id: "user_eve", name: "Eve", admitted: false }] as never[] };
  const failedAt = reads();
  await changed({ payload: p.id });
  await new Promise((r) => setTimeout(r));
  expect(reads()).toBe(failedAt);
  find("Try again")!.click();
  await vi.waitFor(() => expect(document.querySelector(".share-invite")?.textContent).toContain("EveWaiting for Admit"));
  expect(reads()).toBe(failedAt + 1);
});

it("a room made from Share reads its invites again when someone joins it", async () => {
  let room: typeof openRoom | null = null;
  let joined = false;
  answers.mockImplementation(async (cmd: string) => {
    if (cmd === "room_view") return room;
    if (cmd === "room_create") return (room = { ...openRoom });
    if (cmd === "room_history") return joined ? [{ id: "l", role: "viewer", reusable: true, created: 1, expires: null, status: "active", revoked: null, by: "host", revoked_by: null, people: ["user_fay"] }] : [];
    return null;
  });
  const p = project("sharing-history-first-share");
  mount(p);
  await prepareInvite(p);
  await vi.waitFor(() => expect(document.querySelector(".share-link-form")).not.toBeNull());
  watchRooms();
  const changed = events.listen.mock.calls.filter(([name]) => name === "room-changed").at(-1)![1] as (e: { payload: string }) => Promise<void>;
  joined = true;
  room = { ...openRoom, members: [{ id: "user_fay", name: "Fay", admitted: true }] as never[] };
  await changed({ payload: p.id });
  await vi.waitFor(() => expect(document.querySelector(".share-history summary")?.textContent).toBe("Invite history (1)"));
});

it("a guest removed from the room leaves the history at once", async () => {
  let removed = false;
  const entry = { id: "l-viewer", role: "viewer", reusable: true, created: 1, expires: null, status: "active", revoked: null, by: "host", revoked_by: null };
  answers.mockImplementation(async (cmd: string) => {
    if (cmd === "room_view" || cmd === "room_act") return { ...openRoom, members: removed ? [] : [{ id: "user_dee", name: "Dee", admitted: true }] };
    if (cmd === "room_links") return [link("viewer", removed ? 0 : 1)];
    if (cmd === "room_history") return [{ ...entry, people: removed ? [] : ["user_dee"] }];
    return null;
  });
  const p = project("sharing-history-removed");
  mount(p);
  await prepareInvite(p);
  await vi.waitFor(() => expect(row("Viewer secret link")?.textContent).toContain("DeeIn the project"));
  watchRooms();
  const changed = events.listen.mock.calls.filter(([name]) => name === "room-changed").at(-1)![1] as (e: { payload: string }) => Promise<void>;
  // Dee is removed (here, or while the host was away): the room tells the window, and Share
  // reads the invites again with the room.
  removed = true;
  const reads = () => app.call.mock.calls.filter(([cmd]) => cmd === "room_invites").length;
  const before = reads();
  await changed({ payload: p.id });
  await vi.waitFor(() => expect(row("Viewer secret link")?.querySelector(".share-invite-people, .share-joined")).toBeNull());
  // One room change, one read.
  await new Promise((r) => setTimeout(r, 20));
  expect(reads()).toBe(before + 1);
  expect(document.querySelector(".share-invite")?.textContent).not.toContain("Dee");
});

it("opening Share again after a failed read drops the error and reads once more", async () => {
  let failing = true;
  answers.mockImplementation(async (cmd: string) => {
    if (cmd === "room_view" || cmd === "room_act") return openRoom;
    if (cmd === "room_history" && failing) throw { message: "Sharing is busy right now." };
    return cmd === "room_domains" ? null : [];
  });
  const p = project("sharing-reopen-after-failure");
  mount(p);
  await vi.waitFor(() => expect(document.querySelector(".share .room-note[role=alert]")?.textContent).toContain("Sharing is busy right now."));
  const reads = () => app.call.mock.calls.filter(([cmd]) => cmd === "room_invites").length;
  const before = reads();
  failing = false;
  await prepareInvite(p);
  await vi.waitFor(() => expect(document.querySelector(".share .room-note[role=alert]")).toBeNull());
  await vi.waitFor(() => expect(reads()).toBe(before + 1));
  // Once the refresh and the read have settled, still one: no second read follows.
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r));
  expect(reads()).toBe(before + 1);
});

describe("opening Share for a project that isn't shared yet", () => {
  const held = <T,>() => {
    let answer!: (v: T) => void, fail!: (e: unknown) => void;
    const wait = new Promise<T>((a, b) => ((answer = a), (fail = b)));
    return { wait, answer, fail };
  };
  /** What the dialog shows: its sections, and whether the way to start sharing by hand is there. */
  const surface = () => [[...document.querySelectorAll(".share-card h3")].map((x) => x.textContent), !!find("Invite someone to this project")];
  const share = [["Invite people"], false];
  /** Press Invite people: prepare, then draw, as openDialog does, with every later draw noted. */
  function open(p: Project) {
    const seen: unknown[] = [];
    const draw = () => (document.body.replaceChildren(roomFacts(p)), seen.push(surface()));
    app.render.mockImplementation(draw);
    void prepareInvite(p);
    draw();
    return seen;
  }

  it("draws Share's cards from the first frame while the room is read and made, and never the start button", async () => {
    const view = held<null>(), create = held<typeof openRoom>();
    answers.mockImplementation((cmd: string) => (cmd === "room_view" ? view.wait : cmd === "room_create" ? create.wait : Promise.resolve(null)));
    const seen = open(project("first-frame"));
    expect(seen).toEqual([share]);
    expect(document.querySelector(".room")!.getAttribute("aria-busy")).toBe("true");
    expect([...document.querySelectorAll<HTMLButtonElement>("button, select")].every((x) => x.disabled)).toBe(true);
    view.answer(null);
    await vi.waitFor(() => expect(answers).toHaveBeenCalledWith("room_create", { id: "first-frame" }));
    app.render();
    const box = document.querySelector<HTMLInputElement>(".room-email")!;
    box.value = "sam@example.com";
    box.dispatchEvent(new Event("input"));
    create.answer(openRoom);
    await vi.waitFor(() => expect(find("Copy secret link")?.disabled).toBe(false));
    expect(document.querySelector(".room")!.hasAttribute("aria-busy")).toBe(false);
    expect(document.querySelector<HTMLInputElement>(".room-email")!.value).toBe("sam@example.com");
    expect(seen.every((x) => JSON.stringify(x) === JSON.stringify(share))).toBe(true);
    expect(answers.mock.calls.filter(([cmd]) => cmd === "room_create")).toHaveLength(1);
  });

  it("draws them at once when the room was already read as none, as the sidebar does", async () => {
    const create = held<typeof openRoom>();
    answers.mockImplementation((cmd: string) => (cmd === "room_create" ? create.wait : Promise.resolve(null)));
    const p = project("known-none");
    mount(p);
    await vi.waitFor(() => expect(find("Invite someone to this project")).toBeDefined());
    expect(open(p)).toEqual([share]);
    // Closed and opened again while the room is still being made.
    expect(open(p)).toEqual([share]);
    create.answer(openRoom);
    await vi.waitFor(() => expect(find("Copy secret link")).toBeDefined());
    expect(answers.mock.calls.filter(([cmd]) => cmd === "room_create")).toHaveLength(1);
  });

  it("shows why, with the way to start again, once the room can't be made", async () => {
    const create = held<typeof openRoom>();
    answers.mockImplementation((cmd: string) => (cmd === "room_create" ? create.wait : Promise.resolve(null)));
    open(project("cannot-make"));
    create.fail({ kind: "failed", message: "You've reached 50 shared projects." });
    await vi.waitFor(() => expect(document.querySelector(".room-note")?.textContent).toContain("You've reached 50 shared projects."));
    expect(surface()).toEqual([[], true]);
  });

  it("keeps the cards up while Retry makes the room, and opening Share again makes no second one", async () => {
    const create = held<typeof openRoom>();
    let tries = 0;
    answers.mockImplementation((cmd: string) => (cmd !== "room_create" ? Promise.resolve(null) : ++tries === 1 ? Promise.reject(throttle) : create.wait));
    const p = project("retry-held");
    open(p);
    await vi.waitFor(() => expect(find("Retry")).toBeDefined());
    find("Retry")!.click();
    app.render();
    expect(surface()).toEqual(share);
    expect(open(p)).toEqual([share]);
    create.answer(openRoom);
    await vi.waitFor(() => expect(find("Copy secret link")).toBeDefined());
    expect(tries).toBe(2);
  });

  it("shows why once the room can't be read", async () => {
    const view = held<null>();
    answers.mockImplementation((cmd: string) => (cmd === "room_view" ? view.wait : Promise.resolve(null)));
    open(project("cannot-read"));
    view.fail({ kind: "failed", message: "x" });
    await vi.waitFor(() => expect(document.querySelector(".room-note")?.textContent).toContain("Could not read this project's sharing state."));
    expect(surface()).toEqual([[], true]);
  });
});

describe("what sharing counts as", () => {
  /** Every feature counted from here on, as startUsage counts them. */
  function counted() {
    const seen: string[] = [];
    const answer = app.call.getMockImplementation()!;
    app.call.mockImplementation(async (cmd: string, a: never) => {
      const r = await answer(cmd, a);
      called(cmd, r);
      return r;
    });
    onUsed((f) => seen.push(f));
    onCalled((cmd, r) => {
      const f = featureOf(cmd, r);
      if (f) seen.push(f);
    });
    onTestFinished(() => (onUsed(null), onCalled(null)));
    return seen;
  }
  /** Open Share on a project with no room, whose invites the relay then lists as `history`. */
  async function opened(id: string, answer: (cmd: string) => unknown) {
    let made = false;
    answers.mockImplementation(async (cmd: string) => {
      if (cmd === "room_view") return made ? openRoom : null;
      if (cmd === "room_create") return (made = true, openRoom);
      return answer(cmd);
    });
    const p = project(id);
    app.render.mockImplementation(() => document.body.replaceChildren(roomFacts(p)));
    await prepareInvite(p);
    await vi.waitFor(() => expect(linkButton()?.disabled).toBe(false));
    return p;
  }
  const linkButton = () => document.querySelector<HTMLButtonElement>("button.share-create");
  const email = (to: string) => {
    document.querySelector<HTMLInputElement>("input.room-email")!.value = to;
    sendButton().click();
  };

  it("counts sharing at the first invite, not when Share opens, and once", async () => {
    vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn(async () => {}) } });
    const seen = counted();
    await opened("count-first-link", (cmd) => (cmd === "room_link" ? link("collaborator") : cmd === "room_invite_email" ? "i1" : null));
    expect(seen).toEqual([]);
    linkButton()!.click();
    await vi.waitFor(() => expect(seen).toEqual(["person_invited", "project_shared"]));
    await vi.waitFor(() => expect(sendButton().getAttribute("aria-disabled")).toBe("false"));
    email("bo@example.com");
    await vi.waitFor(() => expect(sendButton().textContent).toBe("Sent"));
    expect(seen).toEqual(["person_invited", "project_shared", "person_invited"]);
  });

  it("counts an invite that couldn't be emailed only once its link is made to copy", async () => {
    vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn(async () => {}) } });
    const seen = counted();
    await opened("count-unsent", (cmd) => {
      if (cmd === "room_invite_email") throw notEmailed;
      if (cmd === "room_invite") return { id: "i2", link: "https://example.test/join/r#i=once" };
      return null;
    });
    email("bo@example.com");
    await vi.waitFor(() => expect(copyInvite()).toBeDefined());
    expect(seen).toEqual([]);
    copyInvite()!.click();
    await vi.waitFor(() => expect(note()?.textContent).toContain("Invite link copied."));
    expect([...seen].sort()).toEqual(["person_invited", "project_shared"]);
  });

  /** Share, drawn for a room that is there already with `history`, once its invites are read. */
  async function reopened(id: string, history: unknown[] = [], room = openRoom) {
    answers.mockImplementation(async (cmd: string) => (cmd === "room_view" ? room : cmd === "room_history" ? history : cmd === "room_invite_email" ? "i1" : null));
    mount(project(id));
    await vi.waitFor(() => expect(linkButton()?.disabled).toBe(false));
    await new Promise((r) => setTimeout(r));
  }
  const invite = async () => {
    email("bo@example.com");
    await vi.waitFor(() => expect(sendButton().textContent).toBe("Sent"));
  };

  it("counts a room made earlier and never used at its first invite", async () => {
    const seen = counted();
    await reopened("count-unused-room");
    await invite();
    expect([...seen].sort()).toEqual(["person_invited", "project_shared"]);
  });

  it("counts no project as shared again that has an invite or someone in it, or was moved", async () => {
    const seen = counted();
    await reopened("count-invited", [{ id: "i1", role: "viewer", reusable: false, created: 1, status: "used", people: [] }]);
    await invite();
    await reopened("count-joined", [], { ...openRoom, members: [{ id: "u1", name: "Vera", admitted: true }] } as never);
    await invite();
    await reopened("count-moved", [], { ...openRoom, moved: true } as never);
    await invite();
    expect(seen).toEqual(["person_invited", "person_invited", "person_invited"]);
  });

  it("counts the first invite also when a read lists it before it is sent", async () => {
    const seen = counted();
    await reopened("count-read-early");
    let sent!: () => void;
    const made = { id: "i1", role: "collaborator", reusable: false, created: 1, status: "active", people: [] };
    answers.mockImplementation(async (cmd: string) => {
      if (cmd === "room_view" || cmd === "room_act") return openRoom;
      if (cmd === "room_history") return [made];
      if (cmd === "room_invite_email") return new Promise((r) => (sent = () => r("i1")));
      return null;
    });
    email("bo@example.com");
    void prepareInvite(project("count-read-early"));
    await vi.waitFor(() => expect(document.querySelector(".share-invite")).not.toBeNull());
    expect(seen).toEqual([]);
    sent();
    await vi.waitFor(() => expect([...seen].sort()).toEqual(["person_invited", "project_shared"]));
  });

  it("counts it once in a window that can't keep it", async () => {
    vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => { throw new Error("full"); } });
    const seen = counted();
    letIn("count-no-store");
    letIn("count-no-store");
    expect(seen).toEqual(["project_shared"]);
  });

  it("counts no link that was there already as sharing the project", async () => {
    vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn(async () => {}) } });
    const seen = counted();
    await opened("count-old-link", (cmd) => (cmd === "room_link" ? link("collaborator", null) : null));
    linkButton()!.click();
    await vi.waitFor(() => expect(app.call.mock.calls.some(([cmd]) => cmd === "room_link")).toBe(true));
    await vi.waitFor(() => expect(linkButton()?.getAttribute("aria-disabled")).toBe("false"));
    expect(seen).toEqual([]);
  });

  it("counts Admit in the chat as an invite alone where someone is in already, with Share never opened", async () => {
    const seen = counted();
    const x = { member: "u1", name: "Vera", email: "vera@example.com", status: "open" };
    const p = project("count-chat-admit");
    answers.mockImplementation(async (cmd: string) => (cmd === "room_view" ? { ...openRoom, members: [{ id: "u2", name: "Sam", admitted: true }], requests: [x] } : null));
    await prepareInvite(p);
    document.body.replaceChildren(...waitingCards(p));
    find("Admit Vera")!.click();
    await vi.waitFor(() => expect(seen).toEqual(["person_invited"]));
    await new Promise((r) => setTimeout(r));
    expect(seen).toEqual(["person_invited"]);
  });

  it("counts it once across launches, also when what shared it is in no list", async () => {
    const seen = counted();
    // A domain, or an invite since withdrawn.
    letIn("count-relaunched");
    vi.resetModules();
    const again = await import("./room");
    (await import("./called")).onUsed((f) => seen.push(f));
    again.letIn("count-relaunched");
    expect(seen).toEqual(["project_shared"]);
  });

  it("counts Admit on a request to join, which emails an invite, and not Dismiss", async () => {
    const seen = counted();
    const x = { member: "u1", name: "Vera", email: "vera@example.com", status: "open" };
    answers.mockImplementation(async (cmd: string) => (cmd === "room_view" ? { ...openRoom, requests: [x] } : null));
    mount(project("count-admit"));
    await vi.waitFor(() => expect(find("Dismiss")).toBeDefined());
    await new Promise((r) => setTimeout(r));
    find("Dismiss")!.click();
    await vi.waitFor(() => expect(document.body.textContent).toContain("Dismissed Vera's request"));
    expect(seen).toEqual([]);
    find("Admit Vera")!.click();
    await vi.waitFor(() => expect(seen).toEqual(["person_invited", "project_shared"]));
  });
});

it("takes a project for shared until its room is read, unless the relay doesn't answer", async () => {
  const [open, alone] = [project("maybe-shared"), project("maybe-alone")];
  answers.mockImplementation(async (cmd: string, a: { id: string }) => (cmd === "room_view" && a.id === open.id ? openRoom : null));
  expect(mayBeShared(open.id)).toBe(true);
  app.state.relayUp = false;
  expect(mayBeShared(open.id)).toBe(false);
  await Promise.all([prepareInvite(open), prepareInvite(alone)]);
  expect(mayBeShared(open.id)).toBe(true);
  app.state.relayUp = true;
  expect([mayBeShared(open.id), mayBeShared(alone.id)]).toEqual([true, false]);
});
