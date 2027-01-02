// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Project } from "./logic";
import type { RoomKey } from "./roomKeyLogic";

const app = vi.hoisted(() => ({ call: vi.fn(), render: vi.fn(), state: { relayUp: true } }));
vi.mock("./app", () => app);
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));
vi.mock("./chat", () => ({ replaceThread: vi.fn() }));
vi.mock("./context", () => ({ controlContext: vi.fn(), withContext: (el: HTMLElement) => el }));
vi.mock("./signin", () => ({ signedIn: (_: string, f: () => void) => f(), signInAgain: () => false, awaitsSignIn: () => false, signedInPerson: () => null }));
vi.mock("./role", () => ({ isGuestIn: () => false }));
vi.mock("./canvas/live", () => ({ hostClosed: vi.fn() }));
const { roomFacts, prepareInvite, waitingCards, waitingToJoin, askingToJoin, heldRequests } = await import("./room");

const well: RoomKey = { changing: false, failed: null, missed: [], without_device: [], halt: null, stop_only: false, keychain: null };
const OUT = "This project's sharing record is older than this Mac's. Stop sharing, then share it again.";
const person = (id: string, name: string, admitted = true) => ({ id, name, admitted, role: "collaborator" });
const crew = [person("s", "Sam"), person("l", "Lee"), person("k", "Kim"), person("w", "Wren", false)];
let room: Record<string, unknown> | null;
let closeFails: { message: string } | null;
let n = 0;

const acts = () => app.call.mock.calls.filter(([c]) => c === "room_act").map(([, a]) => a);
const find = (label: string) => [...document.querySelectorAll("button")].filter((b) => b.textContent === label);
const flush = () => new Promise((r) => setTimeout(r));
const text = () => document.body.textContent ?? "";

/** Share, then the chat's cards, for a new project whose room is as given. */
async function show(key: RoomKey | undefined, where: "share" | "chat" = "share", more: object = {}) {
  room = { online: true, held: [], members: crew, ...(key ? { key } : {}), ...more };
  const p: Project = { id: `p${++n}`, name: "Site", folder: "/w", kitchen: { host: "local", name: "site" } };
  const draw = () => document.body.replaceChildren(...(where === "share" ? [roomFacts(p)] : waitingCards(p)));
  app.render.mockImplementation(draw);
  draw();
  await flush();
  return p;
}

beforeEach(() => {
  closeFails = null;
  app.call.mockReset();
  app.call.mockImplementation(async (cmd: string, a: { act?: string; member?: string }) => {
    if (cmd === "room_view") return room;
    if (cmd === "room_invites") return { links: [], history: [] };
    if (cmd !== "room_act") return null;
    if (a.act === "close" && closeFails) throw closeFails;
    if (a.act === "close") room = null;
    if (a.act === "retry_key") room = { ...room, key: { ...well } };
    if (a.act === "revoke") room = { ...room, members: crew.filter((m) => m.id !== a.member) };
    return room;
  });
});

