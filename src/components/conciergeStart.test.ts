// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const p = { id: "p", name: "Site", folder: "/s", kitchen: { host: "local", name: "site" }, chief: "AD" };
const lead = (over: object) => ({ kitchen_id: "k", agents: [{ name: "sous", role: "sous", state: "idle", active: null, ...over }] });
const FAILED = lead({ state: "blocked", blocked: { kind: "startup", reason: "No startup check-in within 30 seconds; the agent may be waiting at a popup." } });
let status: unknown;
let signedIn = true;
let startFails: string | null = null;
let signInFails = false;
let canStart: unknown = true;
const state = { role: "host", projects: [p], selected: "p" as string | null, status: new Map<string, unknown>(), beads: new Map(), mode: { kind: "view" }, joined: [] as unknown[] };
const call = vi.fn(async (cmd: string, _a?: unknown): Promise<unknown> => {
  if (cmd === "setup_status") return ["claude", "sign_in"].map((id) => ({ id, done: id === "claude" || signedIn, detail: "sign in to Claude, then come back" }));
  if (cmd === "kitchen_status") { if ((status as { kind?: string }).kind) throw status; return status; }
  if (cmd === "setup_install" && signInFails) throw { kind: "failed", message: "no Terminal" };
  if (cmd === "concierge_can_start") { if (canStart === "fails") throw { kind: "unreachable", message: "away" }; return canStart; }
  if (cmd === "concierge_start_again") { if (startFails) { status = { kind: "concierge_down", message: "off" }; throw { kind: "failed", message: startFails }; } status = lead({}); }
  return null;
});
const app = {
  call, state, render: vi.fn(), refreshProject: vi.fn(), setView: vi.fn(), setMode: vi.fn(), initBeads: vi.fn(), showNotice: vi.fn(), selectedProject: () => p,
  statusWriter: (id: string) => (st: unknown) => void state.status.set(id, st),
};
vi.mock("../app", () => app);
const store = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k), clear: () => store.clear() });

const START = 1_800_000_000_000;
const sent = { type: "sent", id: "01A", at: START, text: "Set up my site", to: "p", label: "AD" };

