// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ call: vi.fn(), render: vi.fn(), setMode: vi.fn(), state: { role: "host" as string } }));
vi.mock("../app", () => app);
const events = vi.hoisted(() => ({ handlers: new Map<string, (e: { payload: unknown }) => void>() }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (name: string, fn: (e: { payload: unknown }) => void) => (events.handlers.set(name, fn), () => events.handlers.delete(name)),
}));

const saved = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => void saved.set(k, v) });

const ON = { enabled: true, active: true, balance_units: 100, units_per_credit: 1, problem: null };
const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};

let status: unknown = ON;
let charge: unknown = { status: "ok", balance_units: 1 };

function body(text: string) {
  const el = document.createElement("div");
  el.innerHTML = `<p>${text}</p>`;
  return el;
}

const cmds = () => app.call.mock.calls.map(([cmd]) => cmd);
const spoken = () => app.call.mock.calls.filter(([cmd]) => cmd === "tts_speak").map(([, a]) => a as { id: string; text: string });
const finish = (id: string) => events.handlers.get("tts_done")?.({ payload: { id } });

/** Fresh modules, with `ai_status` answering `status`; returns the switch module and its button. */
async function load() {
  vi.resetModules();
  app.call.mockReset();
  app.render.mockReset();
  app.setMode.mockReset();
  events.handlers.clear();
  app.call.mockImplementation(async (cmd: string) => {
    if (cmd === "ai_status") {
      if (status instanceof Error) throw status;
      return status;
    }
    if (cmd === "tts_charge") return charge;
    if (cmd === "voices_get") return { voices: {}, speed: {} };
    if (cmd === "tts_voices") return [];
    return null;
  });
  const mod = await import("./readAloudSwitch");
  const draw = () => {
    const el = mod.readAloudSwitch()!;
    // Into its own root, as in the app, so a live region on the body survives each redraw.
    const root = document.getElementById("root") ?? document.body.appendChild(Object.assign(document.createElement("div"), { id: "root" }));
    root.replaceChildren(el);
    return el;
  };
  app.render.mockImplementation(draw);
  draw();
  await flush();
  const toggle = () => document.querySelector<HTMLButtonElement>(".read-aloud-toggle")!;
  return { ...mod, draw, toggle };
}