describe("a project's key in Share", () => {
  it("lists who needs to confirm a device, and whose device the change missed", async () => {
    await show({ ...well, without_device: ["s"], missed: [["k", "d1"]] });
    const row = (name: string) => [...document.querySelectorAll(".share-person")].find((r) => r.textContent!.startsWith(name) || r.querySelector(".share-person-name")?.textContent === name)!;
    expect(row("Sam").querySelector(".share-person-device")?.textContent).toBe("Needs to confirm a device");
    expect(row("Kim").querySelector(".share-person-device")?.textContent).toBe("A device of theirs missed the new key");
    expect(row("Lee").querySelector(".share-person-device")).toBeNull();
  });

  it("names who a Remove leaves without the project, and removes on the second press", async () => {
    await show({ ...well, without_device: ["s", "l"] });
    find("Remove")[2].click();
    expect(text()).toContain("Sam and Lee haven't confirmed a device yet and lose this project until they do.");
    expect(acts()).toEqual([]);
    find("Cancel")[0].click();
    expect(text()).not.toContain("lose this project");
    find("Remove")[2].click();
    find("Remove Kim")[0].click();
    expect(acts()).toEqual([expect.objectContaining({ act: "revoke", member: "k" })]);
  });

  it("leaves the person being removed out of the names", async () => {
    await show({ ...well, without_device: ["s", "l"] });
    find("Remove")[0].click();
    expect(text()).toContain("Lee hasn't confirmed a device yet and loses this project until they do.");
  });

  it("spells names their owner's way in the question and on its button", async () => {
    const members = [person("s", "Sam"), person("d", "drodio"), person("e", "drodio")];
    await show({ ...well, without_device: ["d", "e"] }, "share", { members });
    find("Remove")[1].click();
    expect(text()).toContain("DROdio hasn't confirmed a device yet");
    expect(find("Remove DROdio")).toHaveLength(1);
  });

  it("removes at once when the key leaves no one else out, or never changes", async () => {
    for (const key of [{ ...well, without_device: ["s"] }, undefined]) {
      app.call.mockClear();
      await show(key);
      find("Remove")[0].click();
      expect(acts()).toEqual([expect.objectContaining({ act: "revoke", member: "s" })]);
    }
  });

  it("says the key is changing, and what stopped it with Try again", async () => {
    await show({ ...well, changing: true });
    expect(document.querySelector(".room-key")?.textContent).toBe("Changing this project's key…");
    await show({ ...well, changing: true, failed: "Yoke's server didn't answer." });
    expect(text()).toContain("Changing this project's key stopped: Yoke's server didn't answer.");
    find("Try again")[0].click();
    expect(find("Trying…")[0].disabled).toBe(true);
    await flush();
    expect(acts()).toEqual([expect.objectContaining({ act: "retry_key" })]);
    expect(document.querySelector(".room-key")).toBeNull();
  });

  it("offers Try again for a change the Keychain missed, with the rest of Share", async () => {
    await show({ ...well, keychain: "Couldn't save this change to the Keychain" });
    expect(document.querySelector(".room-key")?.textContent).toBe("Couldn't save this change to the KeychainTry again");
    expect(find("Copy secret link")).toHaveLength(1);
  });

  it("out of step, offers only Stop sharing, asked twice, and says why one failed", async () => {
    const p = await show({ ...well, halt: OUT, stop_only: true });
    await prepareInvite(p);
    await flush();
    expect(app.call.mock.calls.map(([c]) => c).filter((c) => c !== "room_view")).toEqual([]);
    expect([...document.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Stop sharing…"]);
    expect(text()).toContain(OUT);
    find("Stop sharing…")[0].click();
    expect(acts()).toEqual([]);
    closeFails = { message: "sharing is still on: no answer" };
    find("Stop sharing")[0].click();
    expect(find("Stopping…")[0].disabled).toBe(true);
    await flush();
    expect(document.querySelector("[role=alert]")?.textContent).toBe("sharing is still on: no answer");
    closeFails = null;
    find("Stop sharing…")[0].click();
    find("Stop sharing")[0].click();
    await flush();
    expect(acts().map((a) => a.act)).toEqual(["close", "close"]);
    expect(find("Invite someone to this project")).toHaveLength(1);
  });

  it("a locked Keychain asks to unlock it, with nothing to press", async () => {
    await show({ ...well, halt: "Unlock your Keychain to keep sharing this project" });
    expect(text()).toBe("Unlock your Keychain to keep sharing this project");
  });
});

describe("a project's key in the host's chat", () => {
  const more = { held: [{ member: "s", id: "h1", text: "hi" }], requests: [{ member: "r", name: "Ria", email: "r@x.co", status: "open" }] };

  it("shows a card with Stop sharing, and nothing else to answer, while out of step", async () => {
    const p = await show({ ...well, halt: OUT, stop_only: true }, "chat", more);
    expect([...document.querySelectorAll("section")].map((s) => s.getAttribute("aria-label"))).toEqual(["Sharing Site"]);
    expect([waitingToJoin(p), askingToJoin(p), heldRequests([p])]).toEqual([[], [], []]);
  });

  it("shows the change beside the people waiting, and only them once all is well", async () => {
    const p = await show({ ...well, changing: true }, "chat", more);
    expect(document.querySelectorAll("section")).toHaveLength(3);
    expect(text()).toContain("Changing this project's key…");
    expect(heldRequests([p])).toHaveLength(1);
    await show({ ...well }, "chat", more);
    expect(document.querySelectorAll("section")).toHaveLength(2);
  });
});
