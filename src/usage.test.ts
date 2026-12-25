// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import { call, onRender, state } from "./app";
import { loadPerson } from "./signin";
import { pageDrawn, resetUsage, startUsage, usageNote, usageSection } from "./usage";

const flush = () => new Promise((r) => setTimeout(r));
let mac: { available: boolean; on: boolean; ask: boolean; sent: boolean };
let refuse: string | null;
const sent = (cmd: string) => invoke.mock.calls.filter(([c]) => c === cmd).map(([, a]) => a);
const press = (el: HTMLElement, label: string) => [...el.querySelectorAll("button")].find((b) => b.textContent === label)!.click();

beforeEach(() => {
  mac = { available: true, on: false, ask: true, sent: false };
  refuse = null;
  invoke.mockReset();
  invoke.mockImplementation(async (cmd: string, a?: { on?: boolean }) => {
    if (cmd === "usage_view") return { ...mac };
    if (cmd === "usage_set") {
      if (refuse) throw refuse;
      mac = { ...mac, on: a!.on!, ask: false };
    }
    return null;
  });
  onRender(() => {});
  state.mode = { kind: "view" };
  state.view = "chat";
  state.loaded = true;
  state.projects = [];
  state.status.clear();
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
});
afterEach(() => {
  resetUsage();
  vi.restoreAllMocks();
});

describe("counting", () => {
  it("says nothing at all until sharing is on", async () => {
    await startUsage();
    pageDrawn();
    await call("chat_send", { text: "secret" });
    expect(sent("usage_count")).toEqual([]);
    expect(sent("usage_day")).toEqual([]);
  });

  it("names each page and feature once it is on, and never what was in them", async () => {
    mac = { ...mac, on: true, ask: false };
    await loadPerson();
    await startUsage();
    pageDrawn();
    pageDrawn();
    state.view = "board";
    pageDrawn();
    await call("chat_send", { text: "secret" });
    expect(sent("usage_count")).toEqual([{ feature: "chat" }, { feature: "board" }, { feature: "message_sent" }]);
    expect(sent("usage_day")).toEqual([{ agents: 0, agentKinds: [], signedIn: false }]);
  });

  it("says how the Mac is set up only once every project's agents have loaded", async () => {
    mac = { ...mac, on: true, ask: false };
    state.projects = [{ id: "a" }, { id: "b" }] as typeof state.projects;
    state.status.set("a", { kitchen_id: "k", agents: [{ name: "x", backend: "claude" }] } as never);
    await loadPerson();
    await startUsage();
    state.status.set("b", "loading");
    pageDrawn();
    expect(sent("usage_day")).toEqual([]);
    state.status.set("b", { kind: "failed", message: "x" });
    pageDrawn();
    pageDrawn();
    expect(sent("usage_day")).toEqual([{ agents: 1, agentKinds: ["claude"], signedIn: false }]);
  });

  it("doesn't wait for good on a project that never gets a status", async () => {
    mac = { ...mac, on: true, ask: false };
    state.projects = [{ id: "a" }, { id: "asleep" }] as typeof state.projects;
    state.status.set("a", { kitchen_id: "k", agents: [{ name: "x", backend: "codex" }] } as never);
    await loadPerson();
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    await startUsage();
    now.mockReturnValue(1_059_000);
    pageDrawn();
    expect(sent("usage_day")).toEqual([]);
    now.mockReturnValue(1_061_000);
    pageDrawn();
    expect(sent("usage_day")).toEqual([{ agents: 1, agentKinds: ["codex"], signedIn: false }]);
  });

  it("doesn't count what was refused", async () => {
    mac = { ...mac, on: true, ask: false };
    await startUsage();
    invoke.mockRejectedValueOnce("no");
    await call("chat_send", {}).catch(() => {});
    expect(sent("usage_count")).toEqual([]);
  });
});

