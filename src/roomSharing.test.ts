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
  await vi.waitFor(() => expect(find("Copy invite link")).toBeDefined());
  expect(find("Retry")).toBeUndefined();
  expect(document.querySelector(".room-note")).toBeNull();
});

it("retries a throttled invite with its original card and copies the resulting link", async () => {
  const copy = vi.fn(async () => {});
  vi.stubGlobal("navigator", { clipboard: { writeText: copy } });
  let attempts = 0;
  app.call.mockImplementation(async (cmd: string) => {
    if (cmd === "room_view") return openRoom;
    if (cmd === "room_invite") {
      if (++attempts === 1) throw throttle;
      return "https://example.test/invite";
    }
    return null;
  });
  const p = project("sharing-throttled-invite");
  mount(p, "card-7");
  await vi.waitFor(() => expect(find("Copy invite link")).toBeDefined());
  find("Copy invite link")!.click();
  await vi.waitFor(() => expect(find("Retry")).toBeDefined());
  expect(copy).not.toHaveBeenCalled();
  find("Retry")!.click();
  await vi.waitFor(() => expect(copy).toHaveBeenCalledWith("https://example.test/invite"));
  expect(app.call.mock.calls.filter(([cmd]) => cmd === "room_invite")).toEqual([
    ["room_invite", { id: p.id, name: p.name, bead: "card-7", role: "collaborator" }], ["room_invite", { id: p.id, name: p.name, bead: "card-7", role: "collaborator" }],
  ]);
  await vi.waitFor(() => expect(document.querySelector(".room-note")?.textContent).toContain("Invite link copied"));
  expect(find("Retry")).toBeUndefined();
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
  await vi.waitFor(() => expect(document.body.textContent).toContain("You're no longer in this project's organization"));
  expect(document.body.textContent).not.toContain("Connecting");
  expect(find("Copy invite link")).toBeUndefined();
});

it("invites with the role the host picked, keeps that pick across redraws, and shows each member's role", async () => {
  const copy = vi.fn(async () => {});
  vi.stubGlobal("navigator", { clipboard: { writeText: copy } });
  const room = {
    ...openRoom,
    members: [
      { id: "user_a", name: "Ada", admitted: true, role: "viewer" },
      { id: "user_b", name: "Bo", admitted: false, role: "owner" },
      { id: "user_c", name: "Cy", admitted: true },
    ],
  };
  app.call.mockImplementation(async (cmd: string) => (cmd === "room_view" ? room : cmd === "room_invite" ? "https://example.test/i" : null));
  const p = project("sharing-roles");
  mount(p);
  await vi.waitFor(() => expect(find("Copy invite link")).toBeDefined());
  const pick = () => document.querySelector<HTMLSelectElement>("select.room-role")!;
  expect([...pick().options].map((o) => o.textContent)).toEqual(["Owner", "Collaborator", "Viewer"]);
  expect(pick().value).toBe("collaborator");
  pick().value = "viewer";
  pick().dispatchEvent(new Event("change"));
  app.render();
  expect(pick().value).toBe("viewer");
  find("Copy invite link")!.click();
  await vi.waitFor(() => expect(copy).toHaveBeenCalledWith("https://example.test/i"));
  expect(app.call).toHaveBeenCalledWith("room_invite", { id: p.id, name: p.name, role: "viewer" });
  await vi.waitFor(() => expect(document.querySelector(".room-note")?.textContent).toContain("They join as Viewer."));
  const rows = document.body.textContent!;
  expect(rows).toContain("Ada · Viewer");
  expect(rows).toContain("Bo · Owner · waiting");
  // A member listed before roles existed reads as Collaborator.
  expect(rows).toContain("Cy · Collaborator");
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
  await vi.waitFor(() => expect(document.querySelector(".room-note")?.textContent?.trim()).toBe("Invite for ada@example.com is open in your mail app. They join as Owner. Whoever opens it first can join, so send it only to them."));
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
