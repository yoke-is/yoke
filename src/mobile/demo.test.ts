// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

const core = vi.hoisted(() => ({ invoke: vi.fn(), on: new Map<string, (e: { payload: unknown }) => void>() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: core.invoke }));
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "0.1.0" }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (name: string, f: (e: { payload: unknown }) => void) => void core.on.set(name, f),
}));
vi.mock("@tauri-apps/plugin-barcode-scanner", () => ({
  cancel: vi.fn(),
  checkPermissions: vi.fn(),
  requestPermissions: vi.fn(),
  scan: vi.fn(),
  Format: { QRCode: "QR_CODE" },
}));

const text = () => document.getElementById("app")!.textContent!;
const buttons = () => [...document.querySelectorAll<HTMLButtonElement>("#app button")];
const tap = (label: string) => buttons().find((b) => b.textContent!.startsWith(label))!.click();
const settle = () => new Promise((r) => setTimeout(r, 0));

/** The phone's own page, as a fresh install opens it. */
async function launch() {
  await import("./main");
  await settle();
}

// Each launch listens on the one document: take a launch's listeners off with it.
const heard: [string, EventListenerOrEventListenerObject][] = [];
const listenOn = document.addEventListener.bind(document);
document.addEventListener = (name: string, f: EventListenerOrEventListenerObject) => {
  heard.push([name, f]);
  listenOn(name, f);
};

beforeEach(() => {
  for (const [name, f] of heard.splice(0)) document.removeEventListener(name, f);
  vi.resetModules();
  core.on.clear();
  core.invoke.mockReset().mockImplementation(async (cmd: string) => {
    if (cmd === "link_state") return { kind: "unpaired" };
    if (cmd === "account_state") return { kind: "signed_out" };
    if (cmd === "control_state") return { version: 0, projects: null, boards: {}, threads: {}, asks: [] };
    return null;
  });
  document.body.innerHTML = '<div id="app"></div>';
});