describe("a new project's chat", () => {
  let draw: () => HTMLElement;
  let events: (e: unknown[]) => void;
  const set = (st: unknown) => { status = st; state.status.set("p", st); };
  const says = () => draw().querySelector(".concierge-start")?.querySelector("p")?.textContent ?? null;
  const press = () => draw().querySelector<HTMLButtonElement>(".concierge-start .btn");

  beforeEach(async () => {
    vi.resetModules();
    vi.useFakeTimers({ now: START });
    call.mockClear();
    signedIn = true;
    startFails = null;
    signInFails = false;
    canStart = true;
    p.kitchen.name = "site";
    (await import("../stopSignal")).observeStop(false);
    const { chat } = await import("../chat");
    const view = await import("./chatView");
    chat.stillAsking.set("p", new Set(["01A"]));
    events = (e) => void chat.threads.set("p", e as never);
    draw = () => view.chatView(p as never);
    events([sent]);
  });
  afterEach(() => vi.useRealTimers());

  it("says a slow start is getting ready, then nothing once it is up", async () => {
    set(lead({ state: "starting" }));
    expect(says()).toMatch(/^AD is getting ready\./);
    expect(press()).toBeNull();
    status = lead({ state: "busy" });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(says()).toBeNull();
  });

  it("starts a Concierge that failed to start again, and its wait begins anew", async () => {
    set(FAILED);
    draw();
    await vi.advanceTimersByTimeAsync(61_000);
    expect(says()).toMatch(/^AD didn't start\./);
    press()!.click();
    expect(says()).toMatch(/^AD is getting ready\./);
    await vi.advanceTimersByTimeAsync(0);
    expect(call).toHaveBeenCalledWith("concierge_start_again", { id: "p" });
    expect(says()).toBeNull();
  });

  it("offers the press again when starting it failed, though its swarm is now closed", async () => {
    set(FAILED);
    draw();
    await vi.advanceTimersByTimeAsync(61_000);
    startFails = "command failed: no room";
    press()!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(draw().querySelector(".restart-chat")).toBeNull();
    expect(draw().querySelector(".concierge-start-error")!.textContent).toBe("That didn't work. Try again, or write to us from Help.");
    expect(draw().querySelector(".restart-details p")!.textContent).toBe("command failed: no room");
    startFails = null;
    press()!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(draw().querySelector(".concierge-start-error")).toBeNull();
    expect(says()).toBeNull();
  });

  it("opens the sign-in for a signed-out Claude, and starts the Concierge once signed in", async () => {
    signedIn = false;
    set(FAILED);
    draw();
    for (let i = 0; i < 21; i++) { await vi.advanceTimersByTimeAsync(3_000); draw(); }
    expect(says()).toMatch(/^Claude isn't signed in on this Mac/);
    expect(press()!.textContent).toBe("Sign in to Claude");
    press()!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(call).toHaveBeenCalledWith("setup_install", { step: "sign_in" });
    expect(says()).toMatch(/^Finish signing in/);
    expect(call).not.toHaveBeenCalledWith("concierge_start_again", { id: "p" });
    signedIn = true;
    await vi.advanceTimersByTimeAsync(3_100);
    expect(call).toHaveBeenCalledWith("concierge_start_again", { id: "p" });
    expect(says()).toBeNull();
  });

  it("gives no button where the Concierge can't be started again safely, and starts nothing after a sign-in", async () => {
    canStart = false;
    signedIn = false;
    set(FAILED);
    draw();
    for (let i = 0; i < 21; i++) { await vi.advanceTimersByTimeAsync(3_000); draw(); }
    press()!.click();
    await vi.advanceTimersByTimeAsync(0);
    signedIn = true;
    await vi.advanceTimersByTimeAsync(3_100);
    expect(says()).toMatch(/^AD didn't start\..*file a ticket from Help/);
    expect(press()).toBeNull();
    expect(call).not.toHaveBeenCalledWith("concierge_start_again", { id: "p" });
  });

  it("checks again whether it can be started, when the check failed", async () => {
    canStart = "fails";
    set(FAILED);
    draw();
    for (let i = 0; i < 21; i++) { await vi.advanceTimersByTimeAsync(3_000); draw(); }
    expect(says()).toMatch(/Yoke couldn't check/);
    expect(press()).toBeNull();
    canStart = true;
    for (let i = 0; i < 5; i++) { await vi.advanceTimersByTimeAsync(3_000); draw(); }
    expect(press()!.textContent).toBe("Start it again");
  });

  it("says nothing of a Concierge, and asks for no status, in a project without agents", async () => {
    p.kitchen.name = "no-swarm:p";
    set({ kitchen_id: "", agents: [] });
    draw();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(says()).toBeNull();
    expect(call.mock.calls.filter(([c]) => ["kitchen_status", "concierge_can_start"].includes(c))).toEqual([]);
  });

  it("leaves Hand it out on screen, whatever the Concierge waits on", async () => {
    const buttons = () => [...draw().querySelectorAll(".concierge-start .btn, .restart-chat .btn")].map((b) => b.textContent);
    const held = (over: object) => set({ ...lead(over), awaiting_release: true });
    await vi.advanceTimersByTimeAsync(90_000);
    held({});
    expect(says()).toBeNull();
    expect(buttons()).toEqual(["Hand it out"]);
    held({ state: "blocked", blocked: { kind: "approval", reason: "Needs approval: Bash" } });
    expect(buttons()).toEqual(["See its screen", "Hand it out"]);
  });

  it("offers no Ask again on the message while its work waits to be handed out, and does after", async () => {
    const asks = () => [...draw().querySelectorAll("button")].filter((b) => /^Ask again/.test(b.getAttribute("aria-label") ?? b.textContent!)).length;
    const { chat } = await import("../chat");
    chat.stillAsking.set("p", new Set());
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    for (const retry of [null, 5]) {
      if (retry) events([sent, { type: "asked_again", id: "01A", at: START + 60_000, resent: false, ticket: "t", retry }]);
      set({ ...lead({}), awaiting_release: true });
      expect(asks()).toBe(0);
      expect(draw().textContent).toContain("Hand it out");
      set(lead({}));
      expect(asks()).toBeGreaterThan(0);
    }
  });

  it("drops why a start failed once the swarm is up another way", async () => {
    set(FAILED);
    draw();
    await vi.advanceTimersByTimeAsync(61_000);
    startFails = "command failed: no room";
    press()!.click();
    await vi.advanceTimersByTimeAsync(0);
    set(lead({}));
    draw();
    set(FAILED);
    expect(draw().querySelector(".concierge-start-error")).toBeNull();
  });

  it("says when the sign-in couldn't open, for a Concierge that is up", async () => {
    signedIn = false;
    signInFails = true;
    set(lead({}));
    draw();
    for (let i = 0; i < 21; i++) { await vi.advanceTimersByTimeAsync(3_000); draw(); }
    press()!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(draw().querySelector(".concierge-start-error")!.textContent).toMatch(/^Yoke couldn't open the sign-in/);
    // Signed in from Terminal instead, that is over.
    signedIn = true;
    for (let i = 0; i < 12; i++) { await vi.advanceTimersByTimeAsync(3_000); draw(); }
    expect(says()).toMatch(/hasn't taken your message yet/);
    expect(draw().querySelector(".concierge-start-error")).toBeNull();
  });

  it("draws a cancelled message", () => {
    set(lead({}));
    events([sent, { type: "cancelled", id: "01A", at: START + 1 }]);
    expect(draw().textContent).toContain("Cancelled");
  });

  it("draws an answered message", () => {
    set(lead({}));
    events([sent, { type: "reply", id: "01A", at: START + 1, file: "01A.md", seq: null, is_final: true, text: "All set." }]);
    expect(draw().textContent).toContain("1 reply");
  });

  it("says there is no answer yet, or that Yoke stopped asking, without a count", async () => {
    const { chat } = await import("../chat");
    chat.stillAsking.set("p", new Set());
    // No Concierge listed, so the note above has nothing to say.
    set({ kitchen_id: "k", agents: [] });
    const line = (retry: number) => {
      events([sent, { type: "asked_again", id: "01A", at: START + 60_000, resent: false, ticket: "t", retry }]);
      return [...draw().querySelectorAll<HTMLElement>(".working.slow")].find((el) => el.textContent!.includes("answered"))!;
    };
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(line(5).textContent).toBe("AD hasn't answered yet.Ask again");
    expect(line(5).title).toMatch(/^Yoke asks again on its own/);
    expect(line(13).textContent).toBe("AD hadn't answered when Yoke stopped asking.Ask again");
    expect(line(13).title).toBe("");
  });

  it("counts no tries for a first message, and does after the Concierge has written", async () => {
    set(lead({}));
    const again = { type: "asked_again", id: "01A", at: START + 60_000, resent: false, ticket: "t", retry: 2 };
    events([sent, again]);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(draw().textContent).not.toMatch(/Retry|retry|\d+ times| of 13/);
    expect(says()).toMatch(/^AD is up, but hasn't taken your message yet/);
    events([sent, again, { type: "posted", id: "x", at: START, file: "a.md", text: "Hello", by_concierge: true }]);
    expect(draw().textContent).toMatch(/Retry 2 of 13/);
    expect(says()).toBeNull();
  });
});
