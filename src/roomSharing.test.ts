// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Project } from "./logic";

const app = vi.hoisted(() => ({ call: vi.fn(), render: vi.fn(), state: { relayUp: true } }));
vi.mock("./app", () => app);
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));
vi.mock("./chat", () => ({ replaceThread: vi.fn() }));
vi.mock("./context", () => ({ controlContext: vi.fn(), withContext: (el: HTMLElement) => el }));
vi.mock("./signin", () => ({
  signedIn: (_purpose: string, action: () => void) => action(),
  signInAgain: (e: unknown) => (e as { kind?: string })?.kind === "auth",
}));
const { roomFacts, prepareInvite, COPIED_MS } = await import("./room");
const { controlContext } = await import("./context");

const message = "Sharing is busy right now. Wait a minute, then try again.";
const throttle = { kind: "sharing_throttled", message };
const openRoom = { online: true, hold: false, members: [], held: [] };
/** The dialog with an open room where each Email invite goes out by `how`, as invite i1, then i2 and so on.
 *  Withdrawing one fails with `fail`, or finds it `used` already. */
function emails(how: "emailed" | "mail_app", fail?: unknown, used = false) {
  let n = 0;
  app.call.mockImplementation(async (cmd: string) => {
    if (cmd === "room_view") return openRoom;
    if (cmd === "room_invite_email") return { how, invite: `i${++n}` };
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
function mount(p: Project, bead?: string, canvas?: string) {
  const draw = () => document.body.replaceChildren(roomFacts(p, bead, canvas));
  app.render.mockImplementation(draw);
  draw();
}

beforeEach(() => { app.call.mockReset(); app.render.mockReset(); });
afterEach(() => { document.body.replaceChildren(); vi.unstubAllGlobals(); });

it("shows a plain sharing error and Retry, retries once, then clears the error on success", async () => {
  let room: typeof openRoom | null = null;
  let attempts = 0;
  let finish!: () => void;
  app.call.mockImplementation(async (cmd: string) => {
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
  await vi.waitFor(() => expect(find("Create secret link")).toBeDefined());
  expect(find("Retry")).toBeUndefined();
  expect(document.querySelector(".room-note")).toBeNull();
});

const link = (role: string, joined: number | null = 0) => ({ id: `l-${role}`, role, url: `https://example.test/join/r#k=K&i=${role}`, created: 1, joined });
const card = (label: string) => [...document.querySelectorAll<HTMLElement>(".share-role")].find((c) => c.querySelector(".share-role-name")?.textContent === label)!;
const inCard = (label: string, text: string) => [...card(label).querySelectorAll("button")].find((b) => b.textContent === text || b.getAttribute("aria-label") === text);
const openCard = (label: string) => inCard(label, label)!.click();

it("retries a throttled secret link for its role and copies it opening on the card it was shared from", async () => {
  const copy = vi.fn(async () => {});
  vi.stubGlobal("navigator", { clipboard: { writeText: copy } });
  let attempts = 0;
  app.call.mockImplementation(async (cmd: string, a: { role: string }) => {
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
  await vi.waitFor(() => expect(inCard("Collaborator", "Create secret link")).toBeDefined());
  inCard("Collaborator", "Create secret link")!.click();
  await vi.waitFor(() => expect(find("Retry")).toBeDefined());
  expect(copy).not.toHaveBeenCalled();
  find("Retry")!.click();
  await vi.waitFor(() => expect(copy).toHaveBeenCalledWith("https://example.test/join/r#k=K&i=collaborator&b=card-7"));
  expect(app.call.mock.calls.filter(([cmd]) => cmd === "room_link")).toEqual([
    ["room_link", { id: p.id, role: "collaborator", name: p.name }], ["room_link", { id: p.id, role: "collaborator", name: p.name }],
  ]);
  await vi.waitFor(() => expect(card("Collaborator").querySelector(".share-copied")?.textContent).toBe("Copied"));
  expect(find("Retry")).toBeUndefined();
  expect(card("Collaborator").querySelector<HTMLInputElement>("input.share-url")!.value).toBe("https://example.test/join/r#k=K&i=collaborator&b=card-7");
});

it("shows each role's link with Copy, Revoke and who joined, and Revoke brings back Create", async () => {
  const copy = vi.fn(async () => {});
  vi.stubGlobal("navigator", { clipboard: { writeText: copy } });
  app.call.mockImplementation(async (cmd: string) =>
    cmd === "room_view" ? openRoom : cmd === "room_links" ? [link("owner", 2), link("viewer", null)] : null,
  );
  const p = project("sharing-links");
  mount(p);
  await vi.waitFor(() => expect(card("Owner").classList.contains("has-link")).toBe(true));
  // Closed, a card with a link shows who joined; its link, copy and Revoke wait until it opens.
  expect(inCard("Owner", "Revoke")).toBeUndefined();
  expect([...document.querySelectorAll(".share-role-can")].map((e) => e.textContent)).toEqual(["Full access", "Can add, can't delete", "Can only view"]);
  expect(card("Owner").querySelector(".share-joined")!.textContent).toBe("2 joined");
  expect(card("Viewer").querySelector(".share-joined")).toBeNull();
  expect(inCard("Collaborator", "Create secret link")).toBeDefined();
  openCard("Viewer");
  inCard("Viewer", "Copy Viewer secret link")!.click();
  await vi.waitFor(() => expect(copy).toHaveBeenCalledWith("https://example.test/join/r#k=K&i=viewer"));
  openCard("Owner");
  expect(card("Viewer").classList.contains("open")).toBe(false);
  inCard("Owner", "Revoke")!.click();
  await vi.waitFor(() => expect(inCard("Owner", "Create secret link")).toBeDefined());
  expect(app.call).toHaveBeenCalledWith("room_link_revoke", { id: p.id, link: "l-owner" });
  expect(document.querySelector(".room-note")?.textContent).toContain("Owner link revoked.");
});

it("a links read that started before Create doesn't undo the new link", async () => {
  vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn(async () => {}) } });
  let answer!: (v: unknown) => void;
  app.call.mockImplementation(async (cmd: string, a: { role: string }) => {
    if (cmd === "room_view") return openRoom;
    if (cmd === "room_links") return new Promise((r) => (answer = r));
    if (cmd === "room_link") return link(a.role);
    return cmd === "room_act" ? openRoom : null;
  });
  mount(project("sharing-race"));
  // Before the first read answers, no card offers Create.
  await vi.waitFor(() => expect(document.querySelectorAll(".share-role").length).toBe(3));
  expect(find("Create secret link")).toBeUndefined();
  answer([]);
  await vi.waitFor(() => expect(inCard("Viewer", "Create secret link")).toBeDefined());
  // A second read goes out (the dialog opened again), then the host makes a link.
  const { prepareInvite } = await import("./room");
  await prepareInvite(project("sharing-race"));
  inCard("Viewer", "Create secret link")!.click();
  await vi.waitFor(() => expect(inCard("Viewer", "Revoke")).toBeDefined());
  answer([]);
  await new Promise((r) => setTimeout(r, 20));
  expect(inCard("Viewer", "Revoke")).toBeDefined();
});

it("a failed links read keeps the links last read and offers Try again", async () => {
  let fail = false;
  app.call.mockImplementation(async (cmd: string) => {
    if (cmd === "room_view") return openRoom;
    if (cmd === "room_links") {
      if (fail) throw { kind: "failed", message: "Sharing can't list links right now." };
      return [link("owner", 1)];
    }
    return cmd === "room_act" ? openRoom : null;
  });
  const p = project("sharing-read-fails");
  mount(p);
  await vi.waitFor(() => expect(card("Owner").classList.contains("has-link")).toBe(true));
  openCard("Owner");
  fail = true;
  const { prepareInvite } = await import("./room");
  await prepareInvite(p);
  await vi.waitFor(() => expect(find("Try again")).toBeDefined());
  expect(document.body.textContent).toContain("Sharing can't list links right now.");
  expect(inCard("Owner", "Revoke")).toBeDefined();
  fail = false;
  find("Try again")!.click();
  await vi.waitFor(() => expect(find("Try again")).toBeUndefined());
});

it("a held message from someone not listed yet reads who has joined, once", async () => {
  app.call.mockImplementation(async (cmd: string) =>
    cmd === "room_view" ? { ...openRoom, held: [{ member: "user_new", id: "c1", text: "hi" }] } : cmd === "room_links" ? [] : cmd === "room_act" ? { ...openRoom, held: [{ member: "user_new", id: "c1", text: "hi" }] } : null,
  );
  const p = project("sharing-unlisted");
  mount(p);
  await vi.waitFor(() => expect(app.call).toHaveBeenCalledWith("room_act", { id: p.id, act: "refresh" }));
  app.render();
  app.render();
  expect(app.call.mock.calls.filter(([cmd]) => cmd === "room_act")).toHaveLength(1);
});

it("names the stored recipient before sending a held message", async () => {
  const p = project("sharing-held-recipient");
  app.call.mockImplementation(async (cmd: string) => cmd === "room_view" ? {
    ...openRoom, hold: true,
    members: [{ id: "user_sam", name: "Sam", role: "collaborator", admitted: true }],
    held: [{ member: "user_sam", id: "m1", text: "Please review the chart.", cook: "app" }],
  } : cmd === "room_links" ? [] : null);
  mount(p);
  await vi.waitFor(() => expect(find("Send to @app")).toBeDefined());
  expect(document.querySelector(".room-held")?.textContent).toContain("Sam → @app");
  find("Send to @app")!.click();
  expect(app.call).toHaveBeenCalledWith("room_act", { id: p.id, act: "approve", member: "user_sam", msg: "m1" });
});

it("a person held in two projects, or held again after being listed, reads who has joined each time", async () => {
  let listed = false;
  const view = () => ({ ...openRoom, members: listed ? [{ id: "user_both", name: "Bo", role: "collaborator", admitted: false }] : [], held: [{ member: "user_both", id: "c1", text: "hi" }] });
  app.call.mockImplementation(async (cmd: string) => (cmd === "room_view" || cmd === "room_act" ? view() : cmd === "room_links" ? [] : null));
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

it("has no Open, Check for guests, Close room or Hold checkbox; a room still holding can stop", async () => {
  app.call.mockImplementation(async (cmd: string) => (cmd === "room_view" ? { ...openRoom, hold: true } : cmd === "room_links" ? [] : null));
  const p = project("sharing-plain");
  mount(p);
  await vi.waitFor(() => expect(find("Create secret link")).toBeDefined());
  const text = document.body.textContent!;
  for (const gone of ["Open ·", "Check for guests", "Close room", "Hold guest messages", "Works once"]) expect(text).not.toContain(gone);
  expect(document.querySelector("input[type=checkbox]")).toBeNull();
  find("Stop holding")!.click();
  expect(app.call).toHaveBeenCalledWith("room_act", { id: p.id, act: "hold", on: false });
});

it("does not offer a sharing Retry for an identity refusal", async () => {
  app.call.mockImplementation(async (cmd: string) => {
    if (cmd === "room_view") return null;
    if (cmd === "room_create") throw { kind: "failed", message: "Sign out and sign in again." };
    return null;
  });
  mount(project("sharing-identity-refused"));
  await vi.waitFor(() => expect(find("Invite someone to this project")).toBeDefined());
  find("Invite someone to this project")!.click();
  await vi.waitFor(() => expect(document.querySelector(".room-note")?.textContent).toContain("Sign out"));
  expect(find("Retry")).toBeUndefined();
});

it("tells a host the relay no longer counts as the owner that guests can't reach the project, with no invite to copy", async () => {
  app.call.mockImplementation(async (cmd: string) => (cmd === "room_view" ? { ...openRoom, online: false, cut_off: true } : null));
  mount(project("cut-off"));
  await vi.waitFor(() => expect(document.body.textContent).toContain("The people you invited can't reach this project: sharing doesn't recognize your signed-in account. Sign in as whoever shared it and reopen Yoke; if that's you, use Report a problem."));
  expect(document.body.textContent).not.toContain("Connecting");
  expect(find("Create secret link")).toBeUndefined();
});

it("keeps the email invite's role pick across redraws, and lists each person with their role", async () => {
  const room = {
    ...openRoom,
    members: [
      { id: "user_a", name: "Ada", admitted: true, role: "viewer" },
      { id: "user_b", name: "Bo", admitted: false, role: "owner" },
      { id: "user_c", name: "Cy", admitted: true },
    ],
  };
  app.call.mockImplementation(async (cmd: string) => (cmd === "room_view" ? room : cmd === "room_links" ? [] : null));
  const p = project("sharing-roles");
  mount(p);
  await vi.waitFor(() => expect(document.querySelector("select.room-role")).not.toBeNull());
  const pick = () => document.querySelector<HTMLSelectElement>("select.room-role")!;
  expect([...pick().options].map((o) => o.textContent)).toEqual(["Owner", "Collaborator", "Viewer"]);
  expect(pick().value).toBe("collaborator");
  pick().value = "viewer";
  pick().dispatchEvent(new Event("change"));
  app.render();
  expect(pick().value).toBe("viewer");
  const people = [...document.querySelectorAll(".share-person")].map((r) =>
    [...r.children].map((c) => c.textContent),
  );
  // A member listed before roles existed reads as Collaborator; only one still waiting can be admitted.
  expect(people).toEqual([
    ["A", "Ada", "Viewer", "Remove"],
    ["B", "Bo", "Owner", "Admit Bo", "Remove"],
    ["C", "Cy", "Collaborator", "Remove"],
  ]);
  expect(controlContext).toHaveBeenCalledWith("Admit Bo as Owner", p);
});

it("sends Email invite on the first click while a role card is open", async () => {
  emails("mail_app");
  const p = project("sharing-email-open-card");
  mount(p);
  await vi.waitFor(() => expect(find("Email invite")).toBeDefined());
  openCard("Viewer");
  expect(card("Viewer").classList.contains("open")).toBe(true);
  document.querySelector<HTMLInputElement>("input.room-email")!.value = "pat@example.com";
  find("Email invite")!.click();
  await vi.waitFor(() => expect(app.call).toHaveBeenCalledWith("room_invite_email", { id: p.id, name: "Site", email: "pat@example.com", role: "collaborator" }));
  // The click outside the cards still closes the open one.
  await vi.waitFor(() => expect(card("Viewer").classList.contains("open")).toBe(false));
});

it("opens an invite with the picked role in the host's mail app, and asks for an address first", async () => {
  emails("mail_app");
  const p = project("sharing-email");
  mount(p, "card-2");
  await vi.waitFor(() => expect(find("Email invite")).toBeDefined());
  const pick = document.querySelector<HTMLSelectElement>("select.room-role")!;
  pick.value = "owner";
  pick.dispatchEvent(new Event("change"));
  find("Email invite")!.click();
  expect(app.call.mock.calls.some(([cmd]) => cmd === "room_invite_email")).toBe(false);
  document.querySelector<HTMLInputElement>("input.room-email")!.value = " ada@example.com ";
  find("Email invite")!.click();
  const sent = () => document.querySelector(".share-sent")?.textContent;
  const invited = () => [...document.querySelectorAll(".share-person.invited")].map((r) => [...r.children].map((c) => c.textContent));
  await vi.waitFor(() => expect(sent()).toBe("Mail opened for ada@example.com"));
  expect(app.call).toHaveBeenCalledWith("room_invite_email", { id: p.id, name: "Site", email: "ada@example.com", role: "owner", bead: "card-2" });
  expect(invited()).toEqual([["ada@example.com", "Owner", "Mail opened", ""]]);
  // It stays: through redraws and the next sharing action, which clears the dialog's note.
  app.render();
  find("Email invite")!.click();
  document.querySelector<HTMLInputElement>("input.room-email")!.value = "bo@example.com";
  find("Email invite")!.click();
  await vi.waitFor(() => expect(sent()).toBe("Mail opened for bo@example.com"));
  expect(invited()).toEqual([["ada@example.com", "Owner", "Mail opened", ""], ["bo@example.com", "Owner", "Mail opened", ""]]);
  expect(document.querySelector(".room-note")).toBeNull();
  // The same address again is another invite, and the first one's link still works: both stay.
  pick.value = "viewer";
  pick.dispatchEvent(new Event("change"));
  document.querySelector<HTMLInputElement>("input.room-email")!.value = "ada@example.com";
  find("Email invite")!.click();
  await vi.waitFor(() => expect(invited()).toEqual([
    ["ada@example.com", "Owner", "Mail opened", ""],
    ["bo@example.com", "Owner", "Mail opened", ""],
    ["ada@example.com", "Viewer", "Mail opened", ""],
  ]));
});

it("withdraws an emailed invite from its row, so its link stops working", async () => {
  emails("emailed");
  const p = project("sharing-email-withdraw");
  mount(p);
  await vi.waitFor(() => expect(find("Email invite")).toBeDefined());
  const sent = () => document.querySelector(".share-sent")?.textContent;
  const rows = () => [...document.querySelectorAll(".share-person.invited .share-person-name")].map((c) => c.textContent);
  for (const to of ["ada@example.com", "bo@example.com"]) {
    document.querySelector<HTMLInputElement>("input.room-email")!.value = to;
    find("Email invite")!.click();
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
  emails("emailed", throttle);
  mount(project("sharing-email-withdraw-fails"));
  await vi.waitFor(() => expect(find("Email invite")).toBeDefined());
  document.querySelector<HTMLInputElement>("input.room-email")!.value = "ada@example.com";
  find("Email invite")!.click();
  await vi.waitFor(() => expect(withdrawButton("ada@example.com")).toBeDefined());
  withdrawButton("ada@example.com")!.click();
  await vi.waitFor(() => expect(document.querySelector(".room-note")?.textContent).toContain(message));
  expect(withdrawButton("ada@example.com")).toBeDefined();
  expect(document.querySelector(".share-sent")?.textContent).toBe("Emailed to ada@example.com");
});

it("says when someone had already used the invite it withdraws, since that doesn't take them out", async () => {
  emails("emailed", undefined, true);
  mount(project("sharing-email-withdraw-used"));
  await vi.waitFor(() => expect(find("Email invite")).toBeDefined());
  document.querySelector<HTMLInputElement>("input.room-email")!.value = "ada@example.com";
  find("Email invite")!.click();
  await vi.waitFor(() => expect(withdrawButton("ada@example.com")).toBeDefined());
  withdrawButton("ada@example.com")!.click();
  await vi.waitFor(() => expect(document.querySelector(".room-note")?.textContent).toContain("The Collaborator invite to ada@example.com was already used. To take out whoever used it, use Remove under People."));
  expect(withdrawButton("ada@example.com")).toBeUndefined();
});

it("says the invite was emailed when Yoke sent it itself", async () => {
  emails("emailed");
  const p = project("sharing-email-sent");
  mount(p);
  await vi.waitFor(() => expect(find("Email invite")).toBeDefined());
  document.querySelector<HTMLInputElement>("input.room-email")!.value = "ada@example.com";
  find("Email invite")!.click();
  await vi.waitFor(() => expect(document.querySelector(".share-sent")?.textContent).toBe("Emailed to ada@example.com"));
  const invited = [...document.querySelectorAll(".share-person.invited")].map((r) => [...r.children].map((c) => c.textContent));
  expect(invited).toEqual([["ada@example.com", "Collaborator", "Emailed", ""]]);
});

it("opened from a canvas, copies and emails a link that opens on that canvas", async () => {
  const copy = vi.fn(async () => {});
  vi.stubGlobal("navigator", { clipboard: { writeText: copy } });
  app.call.mockImplementation(async (cmd: string, a: { role: string }) => (cmd === "room_view" ? openRoom : cmd === "room_links" ? [] : cmd === "room_link" ? link(a.role) : null));
  const p = project("sharing-canvas");
  mount(p, "card-2", "c2");
  await vi.waitFor(() => expect(inCard("Collaborator", "Create secret link")).toBeDefined());
  inCard("Collaborator", "Create secret link")!.click();
  await vi.waitFor(() => expect(copy).toHaveBeenCalledWith("https://example.test/join/r#k=K&i=collaborator&b=card-2&c=c2"));
  await vi.waitFor(() => expect(card("Collaborator").querySelector(".share-copied")?.textContent).toBe("Copied"));
  document.querySelector<HTMLInputElement>("input.room-email")!.value = "ada@example.com";
  find("Email invite")!.click();
  await vi.waitFor(() => expect(app.call).toHaveBeenCalledWith("room_invite_email", { id: p.id, name: "Site", email: "ada@example.com", role: "collaborator", bead: "card-2", canvas: "c2" }));
});

it("keeps a half-typed address and its focus through a redraw, and clears it once the invite is open", async () => {
  emails("mail_app");
  const p = project("sharing-email-draft");
  mount(p);
  await vi.waitFor(() => expect(find("Email invite")).toBeDefined());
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
  find("Email invite")!.click();
  await vi.waitFor(() => expect(document.querySelector(".share-sent")?.textContent).toBe("Mail opened for ada@example.com"));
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
    app.call.mockImplementation(async (cmd: string) =>
      cmd === "room_view" ? openRoom : cmd === "room_links" ? [] : cmd === "room_link" ? new Promise((r) => (answer = r)) : null,
    );
    mount(project("copy-in-click"));
    await vi.waitFor(() => expect(inCard("Viewer", "Create secret link")).toBeDefined());
    inCard("Viewer", "Create secret link")!.click();
    // WebKit refuses a write that starts after the relay's answer: it must already be under way.
    expect(clip.write).toHaveBeenCalledTimes(1);
    answer(link("viewer"));
    await expect(clip.written[0]).resolves.toBe("https://example.test/join/r#k=K&i=viewer");
    await vi.waitFor(() => expect(card("Viewer").querySelector(".share-copied")?.textContent).toBe("Copied"));
    expect(card("Viewer").classList.contains("open")).toBe(true);
    expect(clip.writeText).not.toHaveBeenCalled();
    expect(document.querySelector(".room-note")).toBeNull();
  });

  it("the copy icon copies at once and shows a check that a redraw keeps, then goes back", async () => {
    const clip = clipboard();
    app.call.mockImplementation(async (cmd: string) => (cmd === "room_view" ? openRoom : cmd === "room_links" ? [link("owner")] : null));
    mount(project("copy-icon"));
    await vi.waitFor(() => expect(card("Owner").classList.contains("has-link")).toBe(true));
    openCard("Owner");
    expect(inCard("Owner", "Owner")!.getAttribute("aria-expanded")).toBe("true");
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      inCard("Owner", "Copy Owner secret link")!.click();
      expect(clip.writeText).toHaveBeenCalledWith("https://example.test/join/r#k=K&i=owner");
      await vi.advanceTimersByTimeAsync(0);
      expect(card("Owner").querySelector(".share-copied")?.textContent).toBe("Copied");
      // The dialog redraws often: the check is kept outside the card.
      document.body.replaceChildren(roomFacts(project("copy-icon")));
      expect(card("Owner").querySelector(".share-copied")?.textContent).toBe("Copied");
      vi.advanceTimersByTime(COPIED_MS - 1);
      expect(card("Owner").querySelector(".share-copied")).not.toBeNull();
      vi.advanceTimersByTime(1);
      expect(card("Owner").querySelector(".share-copied")).toBeNull();
      expect(inCard("Owner", "Copy Owner secret link")).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a copy that works clears an earlier Couldn't copy", async () => {
    const clip = clipboard();
    clip.writeText.mockRejectedValueOnce(new Error("NotAllowedError"));
    app.call.mockImplementation(async (cmd: string) => (cmd === "room_view" ? openRoom : cmd === "room_links" ? [link("owner")] : null));
    mount(project("copy-twice"));
    await vi.waitFor(() => expect(card("Owner").classList.contains("has-link")).toBe(true));
    openCard("Owner");
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      inCard("Owner", "Copy Owner secret link")!.click();
      await vi.advanceTimersByTimeAsync(0);
      expect(document.querySelector(".room-note")?.textContent).toContain("Couldn't copy");
      inCard("Owner", "Copy Owner secret link")!.click();
      await vi.advanceTimersByTimeAsync(0);
      expect(card("Owner").querySelector(".share-copied")).not.toBeNull();
      expect(document.querySelector(".room-note")).toBeNull();
      vi.advanceTimersByTime(COPIED_MS);
      expect(card("Owner").querySelector(".share-copied")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a refused write after Create falls back to a plain write, and says so when that fails too", async () => {
    const clip = clipboard();
    clip.write.mockRejectedValueOnce(new Error("NotAllowedError"));
    clip.writeText.mockRejectedValueOnce(new Error("NotAllowedError"));
    app.call.mockImplementation(async (cmd: string, a: { role: string }) =>
      cmd === "room_view" ? openRoom : cmd === "room_links" ? [] : cmd === "room_link" ? link(a.role) : null,
    );
    mount(project("create-copy-refused"));
    await vi.waitFor(() => expect(inCard("Owner", "Create secret link")).toBeDefined());
    inCard("Owner", "Create secret link")!.click();
    await vi.waitFor(() => expect(document.querySelector(".room-note")?.textContent).toContain("Couldn't copy. Select the link and copy it."));
    expect(clip.writeText).toHaveBeenCalledWith("https://example.test/join/r#k=K&i=owner");
    expect(card("Owner").classList.contains("open")).toBe(true);
    expect(card("Owner").querySelector(".share-copied")).toBeNull();
    expect(document.body.textContent).not.toContain("NotAllowed");
  });

  it("without ClipboardItem, Create copies with a plain write", async () => {
    const copy = vi.fn(async () => {});
    vi.stubGlobal("navigator", { clipboard: { writeText: copy } });
    app.call.mockImplementation(async (cmd: string, a: { role: string }) =>
      cmd === "room_view" ? openRoom : cmd === "room_links" ? [] : cmd === "room_link" ? link(a.role) : null,
    );
    mount(project("create-plain-write"));
    await vi.waitFor(() => expect(inCard("Viewer", "Create secret link")).toBeDefined());
    inCard("Viewer", "Create secret link")!.click();
    await vi.waitFor(() => expect(card("Viewer").querySelector(".share-copied")?.textContent).toBe("Copied"));
    expect(copy).toHaveBeenCalledWith("https://example.test/join/r#k=K&i=viewer");
  });

  it("a link the relay doesn't make ends the started write with nothing copied", async () => {
    const clip = clipboard();
    app.call.mockImplementation(async (cmd: string) => {
      if (cmd === "room_link") throw { kind: "failed", message: "Sharing can't make links right now." };
      return cmd === "room_view" ? openRoom : cmd === "room_links" ? [] : null;
    });
    mount(project("create-fails"));
    await vi.waitFor(() => expect(inCard("Viewer", "Create secret link")).toBeDefined());
    inCard("Viewer", "Create secret link")!.click();
    await expect(clip.written[0]).rejects.toEqual({ kind: "failed", message: "Sharing can't make links right now." });
    await vi.waitFor(() => expect(document.querySelector(".room-note")?.textContent).toContain("Sharing can't make links right now."));
    expect(clip.writeText).not.toHaveBeenCalled();
  });

  it("says so when the clipboard refuses, and a click outside the cards closes the open one", async () => {
    const clip = clipboard();
    clip.writeText.mockRejectedValueOnce(new Error("NotAllowedError: The request is not allowed"));
    app.call.mockImplementation(async (cmd: string) => (cmd === "room_view" ? openRoom : cmd === "room_links" ? [link("owner")] : null));
    mount(project("copy-refused"));
    await vi.waitFor(() => expect(card("Owner").classList.contains("has-link")).toBe(true));
    openCard("Owner");
    inCard("Owner", "Copy Owner secret link")!.click();
    await vi.waitFor(() => expect(document.querySelector(".room-note")?.textContent).toContain("Couldn't copy. Select the link and copy it."));
    expect(document.body.textContent).not.toContain("NotAllowed");
    document.querySelector<HTMLElement>(".share-card h3")!.click();
    expect(card("Owner").classList.contains("open")).toBe(false);
  });
});