describe("the note", () => {
  it("shows until it is answered, says it was seen once, and Share turns sharing on", async () => {
    expect(usageNote(false)).toBeNull();
    await startUsage();
    expect(usageNote(true)).toBeNull();
    expect(sent("usage_noted")).toEqual([]);
    const note = usageNote(false)!;
    expect(usageNote(false), "a redraw keeps the element, and the focus in it").toBe(note);
    expect(sent("usage_noted")).toHaveLength(1);
    expect(note.textContent).toContain("Share anonymous usage?");
    expect(note.textContent).toContain("a random id for this install");
    press(note, "Share");
    await flush();
    expect(sent("usage_set")).toEqual([{ on: true }]);
    expect(usageNote(false)).toBeNull();
  });

  it("keeps it off for Don't share and for the X", async () => {
    await startUsage();
    press(usageNote(false)!, "Don't share");
    await flush();
    mac.ask = true;
    resetUsage();
    await startUsage();
    usageNote(false)!.querySelector<HTMLElement>(".dialog-x")!.click();
    await flush();
    expect(sent("usage_set")).toEqual([{ on: false }, { on: false }]);
  });

  it("offers Turn off when sharing starts on, and the X leaves it on", async () => {
    mac = { ...mac, on: true };
    await startUsage();
    const note = usageNote(false)!;
    expect(note.textContent).toContain("Yoke shares anonymous usage.");
    note.querySelector<HTMLElement>(".dialog-x")!.click();
    await flush();
    expect(sent("usage_set")).toEqual([{ on: true }]);
    mac.ask = true;
    resetUsage();
    await startUsage();
    press(usageNote(false)!, "Turn off");
    await flush();
    expect(sent("usage_set")).toEqual([{ on: true }, { on: false }]);
  });

  it("stays, with the reason, when the choice couldn't be saved, and takes one press at a time", async () => {
    refuse = "That couldn't be saved. Try again.";
    await startUsage();
    const note = usageNote(false)!;
    press(note, "Share");
    press(note, "Don't share");
    expect([...usageNote(false)!.querySelectorAll<HTMLButtonElement>(".actions button")].every((b) => b.disabled)).toBe(true);
    await flush();
    expect(sent("usage_set")).toEqual([{ on: true }]);
    expect(usageNote(false)!.querySelector('[role="alert"]')!.textContent).toBe("That couldn't be saved. Try again.");
  });
});

describe("Settings", () => {
  it("has no section or note in a copy that never shares", async () => {
    mac.available = false;
    await startUsage();
    expect([usageSection(), usageNote(false)]).toEqual([null, null]);
  });

  it("offers what was sent once something has been, without a restart", async () => {
    mac = { available: true, on: true, ask: false, sent: false };
    await startUsage();
    mac.sent = true;
    const section = usageSection()!;
    expect(section.textContent).not.toContain("Show what was sent");
    await flush();
    expect(section.textContent).toContain("Show what was sent");
  });

  it("shows the choice made in the note while it is open", async () => {
    await startUsage();
    const section = usageSection()!;
    document.body.replaceChildren(section);
    refuse = "That couldn't be saved. Try again.";
    section.querySelector<HTMLInputElement>('input[name="anonymous_usage"]')!.click();
    await flush();
    expect(section.textContent).toContain("That couldn't be saved.");
    refuse = null;
    press(usageNote(false)!, "Share");
    await flush();
    expect(section.textContent).not.toContain("That couldn't be saved.");
    expect(section.querySelector<HTMLInputElement>('input[name="anonymous_usage"]')!.checked).toBe(true);
  });

  it("switches sharing off, and shows what the Mac holds when that fails", async () => {
    mac = { available: true, on: true, ask: false, sent: true };
    await startUsage();
    const section = usageSection()!;
    document.body.replaceChildren(section);
    const box = () => section.querySelector<HTMLInputElement>('input[name="anonymous_usage"]')!;
    expect(section.textContent).toContain("Show what was sent");
    refuse = "That couldn't be saved. Try again.";
    box().click();
    await flush();
    expect([box().checked, section.querySelector('[role="status"]')!.textContent]).toEqual([true, "That couldn't be saved. Try again."]);
    refuse = null;
    box().click();
    await flush();
    expect([box().checked, sent("usage_set").at(-1)]).toEqual([false, { on: false }]);
    expect(section.querySelector('[role="status"]')!.textContent).toBe("Saved. Yoke stopped, and deleted everything not sent yet.");
  });
});
