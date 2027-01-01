// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import type { GuestView } from "../app";
import { NAME_NEEDED } from "../joinNameLogic";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
const heard = vi.hoisted(() => new Map<string, (event: { payload: unknown }) => void>());
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async (name: string, fn: never) => { heard.set(name, fn); return () => {}; }) }));
vi.mock("../platform", () => ({ browserGuest: true }));

/** What the web app does with a command it has no answer for. A window started by an earlier test
 *  goes on asking for direct messages, so every test here answers that one so. */
const notInBrowser = () => { throw { kind: "not_in_browser", message: "This is not available in the browser. Use Yoke for Mac." }; };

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
      case "app_mode": return { mode: "guest", rooms: [view(old)] };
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
      case "dm_conversations": return notInBrowser();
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
      case "app_mode": return { mode: "guest", rooms: [] };
      case "list_projects": return [];
      case "web_invites": return { invites: [], failed: false };
      case "web_resume_join": return invite;
      case "auth_available": return true;
      case "auth_person": return { user_id: "test-member", name: "Sam", email: "", org: null, org_name: null };
      case "guest_join": joins.push(args); throw { kind: "refused", message: "This invite was already used, or isn't valid. Ask the owner for a new link." };
      case "dm_conversations": return notInBrowser();
      default: return null;
    }
  });
  await import("../main");
  await vi.waitFor(() => expect(document.querySelector(".web-start-join .error")?.textContent).toBe("This invite was already used, or isn't valid. Ask the owner for a new link."));
  expect(document.querySelector<HTMLTextAreaElement>(".web-start-join textarea[name=link]")?.value).toBe(invite);
  expect(document.querySelector(".web-join-return")).toBeNull();
  expect(joins).toEqual([{ link: invite, name: "Sam" }]);
});