describe("the demo", () => {
  it("opens in one tap on a fresh install, and leaving it returns to pairing", async () => {
    await launch();
    expect(text()).toContain("Pair with your Mac");
    tap("Try a demo");
    expect(text()).toContain("Demo. These projects are samples, and you can only look.");
    expect(document.querySelectorAll(".rows li")).toHaveLength(3);
    tap("Inbox");
    expect(document.querySelectorAll(".rows li")).toHaveLength(1);
    tap("Should the order form");
    expect(document.querySelector("h1")!.textContent).toBe("Bakery website");
    expect(document.querySelectorAll(".demo-chat li")).toHaveLength(4);
    tap("Back");
    expect(document.querySelector("h1")!.textContent).toBe("Inbox");
    tap("Leave demo");
    expect(text()).toContain("Pair with your Mac");
    expect(text()).not.toContain("Demo.");
    expect(document.querySelector(".demo")).toBeNull();
  });

  it.each([false, true])("makes no network call and asks the app core for nothing, wherever the person goes in it (usage shared: %s)", async (shared) => {
    const answer = core.invoke.getMockImplementation()!;
    core.invoke.mockImplementation(async (cmd: string) =>
      cmd === "usage_view" ? { available: shared, on: shared, ask: false, sent: false } : answer(cmd));
    const net = vi.fn(() => {
      throw new Error("the demo went to the network");
    });
    for (const name of ["fetch", "XMLHttpRequest", "WebSocket", "EventSource"]) vi.stubGlobal(name, net);
    vi.stubGlobal("Image", net);
    try {
      await launch();
      core.invoke.mockClear();
      tap("Try a demo");
      for (const tab of ["Projects", "Inbox"]) {
        tap(tab);
        const rows = document.querySelectorAll(".rows li").length;
        expect(rows).toBeGreaterThan(0);
        for (let i = 0; i < rows; i++) {
          document.querySelectorAll<HTMLButtonElement>(".rows li button")[i].click();
          expect(document.querySelectorAll(".demo-chat li").length).toBeGreaterThan(0);
          expect(document.querySelectorAll("#app [src], #app [href]")).toHaveLength(0);
          tap("Back");
        }
      }
      // Coming back to the app reconnects a paired phone; in the demo there is nothing to reconnect.
      document.dispatchEvent(new Event("visibilitychange"));
      await settle();
      expect(core.invoke.mock.calls).toEqual([]);
      expect(net).not.toHaveBeenCalled();
      // Leaving does the wake that was held off: it also retries what an offline unpair left undone.
      tap("Leave demo");
      expect(core.invoke.mock.calls).toEqual([...(shared ? [["usage_opened", { signedIn: false }], ["usage_view"]] : []), ["link_wake"]]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("stays put when the app redraws, and gives way to a Mac the phone is paired with", async () => {
    await launch();
    tap("Try a demo");
    tap("Bakery website");
    core.on.get("link")!({ payload: { kind: "unpaired" } });
    expect(document.querySelector("h1")!.textContent).toBe("Bakery website");
    core.on.get("link")!({ payload: { kind: "connecting", mac: "imac" } });
    expect(text()).toContain("Connecting to imac");
    expect(text()).not.toContain("Demo.");
  });

  it("asks the app core for nothing when the sign-in is only found out after it opened", async () => {
    const answer = core.invoke.getMockImplementation()!;
    let found = (_: unknown) => {};
    core.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "usage_view") return { available: true, on: true, ask: false, sent: false };
      return cmd === "account_state" ? new Promise((r) => (found = r)) : answer(cmd);
    });
    await launch();
    tap("Try a demo");
    core.invoke.mockClear();
    found({ kind: "signed_out" });
    await settle();
    expect(core.invoke.mock.calls).toEqual([]);
    tap("Leave demo");
    expect(core.invoke.mock.calls.map(([cmd]) => cmd)).toContain("usage_opened");
  });

  it("does not count the sign-in sheet as time the usage note was in sight", async () => {
    const answer = core.invoke.getMockImplementation()!;
    core.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "usage_view") return { available: true, on: true, ask: true, sent: false };
      if (cmd === "usage_noted") return false;
      return cmd === "sign_in" ? new Promise(() => {}) : answer(cmd);
    });
    vi.useFakeTimers();
    try {
      await import("./main");
      await vi.advanceTimersByTimeAsync(20_000);
      const told = () => core.invoke.mock.calls.filter(([cmd]) => cmd === "usage_noted").length;
      expect(told()).toBeGreaterThan(1);
      tap("Settings");
      tap("Sign up or log in");
      const before = told();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(told()).toBe(before);
    } finally {
      vi.useRealTimers();
    }
  });

  it("says the app was opened once a paired Mac takes its place, with usage shared", async () => {
    const answer = core.invoke.getMockImplementation()!;
    core.invoke.mockImplementation(async (cmd: string) =>
      cmd === "usage_view" ? { available: true, on: true, ask: false, sent: false } : answer(cmd));
    await launch();
    tap("Try a demo");
    core.invoke.mockClear();
    const opened = () => core.invoke.mock.calls.filter(([cmd]) => cmd === "usage_opened").length;
    core.on.get("link")!({ payload: { kind: "unpaired" } });
    expect(opened()).toBe(0);
    core.on.get("link")!({ payload: { kind: "connecting", mac: "imac" } });
    core.on.get("link")!({ payload: { kind: "connected", mac: "imac" } });
    expect(opened()).toBe(1);
  });

  it("opens over a chat the phone lost its Mac in, and pairing again shows the projects, not that chat", async () => {
    await launch();
    const link = core.on.get("link")!;
    link({ payload: { kind: "connected", mac: "imac" } });
    core.on.get("control")!({ payload: { version: 1, projects: [{ id: "p1", name: "Search", agents: ["Fern"] }], boards: {}, threads: {}, asks: [] } });
    tap("Search");
    expect(document.querySelector("h1")!.textContent).toBe("Search");
    link({ payload: { kind: "unpaired" } });
    tap("Try a demo");
    core.invoke.mockClear();
    tap("Bakery website");
    expect(document.querySelector("h1")!.textContent).toBe("Bakery website");
    expect(core.invoke.mock.calls).toEqual([]);
    link({ payload: { kind: "connected", mac: "imac" } });
    expect(document.querySelector("h1")!.textContent).toBe("Projects");
    expect(text()).toContain("Search");
    expect(text()).not.toContain("Demo.");
  });

  it("asks no one for a name while it is open, and asks once the phone is paired again", async () => {
    let answer = (_: string) => {};
    const usual = core.invoke.getMockImplementation()!;
    core.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "account_state") return { kind: "signed_in", person: { sub: "u1", name: "", email: "sam@example.com" } };
      if (cmd === "name_needed") return new Promise((r) => { answer = r; });
      return usual(cmd);
    });
    const asked = () => core.invoke.mock.calls.filter(([cmd]) => cmd === "name_needed").length;
    const question = () => document.querySelector("dialog.name-ask");
    await launch();
    const link = core.on.get("link")!;
    core.on.get("control")!({ payload: { version: 1, projects: [{ id: "p1", name: "Search", agents: ["Fern"] }], boards: {}, threads: {}, asks: [] } });
    link({ payload: { kind: "connected", mac: "imac" } });
    expect(asked()).toBe(1);
    // The Mac unpairs this phone before the server has said whether the account has a name.
    link({ payload: { kind: "unpaired" } });
    tap("Try a demo");
    answer("u1");
    await settle();
    tap("Bakery website");
    link({ payload: { kind: "unpaired" } });
    await settle();
    expect(question()).toBeNull();
    expect(asked()).toBe(1);
    link({ payload: { kind: "connected", mac: "imac" } });
    expect(asked()).toBe(2);
    answer("u1");
    await settle();
    expect(question()).not.toBeNull();
    expect(text()).toContain("Search");
  });

  it("gives way to a scan started just before it, which needs its Cancel in view", async () => {
    const camera = await import("@tauri-apps/plugin-barcode-scanner");
    let allow = (_: "granted") => {};
    vi.mocked(camera.checkPermissions).mockReturnValueOnce(new Promise((r) => { allow = r; }));
    let stop = (_: Error) => {};
    vi.mocked(camera.scan).mockReturnValueOnce(new Promise((_, reject) => { stop = reject; }));
    await launch();
    tap("Scan the code");
    tap("Try a demo");
    expect(text()).toContain("Demo.");
    allow("granted");
    await settle();
    expect(text()).toContain("Point the camera at the code on your Mac.");
    expect(buttons().map((b) => b.textContent)).toEqual(["Cancel"]);
    stop(new Error("cancelled"));
    await settle();
    expect(text()).toContain("Pair with your Mac");
    expect(text()).not.toContain("Demo.");
  });
});
