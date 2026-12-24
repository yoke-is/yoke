// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import type { GuestView } from "../app";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("../platform", () => ({ browserGuest: true }));

it("opens the exact signed-in invitation over an existing room and offers a single retry", async () => {
  document.body.innerHTML = '<div id="app"></div>';
  const old = "a".repeat(32);
  const invited = "b".repeat(32);
  const invite = `https://relay-staging.yoke.is/join/${invited}#k=fixture&i=synthetic`;
  const view = (room: string): GuestView => ({
    room, member: "test-member", name: "Sam", connected: true, host_online: true,
    admitted: true, access: "viewer", removed: false, problem: null, omitted_beads: 0, outbox: [],
  });
  const project = (id: string, name: string) => ({ id, name, folder: "", kitchen: { host: "remote", name: "" }, chief: "" });
  const join = vi.fn<() => Promise<GuestView>>();
  let finish!: (room: GuestView) => void;
  let finishOld!: (room: GuestView) => void;
  join.mockRejectedValueOnce({ kind: "unreachable", message: "Couldn't reach the room. Try again." });
  join.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  let current = old;
  invoke.mockImplementation(async (command: string, args: unknown) => {
    switch (command) {
      case "app_mode": return { mode: "guest", room: view(old) };
      case "list_projects": return current === old ? [project(old, "Old project")] : [project(old, "Old project"), project(invited, "Invited project")];
      case "guest_view": return view(current);
      case "guest_open": return new Promise(resolve => { finishOld = resolve; });
      case "guest_join": {
        expect(args).toEqual({ link: invite, name: "Sam" });
        const joined = await join();
        current = joined.room;
        return joined;
      }
      case "web_resume_join": return invite;
      case "take_join_link": return null;
      case "auth_available": return true;
      case "auth_person": return { user_id: "test-member", name: "Sam", email: "", org: null, org_name: null };
      case "kitchen_status": return { kitchen_id: "remote", agents: [] };
      case "chat_history": return [];
      case "chat_poll":
      case "chat_outbox": return { events: [], agent_requests: [], cursor: 1, full: true };
      case "beads_list": return { version: 1, beads: [] };
      default: return null;
    }
  });

  await import("../main");
  await vi.waitFor(() => expect(join).toHaveBeenCalledTimes(1));
  const open = await vi.waitFor(() => {
    const control = [...document.querySelectorAll("button")].find(button => button.textContent === "Open Yoke");
    expect(control).toBeDefined();
    expect(control!.disabled).toBe(false);
    return control!;
  });
  expect(document.body.textContent).toContain("Couldn't reach the room. Try again.");
  expect(document.body.textContent).not.toContain(invite);
  const { openBrowserRoom } = await import("../guest");
  const openingOld = openBrowserRoom(old);
  await vi.waitFor(() => expect(finishOld).toBeDefined());
  open.click();
  open.click();
  expect(open.disabled).toBe(true);
  await vi.waitFor(() => expect(join).toHaveBeenCalledTimes(2));
  finish(view(invited));
  await vi.waitFor(() => expect(document.querySelector(".app-bar h1")?.textContent).toBe("Invited project"));
  expect(document.body.contains(open)).toBe(false);
  finishOld(view(old));
  await openingOld;
  expect(document.querySelector(".app-bar h1")?.textContent).toBe("Invited project");
});

it("puts an invite that fails in the Join form with its reason when no project is open", async () => {
  vi.resetModules();
  document.body.innerHTML = '<div id="app"></div>';
  const invite = `https://yoke.is/join/${"c".repeat(32)}#k=fixture&i=synthetic`;
  const joins: unknown[] = [];
  invoke.mockImplementation(async (command: string, args: unknown) => {
    switch (command) {
      case "app_mode": return { mode: "guest", room: null };
      case "list_projects": return [];
      case "web_invites": return { invites: [], failed: false };
      case "web_resume_join": return invite;
      case "auth_available": return true;
      case "auth_person": return { user_id: "test-member", name: "Sam", email: "", org: null, org_name: null };
      case "guest_join": joins.push(args); throw { kind: "refused", message: "This invite was already used, or isn't valid. Ask the owner for a new link." };
      default: return null;
    }
  });
  await import("../main");
  await vi.waitFor(() => expect(document.querySelector(".web-start-join .error")?.textContent).toBe("This invite was already used, or isn't valid. Ask the owner for a new link."));
  expect(document.querySelector<HTMLTextAreaElement>(".web-start-join textarea[name=link]")?.value).toBe(invite);
  expect(document.querySelector(".web-join-return")).toBeNull();
  expect(joins).toEqual([{ link: invite, name: "Sam" }]);
});

it("keeps the invite in the Join form when the person closes the question for their name", async () => {
  vi.resetModules();
  document.body.innerHTML = '<div id="app"></div>';
  const invite = `https://yoke.is/join/${"d".repeat(32)}#k=fixture&i=synthetic`;
  const joins: unknown[] = [];
  invoke.mockImplementation(async (command: string, args: unknown) => {
    switch (command) {
      case "app_mode": return { mode: "guest", room: null };
      case "list_projects": return [];
      case "web_invites": return { invites: [], failed: false };
      case "web_resume_join": return invite;
      case "auth_available": return true;
      case "auth_person": return { user_id: "test-member", name: "", email: "sam@example.test", org: null, org_name: null };
      case "guest_join": joins.push(args); return null;
      default: return null;
    }
  });
  await import("../main");
  (await vi.waitFor(() => {
    const cancel = document.querySelector<HTMLButtonElement>("dialog.join-name .join-name-cancel");
    expect(cancel).not.toBeNull();
    return cancel!;
  })).click();
  await vi.waitFor(() => expect(document.querySelector(".web-start-join .error")?.textContent).toBe("Add your name to join this project."));
  expect(document.querySelector<HTMLTextAreaElement>(".web-start-join textarea[name=link]")?.value).toBe(invite);
  expect(document.querySelector(".web-join-return")).toBeNull();
  expect(joins).toEqual([]);
});