it.each([
  { asked: "before joining", name: "", tried: 0 },
  { asked: "after the relay found no name", name: "Sam", tried: 1 },
])("keeps the invite in the Join form when the person closes the question for their name, asked $asked", async ({ name, tried }) => {
  vi.resetModules();
  document.body.innerHTML = '<div id="app"></div>';
  const invite = `https://yoke.is/join/${"d".repeat(32)}#k=fixture&i=synthetic`;
  const joins: unknown[] = [];
  invoke.mockImplementation(async (command: string, args: unknown) => {
    switch (command) {
      case "app_mode": return { mode: "guest", rooms: [] };
      case "list_projects": return [];
      case "web_invites": return { invites: [], failed: false };
      case "web_resume_join": return invite;
      case "auth_available": return true;
      case "auth_person": return { user_id: "test-member", name, email: "sam@example.test", org: null, org_name: null };
      case "guest_join": joins.push(args); throw { kind: "name_needed", message: "Add your name to your account before you join." };
      case "dm_conversations": return notInBrowser();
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
  expect(joins).toHaveLength(tried);
});

it("keeps the invite in the Join form when the person closes the question the server asked for", async () => {
  vi.resetModules();
  document.body.innerHTML = '<div id="app"></div>';
  const invite = `https://yoke.is/join/${"9".repeat(32)}#k=fixture&i=synthetic`;
  invoke.mockImplementation(async (command: string) => {
    switch (command) {
      case "app_mode": return { mode: "guest", rooms: [] };
      case "list_projects": return [];
      case "web_invites": return { invites: [], failed: false };
      case "web_resume_join": return invite;
      case "auth_available": return true;
      case "auth_person": return { user_id: "test-member", name: "Sam", email: "", org: null, org_name: null };
      case "guest_join": throw { kind: "name_needed", message: "Add your name to your account before you join: people in the project see it." };
      case "dm_conversations": return notInBrowser();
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
});

it("waits on the join still finishing, but leaves someone on another project they pick meanwhile", async () => {
  vi.resetModules();
  document.body.innerHTML = '<div id="app"></div>';
  const invited = "e".repeat(32);
  const joining = { room: invited, member: "", name: "Sam", connected: false, host_online: false, admitted: false, access: "viewer", removed: false, problem: null, omitted_beads: 0, outbox: [] };
  const onMac = { id: "mac", name: "Flower shop", folder: "", on_mac: true, kitchen: { host: "Dana's Mac", name: "" }, chief: "" };
  const garden = { id: invited, name: "Garden", folder: "", kitchen: { host: "remote", name: "" }, chief: "" };
  let done = false;
  const asked: string[] = [];
  invoke.mockImplementation(async (command: string) => {
    asked.push(command);
    switch (command) {
      case "app_mode": return { mode: "guest", rooms: [joining] };
      case "list_projects": return done ? [onMac, garden] : [onMac];
      case "web_invites": return { invites: [], failed: false };
      case "guest_view": return done ? { ...joining, member: "test-member", connected: true } : joining;
      case "auth_available": return true;
      case "auth_person": return { user_id: "test-member", name: "Sam", email: "", org: null, org_name: null };
      case "kitchen_status": return { kitchen_id: "remote", agents: [] };
      case "chat_history": return [];
      case "chat_poll":
      case "chat_outbox": return { events: [], agent_requests: [], cursor: 1, full: true };
      case "beads_list": return { version: 1, beads: [] };
      case "dm_conversations": return notInBrowser();
      default: return null;
    }
  });
  await import("../main");
  const { state } = await import("../app");
  const main = () => document.querySelector("main")?.textContent ?? "";
  /** Back at the tab, which reads the projects and the join again. */
  const back = async () => {
    asked.length = 0;
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(asked).toEqual(expect.arrayContaining(["web_invites", "guest_view"])));
    await new Promise((resolve) => setTimeout(resolve, 50));
  };
  await vi.waitFor(() => expect(main()).toContain("Opening your project…"));
  await back();
  expect(main()).toContain("Opening your project…");

  document.querySelector<HTMLElement>("nav.side .project-switch")!.click();
  [...document.querySelectorAll<HTMLElement>(".project-switcher .proj")].find((row) => row.textContent?.includes("Flower shop"))!.click();
  expect(main()).toContain("This project is still on Dana's Mac.");
  await back();
  expect(main(), "back at the tab while the join still waits").toContain("This project is still on Dana's Mac.");
  done = true;
  await back();
  expect(state.projects.map((p) => p.name), "the joined project is listed").toContain("Garden");
  expect(main(), "once the join has finished").toContain("This project is still on Dana's Mac.");
});

it("says why an invite was refused when Add project is open by then", async () => {
  vi.resetModules();
  heard.clear();
  document.body.innerHTML = '<div id="app"></div>';
  const invited = "f".repeat(32), why = "This invite was already used, or isn't valid. Ask the owner for a new link.";
  const joining = { room: invited, member: "", name: "Sam", connected: false, host_online: false, admitted: false, access: "viewer", removed: false, problem: null, omitted_beads: 0, outbox: [] };
  invoke.mockImplementation(async (command: string) => {
    switch (command) {
      case "app_mode": return { mode: "guest", rooms: [joining] };
      case "list_projects": return [];
      case "web_invites": return { invites: [], failed: false };
      case "guest_view": return joining;
      case "auth_available": return true;
      case "auth_person": return { user_id: "test-member", name: "Sam", email: "", org: null, org_name: null };
      case "dm_conversations": return notInBrowser();
      default: return null;
    }
  });
  await import("../main");
  const add = await vi.waitFor(() => {
    const button = [...document.querySelectorAll<HTMLElement>("main.empty button")].find((b) => b.textContent === "Add project");
    expect(button).toBeDefined();
    return button!;
  });
  await vi.waitFor(() => expect(heard.has("guest-forgotten")).toBe(true));
  add.click();
  expect(document.querySelector(".web-start-choose")).not.toBeNull();
  heard.get("guest-forgotten")!({ payload: { room: invited, why } });
  await vi.waitFor(() => expect(document.querySelector(".web-start-join .error")?.textContent).toBe(why));
});

it.each(["with nothing else open", "over another project"])("keeps the unused invite of a saved join that needs a name in the Join form, %s", async (where) => {
  vi.resetModules();
  heard.clear();
  document.body.innerHTML = '<div id="app"></div>';
  const invited = "f".repeat(32), other = "a".repeat(32), why = NAME_NEEDED;
  const link = `https://relay-staging.yoke.is/join/${invited}#k=fixture&i=unused`;
  const alone = where === "with nothing else open";
  const open = { room: alone ? invited : other, member: alone ? "" : "test-member", name: "Sam", connected: !alone, host_online: !alone, admitted: !alone, access: "viewer", removed: false, problem: null, omitted_beads: 0, outbox: [] };
  invoke.mockImplementation(async (command: string) => {
    switch (command) {
      case "app_mode": return { mode: "guest", rooms: [open] };
      case "list_projects": return alone ? [] : [{ id: other, name: "Flower shop", folder: "", kitchen: { host: "remote", name: "" }, chief: "" }];
      case "web_invites": return { invites: [], failed: false };
      case "guest_view": return open;
      case "kitchen_status": return { kitchen_id: "remote", agents: [] };
      case "chat_history": return [];
      case "chat_poll":
      case "chat_outbox": return { events: [], agent_requests: [], cursor: 1, full: true };
      case "beads_list": return { version: 1, beads: [] };
      case "auth_available": return true;
      case "auth_person": return { user_id: "test-member", name: "Sam", email: "", org: null, org_name: null };
      case "dm_conversations": return notInBrowser();
      default: return null;
    }
  });
  await import("../main");
  const { state, setMode } = await import("../app");
  await vi.waitFor(() => expect(heard.has("guest-forgotten")).toBe(true));
  heard.get("guest-forgotten")!({ payload: { room: invited, why, link } });
  if (!alone) {
    expect(state.selected, "the open project stays").toBe(other);
    setMode({ kind: "add" });
    [...document.querySelectorAll<HTMLElement>(".web-choice")].find((b) => b.textContent?.startsWith("Join project"))!.click();
  }
  await vi.waitFor(() => expect(document.querySelector<HTMLTextAreaElement>(".web-start-join textarea[name=link]")?.value).toBe(link));
  expect(document.querySelector(".web-start-join .error")?.textContent).toBe(why);
});

it.each(["by link", "by email"])("leaves another project's waiting invite in the Join form when a join %s finishes, without a reason that no longer holds", async (how) => {
  vi.resetModules();
  heard.clear();
  document.body.innerHTML = '<div id="app"></div>';
  const first = "b".repeat(32), second = "f".repeat(32);
  const invite = `https://relay-staging.yoke.is/join/${first}#k=fixture&i=one`, link = `https://relay-staging.yoke.is/join/${second}#k=fixture&i=two`;
  const room = { room: first, member: "test-member", name: "Sam", connected: true, host_online: true, admitted: true, access: "viewer", removed: false, problem: null, omitted_beads: 0, outbox: [] };
  const person = { user_id: "test-member", name: "", email: "sam@example.test", org: null, org_name: null };
  let joined = false;
  invoke.mockImplementation(async (command: string) => {
    switch (command) {
      case "app_mode": return { mode: "guest", rooms: [] };
      case "list_projects": return joined ? [{ id: first, name: "Garden", folder: "", kitchen: { host: "remote", name: "" }, chief: "" }] : [];
      case "web_invites": return { invites: how === "by email" && !joined ? [{ project: first, name: "Garden", role: "viewer", host: "Dana" }] : [], failed: false };
      case "web_resume_join": return how === "by link" ? invite : null;
      case "web_accept_invite":
        if (!person.name) throw { kind: "name_needed", message: NAME_NEEDED };
        joined = true;
        return room;
      case "auth_available": return true;
      case "auth_person": return { ...person };
      case "auth_set_name": person.name = "Sam"; return { ...person };
      case "guest_join": joined = true; return room;
      case "guest_view": return room;
      case "kitchen_status": return { kitchen_id: "remote", agents: [] };
      case "chat_history": return [];
      case "chat_poll":
      case "chat_outbox": return { events: [], agent_requests: [], cursor: 1, full: true };
      case "beads_list": return { version: 1, beads: [] };
      case "dm_conversations": return notInBrowser();
      default: return null;
    }
  });
  await import("../main");
  const { state, setMode } = await import("../app");
  if (how === "by email") {
    const accept = await vi.waitFor(() => {
      const b = document.querySelector<HTMLElement>('.web-invites button[aria-label="Join Garden"]');
      expect(b).not.toBeNull();
      return b!;
    });
    accept.click();
  }
  const dialog = await vi.waitFor(() => {
    const open = document.querySelector<HTMLElement>("dialog.join-name");
    expect(open).not.toBeNull();
    return open!;
  });
  await vi.waitFor(() => expect(heard.has("guest-forgotten")).toBe(true));
  heard.get("guest-forgotten")!({ payload: { room: second, why: NAME_NEEDED, link } });
  dialog.querySelector<HTMLInputElement>("input[name=name]")!.value = "Sam";
  dialog.querySelector<HTMLInputElement>("input[name=name]")!.dispatchEvent(new Event("input", { bubbles: true }));
  dialog.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  await vi.waitFor(() => expect(state.selected).toBe(first));
  setMode({ kind: "add" });
  const choice = await vi.waitFor(() => {
    const b = [...document.querySelectorAll<HTMLElement>(".web-choice")].find((x) => x.textContent?.startsWith("Join project"));
    expect(b).toBeDefined();
    return b!;
  });
  choice.click();
  expect(document.querySelector<HTMLTextAreaElement>(".web-start-join textarea[name=link]")?.value).toBe(link);
  expect(document.querySelector(".web-start-join .error")).toBeNull();
  // A third invite finds the box taken: the person is told to open it again, as nothing keeps it.
  const third = "c".repeat(32);
  heard.get("guest-forgotten")!({ payload: { room: third, why: NAME_NEEDED, link: `https://relay-staging.yoke.is/join/${third}#k=fixture&i=three`, name: "Orchard" } });
  expect(document.querySelector<HTMLTextAreaElement>(".web-start-join textarea[name=link]")?.value).toBe(link);
  expect(document.querySelector(".toast")?.textContent).toContain("You haven't joined Orchard. Add your name to your account, then open its invite again.");
  // The one in the box needs no such word, however its link is written.
  document.querySelectorAll(".toast").forEach((t) => t.remove());
  document.querySelector<HTMLTextAreaElement>(".web-start-join textarea[name=link]")!.value = `https://relay-staging.yoke.is/join/Orchard/viewer/${third}#k=fixture&i=three`;
  heard.get("guest-forgotten")!({ payload: { room: third, why: NAME_NEEDED, link: `https://relay-staging.yoke.is/join/${third}#k=fixture&i=three`, name: "Orchard" } });
  expect(document.querySelector(".toast")).toBeNull();
});
