// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Project } from "./logic";

const app = vi.hoisted(() => ({ call: vi.fn(), render: vi.fn(), state: { relayUp: true } }));
vi.mock("./app", () => app);
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));
vi.mock("./chat", () => ({ replaceThread: vi.fn() }));
vi.mock("./context", () => ({ controlContext: vi.fn(), withContext: (el: HTMLElement) => el }));
vi.mock("./signin", () => ({ signedIn: (_purpose: string, action: () => void) => action() }));
const { roomFacts } = await import("./room");

const message = "Sharing is busy right now. Wait a minute, then try again.";
const throttle = { kind: "sharing_throttled", message };
const openRoom = { online: true, hold: false, members: [], held: [] };
const project = (id: string): Project => ({ id, name: "Site", folder: "/work", kitchen: { host: "local", name: "site" } });
const find = (label: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === label);
function mount(p: Project, bead?: string) {
  const draw = () => document.body.replaceChildren(roomFacts(p, bead));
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
const inCard = (label: string, text: string) => [...card(label).querySelectorAll("button")].find((b) => b.textContent === text);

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
    ["room_link", { id: p.id, role: "collaborator" }], ["room_link", { id: p.id, role: "collaborator" }],
  ]);
  await vi.waitFor(() => expect(document.querySelector(".room-note")?.textContent).toContain("Collaborator link copied."));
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
  await vi.waitFor(() => expect(inCard("Owner", "Revoke")).toBeDefined());
  expect([...document.querySelectorAll(".share-role-can")].map((e) => e.textContent)).toEqual(["Full access", "Can add, can't delete", "Can only view"]);
  expect(card("Owner").querySelector(".share-joined")!.textContent).toBe("2 joined");
  expect(card("Viewer").querySelector(".share-joined")).toBeNull();
  expect(inCard("Collaborator", "Create secret link")).toBeDefined();
  inCard("Viewer", "Copy")!.click();
  await vi.waitFor(() => expect(copy).toHaveBeenCalledWith("https://example.test/join/r#k=K&i=viewer"));
  inCard("Owner", "Revoke")!.click();
  await vi.waitFor(() => expect(inCard("Owner", "Create secret link")).toBeDefined());
  expect(app.call).toHaveBeenCalledWith("room_link_revoke", { id: p.id, link: "l-owner" });
  expect(document.querySelector(".room-note")?.textContent).toContain("Owner link revoked.");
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

it("tells a host out of the room's organization that it is offline for good, with no invite to copy", async () => {
  app.call.mockImplementation(async (cmd: string) => (cmd === "room_view" ? { ...openRoom, online: false, cut_off: true } : null));
  mount(project("cut-off"));
  await vi.waitFor(() => expect(document.body.textContent).toContain("You're no longer in this room's organization"));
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
    ["Ada", "Viewer", "Remove"],
    ["Bo", "Owner", "Admit Bo", "Remove"],
    ["Cy", "Collaborator", "Remove"],
  ]);
});

it("emails an invite with the picked role through the host's mail app, and asks for an address first", async () => {
  app.call.mockImplementation(async (cmd: string) => (cmd === "room_view" ? openRoom : null));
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
  await vi.waitFor(() => expect(document.querySelector(".room-note")?.textContent?.trim()).toBe("Invite for ada@example.com is open in your mail app. They join as Owner."));
  expect(app.call).toHaveBeenCalledWith("room_invite_email", { id: p.id, name: "Site", email: "ada@example.com", role: "owner", bead: "card-2" });
});

it("keeps a half-typed address and its focus through a redraw, and clears it once the invite is open", async () => {
  app.call.mockImplementation(async (cmd: string) => (cmd === "room_view" ? openRoom : null));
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
  await vi.waitFor(() => expect(document.querySelector(".room-note")?.textContent).toContain("open in your mail app"));
  expect(box().value).toBe("");
});
