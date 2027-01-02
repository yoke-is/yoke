// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn());
const signedIn = vi.hoisted(() => vi.fn<(real: () => boolean | undefined) => boolean | undefined>((real) => real()));
vi.mock("./signin", async (real) => {
  const signin = await real<typeof import("./signin")>();
  return { ...signin, signedInYet: () => signedIn(signin.signedInYet) };
});
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import { call, onRender, setMode, setView, state } from "./app";
import { failed } from "./called";
import { modal } from "./components/modal";
import { loadPerson } from "./signin";
import { openUsage, pageDrawn, resetUsage, setUsage, startUsage, usageNote, usageSection } from "./usage";

const flush = () => new Promise((r) => setTimeout(r));
let mac: { available: boolean; on: boolean; ask: boolean; sent: boolean };
let refuse: string | null;
/** Whether "off" that can't be saved holds for now, as it does in Rust. */
const OFF_UNSAVED = "Off until you quit Yoke, but that couldn't be saved. Try again.";
const sent = (cmd: string) => invoke.mock.calls.filter(([c]) => c === cmd).map(([, a]) => a);
const press = (el: HTMLElement, label: string) => [...el.querySelectorAll("button")].find((b) => b.textContent === label)!.click();

/** Puts the note on the page as the window does, with nothing over it. */
const onPage = (note: HTMLElement) => {
  document.body.replaceChildren(note);
  return vi.spyOn(document, "elementFromPoint").mockReturnValue(note);
};