describe("readAloudSwitch", () => {
  beforeEach(() => {
    document.body.replaceChildren();
    saved.clear();
    status = ON;
    charge = { status: "ok", balance_units: 1 };
    app.state.role = "host";
  });

  it("is off by default, turns on with a press, and stays on in the next window", async () => {
    const { toggle } = await load();
    expect(toggle().getAttribute("aria-label")).toBe("Read aloud");
    expect(toggle().title).toBe("Read new replies aloud");
    expect(toggle().getAttribute("aria-pressed")).toBe("false");
    toggle().click();
    await flush();
    expect(toggle().getAttribute("aria-pressed")).toBe("true");
    const next = await load();
    expect(next.toggle().getAttribute("aria-pressed")).toBe("true");
  });

  it("is hidden for a guest", async () => {
    const { readAloudSwitch } = await load();
    app.state.role = "guest";
    expect(readAloudSwitch()).toBeNull();
  });

  it("reads each reply that finishes after it is turned on, one after another, never older ones", async () => {
    const { toggle, readNewReply } = await load();
    toggle().click();
    await flush();
    const now = Date.now();
    readNewReply("p:old@1", now - 60_000, "p:old#0", () => body("Old."));
    readNewReply("p:a@1", now + 1, "p:a#0", () => body("First."));
    readNewReply("p:b@1", now + 2, "p:b#0", () => body("Second."));
    // A redraw finds the same reply again: it is read once.
    readNewReply("p:a@1", now + 1, "p:a#0", () => body("First."));
    await flush();
    expect(spoken().map((s) => s.text)).toEqual(["First."]);
    expect(toggle().classList.contains("speaking")).toBe(true);
    finish(spoken()[0].id);
    await flush();
    expect(spoken().map((s) => s.text)).toEqual(["First.", "Second."]);
    expect(cmds().filter((c) => c === "tts_charge")).toHaveLength(2);
    finish(spoken()[1].id);
    await flush();
    expect(toggle().classList.contains("speaking")).toBe(false);
  });

  it("reads nothing while off", async () => {
    const { readNewReply } = await load();
    readNewReply("p:a@1", Date.now() + 1, "p:a#0", () => body("First."));
    await flush();
    expect(cmds()).not.toContain("tts_charge");
    expect(spoken()).toEqual([]);
  });

  it("a press while reading stops the reading and turns the switch off", async () => {
    const { toggle, readNewReply } = await load();
    toggle().click();
    await flush();
    readNewReply("p:a@1", Date.now() + 1, "p:a#0", () => body("First."));
    readNewReply("p:b@1", Date.now() + 2, "p:b#0", () => body("Second."));
    await flush();
    expect(spoken()).toHaveLength(1);
    toggle().click();
    await flush();
    expect(cmds()).toContain("tts_stop");
    expect(toggle().getAttribute("aria-pressed")).toBe("false");
    expect(localStorage.getItem("yoke.readAloud")).toBe("0");
    expect(spoken()).toHaveLength(1);
  });

  it.each([
    ["AI Enabled off", { ...ON, enabled: false, active: false }, "AI Enabled is off on this Mac.", true],
    ["no credits", { ...ON, active: false, balance_units: 0 }, "Credit-based AI is paused: no credits left. It resumes when credits are added.", true],
    ["unreadable credits", new Error("offline"), "Can't read your credits. Try again shortly.", false],
  ])("with %s, a press doesn't turn it on and says why", async (_, s, words, settings) => {
    status = s;
    const { toggle, readNewReply, draw } = await load();
    toggle().click();
    await flush();
    expect(toggle().getAttribute("aria-pressed")).toBe("false");
    const notice = document.querySelector(".read-aloud-notice")!;
    expect(notice.textContent).toContain(words);
    const open = [...notice.querySelectorAll("button")].find((b) => b.textContent === "Open Settings");
    expect(Boolean(open)).toBe(settings);
    open?.click();
    if (settings) expect(app.setMode).toHaveBeenCalledWith({ kind: "settings" });
    if (settings) expect(document.querySelector(".read-aloud-notice")).toBeNull();
    readNewReply("p:a@1", Date.now() + 1, "p:a#0", () => body("First."));
    await flush();
    expect(cmds()).not.toContain("tts_charge");
    expect(spoken()).toEqual([]);
  });

  it("explains itself while AI Enabled is off", async () => {
    status = { ...ON, enabled: false, active: false };
    const { toggle, draw } = await load();
    draw();
    expect(toggle().title).toBe("Read-aloud is part of AI Enabled.");
  });

  it("turning AI Enabled off while reading stops it and turns the switch off", async () => {
    const { toggle, readNewReply } = await load();
    toggle().click();
    await flush();
    readNewReply("p:a@1", Date.now() + 1, "p:a#0", () => body("First."));
    await flush();
    expect(spoken()).toHaveLength(1);
    status = { ...ON, enabled: false, active: false };
    window.dispatchEvent(new Event("yoke:ai-status"));
    await flush();
    expect(cmds()).toContain("tts_stop");
    expect(toggle().getAttribute("aria-pressed")).toBe("false");
    expect(document.querySelector(".read-aloud-notice")?.textContent).toContain("AI Enabled is off on this Mac.");
  });

  it("when the charge is refused for lack of credits, it turns off and says so", async () => {
    const { toggle, readNewReply } = await load();
    toggle().click();
    await flush();
    charge = { status: "no_credits" };
    readNewReply("p:a@1", Date.now() + 1, "p:a#0", () => body("First."));
    readNewReply("p:b@1", Date.now() + 2, "p:b#0", () => body("Second."));
    await flush();
    expect(spoken()).toEqual([]);
    expect(toggle().getAttribute("aria-pressed")).toBe("false");
    expect(document.querySelector(".read-aloud-notice")?.textContent).toContain("no credits left");
    // The player already announced the refusal; saying it again would read it twice.
    const live = document.querySelector('.visually-hidden[role="status"]')?.textContent;
    expect(live).toContain("no credits left");
    expect(live).not.toMatch(/\u00a0$/);
    // A status poll that still shows credits doesn't wipe the refusal the relay gave.
    window.dispatchEvent(new Event("yoke:ai-status"));
    await flush();
    expect(document.querySelector(".read-aloud-notice")?.textContent).toContain("no credits left");
    expect(cmds().filter((c) => c === "tts_charge")).toHaveLength(1);
  });

  it("announces why through the page's lasting live region, and keeps the notice until a click elsewhere", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      status = { ...ON, active: false, balance_units: 0 };
      const { toggle, draw } = await load();
      toggle().click();
      await flush();
      const live = [...document.querySelectorAll('[role="status"]')].filter((el) => !el.closest(".read-aloud"));
      expect(live.map((el) => el.textContent)).toEqual(["Credit-based AI is paused: no credits left. It resumes when credits are added."]);
      expect(document.querySelector(".read-aloud-notice")?.getAttribute("role")).toBeNull();
      vi.advanceTimersByTime(60_000);
      draw();
      const notice = () => document.querySelector(".read-aloud-notice");
      expect(notice()?.textContent).toContain("no credits left");
      notice()!.dispatchEvent(new Event("pointerdown", { bubbles: true }));
      draw();
      expect(notice()).not.toBeNull();
      const elsewhere = document.createElement("button");
      document.body.append(elsewhere);
      elsewhere.dispatchEvent(new Event("pointerdown", { bubbles: true }));
      draw();
      expect(notice()).toBeNull();
      for (const leave of [() => elsewhere.dispatchEvent(new Event("focusin", { bubbles: true })), () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })), () => ((status = ON), window.dispatchEvent(new Event("yoke:ai-status")))]) {
        status = { ...ON, active: false, balance_units: 0 };
        toggle().click();
        await flush();
        expect(notice()).not.toBeNull();
        leave();
        await flush();
        draw();
        expect(notice()).toBeNull();
      }
    } finally {
      vi.useRealTimers();
    }
  });
});