beforeEach(() => {
  mac = { available: true, on: false, ask: true, sent: false };
  refuse = null;
  invoke.mockReset();
  invoke.mockImplementation(async (cmd: string, a?: { on?: boolean }) => {
    if (cmd === "usage_view") return { ...mac };
    if (cmd === "usage_set") {
      if (refuse) {
        if (!a!.on) mac = { ...mac, on: false, ask: false };
        throw { message: refuse };
      }
      mac = { ...mac, on: a!.on!, ask: false };
    }
    return null;
  });
  onRender(() => {});
  state.mode = { kind: "view" };
  state.view = "chat";
  state.loaded = true;
  state.projects = [{ id: "p" }] as typeof state.projects;
  state.selected = "p";
  state.status.clear();
  state.status.set("p", { kind: "failed", message: "x" });
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
});
afterEach(() => {
  resetUsage();
  vi.useRealTimers();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe("counting", () => {
  it("says nothing at all until sharing is on", async () => {
    await startUsage();
    pageDrawn();
    await call("memory_save", { text: "secret" });
    expect(sent("usage_count")).toEqual([]);
    expect(sent("usage_day")).toEqual([]);
  });

  it("names each page and feature once it is on, and never what was in them", async () => {
    mac = { ...mac, on: true, ask: false };
    await loadPerson();
    await startUsage();
    pageDrawn();
    await flush();
    pageDrawn();
    await flush();
    state.view = "board";
    pageDrawn();
    await flush();
    await call("memory_save", { text: "secret" });
    expect(sent("usage_count")).toEqual([{ feature: "chat" }, { feature: "board" }, { feature: "memory_saved" }]);
    expect(sent("usage_day")).toEqual([{ agents: 0, agentKinds: [], signedIn: false, voice: false }]);
  });

  it("says voice is on when Speak or Push to talk is picked", async () => {
    mac = { ...mac, on: true, ask: false };
    await loadPerson();
    for (const [mode, on] of [["speak", true], ["ptt", true], ["send", false]] as const) {
      localStorage.setItem("yoke.voice.mode", mode);
      invoke.mockClear();
      resetUsage();
      await startUsage();
      pageDrawn();
      expect(sent("usage_day").at(-1), mode).toMatchObject({ voice: on });
    }
    localStorage.removeItem("yoke.voice.mode");
  });

  it("tells which kind of thing failed and nothing of why, and nothing at all once it is off", async () => {
    mac = { ...mac, on: true, ask: false };
    await startUsage();
    const mocked = invoke.getMockImplementation()!;
    let answer: () => unknown = () => ({ ok: false, reason: "secret" });
    invoke.mockImplementation(async (cmd: string, a?: { on?: boolean }) => (cmd === "site_deploy" ? answer() : mocked(cmd, a)));
    await call("site_deploy", { id: "p" });
    answer = () => { throw { kind: "failed", message: "secret" }; };
    await call("site_deploy", { id: "p" }).catch(() => {});
    failed("sign_in_failed");
    answer = () => ({ ok: true });
    await call("site_deploy", { id: "p" });
    expect(sent("usage_problem")).toEqual([{ kind: "deploy_failed" }, { kind: "deploy_failed" }, { kind: "sign_in_failed" }]);
    await setUsage(false);
    failed("update_failed");
    expect(sent("usage_problem")).toHaveLength(3);
  });

  it("counts only the page it ends on when going there takes several draws", async () => {
    mac = { ...mac, on: true, ask: false };
    state.mode = { kind: "inbox" };
    state.view = "board";
    onRender(pageDrawn);
    await startUsage();
    await flush();
    // As an Inbox card's "Show in the chat" does.
    setMode({ kind: "view" });
    setView("chat");
    await flush();
    expect(sent("usage_count")).toEqual([{ feature: "inbox" }, { feature: "chat" }]);
  });

  it("counts no page until there is a project to show", async () => {
    mac = { ...mac, on: true, ask: false };
    state.projects = [];
    await startUsage();
    pageDrawn();
    await flush();
    expect(sent("usage_count")).toEqual([]);
    state.projects = [{ id: "p" }] as typeof state.projects;
    pageDrawn();
    await flush();
    expect(sent("usage_count")).toEqual([{ feature: "chat" }]);
  });

  it("counts a swarm that two projects share once", async () => {
    mac = { ...mac, on: true, ask: false };
    const kitchen = { host: "local", name: "k" };
    state.projects = [{ id: "a", kitchen }, { id: "b", kitchen }] as typeof state.projects;
    for (const id of ["a", "b"]) state.status.set(id, { kitchen_id: "k", agents: ["x", "y", "z"].map((name) => ({ name, backend: "claude" })) } as never);
    await loadPerson();
    await startUsage();
    pageDrawn();
    expect(sent("usage_day")).toEqual([{ agents: 3, agentKinds: ["claude"], signedIn: false, voice: false }]);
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
    expect(sent("usage_day")).toEqual([{ agents: 1, agentKinds: ["claude"], signedIn: false, voice: false }]);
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
    expect(sent("usage_day")).toEqual([{ agents: 1, agentKinds: ["codex"], signedIn: false, voice: false }]);
  });

  it("leaves out the agents of a project someone else hosts", async () => {
    mac = { ...mac, on: true, ask: false };
    const before = state.joined;
    state.joined = [{ room: "theirs" }] as typeof state.joined;
    state.status.set("mine", { kitchen_id: "k", agents: [{ name: "x", backend: "claude" }] } as never);
    state.status.set("theirs", { kitchen_id: "g", agents: [{ name: "y", backend: "codex" }] } as never);
    await loadPerson();
    await startUsage();
    pageDrawn();
    state.joined = before;
    expect(sent("usage_day")[0]).toEqual({ agents: 1, agentKinds: ["claude"], signedIn: false, voice: false });
  });

  it("says nothing of a day while another app is in front, or before it knows who is signed in", async () => {
    mac = { ...mac, on: true, ask: false };
    vi.mocked(document.hasFocus).mockReturnValue(false);
    await loadPerson();
    await startUsage();
    pageDrawn();
    expect(sent("usage_day")).toEqual([]);
    vi.mocked(document.hasFocus).mockReturnValue(true);
    signedIn.mockReturnValueOnce(undefined);
    pageDrawn();
    expect(sent("usage_day")).toEqual([]);
    pageDrawn();
    expect(sent("usage_day")).toHaveLength(1);
  });

  it("tells the setup again when sharing is turned back on, which started from nothing", async () => {
    mac = { ...mac, on: true, ask: false };
    await loadPerson();
    await startUsage();
    pageDrawn();
    await setUsage(false);
    await setUsage(true);
    expect(sent("usage_day")).toHaveLength(1);
    pageDrawn();
    expect(sent("usage_day")).toHaveLength(2);
  });

  it("doesn't count what was refused", async () => {
    mac = { ...mac, on: true, ask: false };
    await startUsage();
    invoke.mockRejectedValueOnce("no");
    await call("memory_save", {}).catch(() => {});
    expect(sent("usage_count")).toEqual([]);
  });
});

describe("the note", () => {
  it("shows until it is answered, and Share turns sharing on", async () => {
    expect(usageNote(false)).toBeNull();
    await startUsage();
    expect(usageNote(true)).toBeNull();
    const note = usageNote(false)!;
    expect(usageNote(false), "a redraw keeps the element, and the focus in it").toBe(note);
    expect(note.textContent).toContain("Share anonymous usage?");
    expect(note.textContent).toContain("a random id for this install");
    press(note, "Share");
    await flush();
    expect(sent("usage_set")).toEqual([{ on: true }]);
    expect(usageNote(false)).toBeNull();
  });

  it("is built again when a window that only joined projects adds one of its own", async () => {
    await startUsage();
    state.role = "guest";
    try {
      expect(usageNote(false)!.textContent).toContain("in the menu at the bottom of the sidebar, under Anonymous usage");
    } finally {
      state.role = "host";
    }
    expect(usageNote(false)!.textContent).toContain("in Settings under Anonymous usage");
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

  it("offers Turn off beside OK when sharing starts on, and the X leaves it on", async () => {
    mac = { ...mac, on: true };
    await startUsage();
    const note = usageNote(false)!;
    expect(note.textContent).toContain("Yoke shares anonymous usage.");
    const buttons = [...note.querySelectorAll<HTMLButtonElement>(".actions button")];
    expect(buttons.map((b) => [b.textContent, b.className])).toEqual([["Turn off", "btn"], ["OK", "btn"]]);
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

  it("counts nothing until the Mac knows it is up, then the page on screen and the day", async () => {
    vi.useFakeTimers();
    mac = { ...mac, on: true };
    await loadPerson();
    await startUsage();
    pageDrawn();
    await call("memory_save", {});
    const note = usageNote(false)!;
    pageDrawn();
    expect([sent("usage_noted"), sent("usage_count"), sent("usage_day")]).toEqual([[], [], []]);
    onPage(note);
    await vi.advanceTimersByTimeAsync(1000);
    expect([sent("usage_noted"), sent("usage_count")]).toEqual([[{ readable: false }], [{ feature: "chat" }]]);
    expect(sent("usage_day")).toHaveLength(1);
    pageDrawn();
    expect(sent("usage_count")).toHaveLength(1);
  });

  it("tells the Mac it could be read after ten minutes in sight, and no other time counts", async () => {
    vi.useFakeTimers();
    mac = { ...mac, on: true };
    await startUsage();
    const min = (n: number) => vi.advanceTimersByTimeAsync(n * 60_000);
    const note = usageNote(false)!;
    const at = onPage(note);
    await min(5);
    // A dialog over it.
    at.mockReturnValue(document.body);
    await min(60);
    // Another screen in its place, without a draw of its own.
    at.mockReturnValue(note);
    note.remove();
    await min(60);
    document.body.append(note);
    const seen = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    await min(60);
    seen.mockReturnValue("visible");
    // Another app in front.
    vi.mocked(document.hasFocus).mockReturnValue(false);
    await min(60);
    vi.mocked(document.hasFocus).mockReturnValue(true);
    await min(4);
    expect(sent("usage_noted")).toEqual([{ readable: false }]);
    await min(1);
    expect(sent("usage_noted")).toEqual([{ readable: false }, { readable: true }]);
    await min(60);
    expect(sent("usage_noted")).toHaveLength(2);
  });

  it("tells the Mac again when it couldn't be told, and then counts", async () => {
    vi.useFakeTimers();
    mac = { ...mac, on: true };
    await startUsage();
    onPage(usageNote(false)!);
    invoke.mockRejectedValueOnce("no");
    await vi.advanceTimersByTimeAsync(1000);
    expect(sent("usage_count")).toEqual([]);
    await vi.advanceTimersByTimeAsync(1000);
    expect([sent("usage_noted").length, sent("usage_count")]).toEqual([2, [{ feature: "chat" }]]);
  });

  it("isn't seen under a toast, which presses go through", async () => {
    vi.useFakeTimers();
    mac = { ...mac, on: true };
    await startUsage();
    const note = usageNote(false)!;
    onPage(note);
    const toast = document.createElement("div");
    toast.className = "toast";
    document.body.append(toast);
    const at = (x: number, y: number) => () => new DOMRect(x, y, 100, 50);
    note.getBoundingClientRect = at(100, 100);
    toast.getBoundingClientRect = at(150, 140);
    await vi.advanceTimersByTimeAsync(3000);
    expect(sent("usage_noted")).toEqual([]);
    toast.getBoundingClientRect = at(150, 151);
    await vi.advanceTimersByTimeAsync(1000);
    expect(sent("usage_noted")).toEqual([{ readable: false }]);
  });

  it("stays when Turn off couldn't be saved, and says so, until it is or the note is closed", async () => {
    mac = { ...mac, on: true };
    refuse = OFF_UNSAVED;
    await startUsage();
    const first = usageNote(false)!;
    document.body.replaceChildren(first);
    const off = [...first.querySelectorAll("button")].find((b) => b.textContent === "Turn off")!;
    off.focus();
    off.click();
    await flush();
    const note = usageNote(false)!;
    expect(note, "drawn again as it was, so the keyboard stays").toBe(first);
    expect(document.activeElement).toBe(off);
    const alert = note.querySelector('[role="alert"]');
    off.click();
    usageNote(false);
    expect(note.querySelector('[role="alert"]')).toBeNull();
    await flush();
    usageNote(false);
    expect(note.querySelector('[role="alert"]'), "said again").not.toBe(alert);
    expect(note.querySelector('[role="alert"]')!.textContent).toBe(OFF_UNSAVED);
    refuse = null;
    press(note, "Turn off");
    await flush();
    expect(usageNote(false)).toBeNull();
    expect(sent("usage_set")).toEqual([{ on: false }, { on: false }, { on: false }]);

    resetUsage();
    mac = { ...mac, on: true, ask: true };
    refuse = OFF_UNSAVED;
    await startUsage();
    press(usageNote(false)!, "Turn off");
    await flush();
    usageNote(false)!.querySelector<HTMLElement>(".dialog-x")!.click();
    await flush();
    expect(usageNote(false)).toBeNull();
    expect(sent("usage_set"), "closing it never turns sharing back on").toHaveLength(4);
  });

  it("stays, with the reason, when the choice couldn't be saved, and takes one press at a time", async () => {
    refuse = "That couldn't be saved. Try again.";
    await startUsage();
    const note = usageNote(false)!;
    onRender(() => void usageNote(false));
    press(note, "Share");
    press(note, "Don't share");
    expect([...note.querySelectorAll<HTMLButtonElement>(".actions button")].every((b) => b.getAttribute("aria-disabled") === "true")).toBe(true);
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

  it("opens in a dialog for a guest, whose note says where to find it", async () => {
    state.role = "guest";
    try {
      mac = { ...mac, on: true };
      await startUsage();
      expect(usageNote(false)!.textContent).toContain("You can change this in the menu at the bottom of the sidebar, under Anonymous usage.");
      openUsage();
      openUsage();
      expect(document.querySelectorAll("dialog.usage-dialog")).toHaveLength(1);
      const first = document.activeElement;
      await flush();
      expect(document.activeElement).not.toBe(first);
      expect(document.activeElement).toBe(document.querySelector('dialog.usage-dialog input[name="anonymous_usage"]'));
      document.querySelector<HTMLInputElement>('dialog.usage-dialog input[name="anonymous_usage"]')!.click();
      await flush();
      expect(sent("usage_set")).toEqual([{ on: false }]);
      expect(document.querySelector("dialog.usage-dialog")!.textContent).toContain("Saved. Yoke stopped");
      document.querySelector<HTMLElement>("dialog.usage-dialog .dialog-x")!.click();
      expect(document.querySelector("dialog.usage-dialog")).toBeNull();
    } finally {
      state.role = "host";
    }
    expect(usageNote(false)).toBeNull();
  });

  it("gives the keyboard back to the account row, also one drawn again while it was open", async () => {
    mac = { ...mac, on: true, ask: false };
    await startUsage();
    const row = () => {
      const account = document.createElement("div");
      account.className = "account";
      const more = document.createElement("button");
      more.className = "account-more";
      account.append(more);
      return account;
    };
    const first = row();
    document.body.append(first);
    openUsage();
    const again = row();
    first.replaceWith(again);
    document.querySelector<HTMLElement>("dialog.usage-dialog .dialog-x")!.click();
    expect(document.activeElement).toBe(again.firstElementChild);
  });

  it("keeps Tab in the guest's dialog, and Escape closes only that", async () => {
    mac = { ...mac, on: true, ask: false };
    await startUsage();
    const behind = vi.fn();
    const release = modal(document.body.appendChild(document.createElement("div")), { escape: behind });
    openUsage();
    const dialog = document.querySelector("dialog.usage-dialog")!;
    const box = dialog.querySelector("input")!;
    expect(document.activeElement).toBe(box);
    const key = (name: string, shiftKey = false) => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: name, shiftKey, bubbles: true, cancelable: true }));
    key("Tab");
    expect(document.activeElement, "round to the first control").toBe(dialog.querySelector(".dialog-x"));
    key("Tab", true);
    expect(document.activeElement).toBe(box);
    key("Escape");
    expect(document.querySelector("dialog.usage-dialog")).toBeNull();
    expect(behind).not.toHaveBeenCalled();
    release();
  });

  it("keeps the keyboard on Show what was sent when the file can't be shown", async () => {
    mac = { available: true, on: true, ask: false, sent: true };
    await startUsage();
    const section = usageSection()!;
    document.body.replaceChildren(section);
    await flush();
    const show = () => [...section.querySelectorAll("button")].find((b) => b.textContent === "Show what was sent")!;
    const first = show();
    first.focus();
    invoke.mockRejectedValueOnce({ message: "No file." });
    first.click();
    await flush();
    expect(section.textContent).toContain("No file.");
    expect(show()).not.toBe(first);
    expect(document.activeElement).toBe(show());
  });

  it("closes a note whose choice couldn't be saved once Settings saves it", async () => {
    mac = { ...mac, on: true };
    refuse = OFF_UNSAVED;
    await startUsage();
    const section = usageSection()!;
    document.body.replaceChildren(section);
    press(usageNote(false)!, "Turn off");
    await flush();
    expect(usageNote(false)).not.toBeNull();
    refuse = null;
    section.querySelector<HTMLInputElement>('input[name="anonymous_usage"]')!.click();
    await flush();
    expect(usageNote(false)).toBeNull();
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
    refuse = OFF_UNSAVED;
    box().focus();
    box().click();
    await flush();
    expect([box().checked, section.querySelector('[role="status"]')!.textContent]).toEqual([false, OFF_UNSAVED]);
    expect(document.activeElement, "the keyboard stays on the switch").toBe(box());
    refuse = null;
    press(section, "Try again");
    await flush();
    expect([box().checked, sent("usage_set")]).toEqual([false, [{ on: false }, { on: false }]]);
    expect(section.textContent).not.toContain("Try again");
    expect(section.querySelector('[role="status"]')!.textContent).toBe("Saved. Yoke stopped, and deleted everything not sent yet.");
  });
});
