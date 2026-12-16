// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AI_STATUS_EVENT } from "../aiSettings";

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

/** Settings announcing an AI status change; the switch reads the status again. */
const statusChanged = () => document.dispatchEvent(new CustomEvent(AI_STATUS_EVENT));

const cmds = () => app.call.mock.calls.map(([cmd]) => cmd);
const spoken = () => app.call.mock.calls.filter(([cmd]) => cmd === "tts_speak").map(([, a]) => a as { id: string; text: string });
const finish = (id: string) => events.handlers.get("tts_done")?.({ payload: { id } });

/** Fresh modules, with `ai_status` answering `status`; returns the switch module and its button. */
async function load(naturalSpeech = false) {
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
    if (cmd === "tts_natural_preference") return naturalSpeech;
    if (cmd === "tts_natural") return { status: "no_credits" };
    if (cmd === "voices_get") return { voices: {}, speed: {} };
    if (cmd === "tts_voices") return [];
    return null;
  });
  const mod = await import("./readAloudSwitch");
  // Project p's chat came on screen, then was drawn again: replies new to a draw are live.
  mod.chatShown("p", false);
  mod.chatShown("p", true);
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

  it("is off by default and retires the legacy saved on-state in the next window", async () => {
    const { toggle } = await load();
    expect(toggle().getAttribute("aria-label")).toBe("Read aloud");
    expect(toggle().title).toBe("Read new replies aloud (uses credits)");
    expect(toggle().getAttribute("aria-pressed")).toBe("false");
    toggle().click();
    await flush();
    expect(toggle().getAttribute("aria-pressed")).toBe("true");
    const next = await load();
    expect(next.toggle().getAttribute("aria-pressed")).toBe("false");
  });

  it("does not send the first new reply for synthesis when Speak starts with zero credits", async () => {
    status = { ...ON, active: false, balance_units: 0 };
    const { toggle, readNewReply } = await load(true);
    (await import("../speech/playback")).setSpeakMode(true);
    expect(toggle().getAttribute("aria-pressed")).toBe("false");

    readNewReply("p:a@1", Date.now() + 1, "p:a#0", () => body("First reply."));
    await flush();

    expect(cmds()).not.toContain("tts_natural");
    expect(cmds()).not.toContain("tts_charge");
    expect(spoken()).toEqual([]);
    expect(toggle().getAttribute("aria-pressed")).toBe("false");
  });

  it("reads a new reply if credits have been added since the cached zero balance", async () => {
    status = { ...ON, active: false, balance_units: 0 };
    const { toggle, readNewReply } = await load();
    const playback = await import("../speech/playback");
    playback.setSpeakMode(true);
    status = ON;

    readNewReply("p:a@1", Date.now() + 1, "p:a#0", () => body("First reply."));
    await flush();

    expect(spoken().map(({ text }) => text)).toEqual(["First reply."]);
    expect(cmds().filter((cmd) => cmd === "ai_status")).toHaveLength(2);
    expect(toggle().getAttribute("aria-pressed")).toBe("false");
  });

  it("asks the meter to authorize playback when the balance recheck fails", async () => {
    status = { ...ON, active: false, balance_units: 0 };
    const { readNewReply } = await load();
    (await import("../speech/playback")).setSpeakMode(true);
    status = new Error("offline");

    readNewReply("p:a@1", Date.now() + 1, "p:a#0", () => body("First reply."));
    await flush();

    expect(cmds()).toContain("tts_charge");
    expect(spoken().map(({ text }) => text)).toEqual(["First reply."]);
  });

  it.each(["Stop", "a route change", "leaving Speak"])("does not start a reply after %s during the balance recheck", async (action) => {
    status = { ...ON, active: false, balance_units: 0 };
    const { chatHidden, readNewReply } = await load(true);
    const playback = await import("../speech/playback");
    playback.setSpeakMode(true);
    const { stopped } = await import("../stopSignal");
    let finishCheck!: (value: typeof ON) => void;
    status = new Promise<typeof ON>((resolve) => { finishCheck = resolve; });

    readNewReply("p:a@1", Date.now() + 1, "p:a#0", () => body("First reply."));
    await flush();
    expect(cmds().filter((cmd) => cmd === "ai_status")).toHaveLength(2);
    if (action === "Stop") stopped();
    else if (action === "a route change") chatHidden();
    else playback.setSpeakMode(false);
    finishCheck(ON);
    await flush();

    expect(cmds()).not.toContain("tts_natural");
    expect(cmds()).not.toContain("tts_charge");
  });

  it("shows its shortcut, ⌘⇧R, on hover and to assistive tech", async () => {
    const { toggle } = await load();
    expect([toggle().dataset.shortcut, toggle().getAttribute("aria-keyshortcuts")]).toEqual(["⌘⇧R", "Meta+Shift+R"]);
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

  it("reads a new reply in the saved voice and speed, loaded before its first paragraph", async () => {
    const { toggle, readNewReply } = await load();
    const { readAloudVoice } = await import("../voices");
    toggle().click();
    await flush();
    const answer = app.call.getMockImplementation()!;
    app.call.mockImplementation(async (cmd: string) => {
      // Slower than the charge, so the first paragraph would beat it without the wait.
      if (cmd === "voices_get") return new Promise((r) => setTimeout(r, 30)).then(() => ({ voices: { system: { default: "dan", agents: {} } }, speed: { default: 1.5, agents: {} } }));
      if (cmd === "tts_voices") return [{ id: "dan", name: "Daniel", language: "en-GB", quality: "default", gender: "male" }];
      return answer(cmd);
    });
    readNewReply("p:a@1", Date.now() + 1, "p:a#0", () => body("First."), readAloudVoice);
    await vi.waitFor(() => expect(spoken()).toHaveLength(1));
    expect(spoken()[0]).toMatchObject({ voice: "dan", rate: 1.5 });
  });

  it("stays on when the credits can't be read for a moment", async () => {
    const { toggle } = await load();
    toggle().click();
    await flush();
    status = new Error("offline");
    statusChanged();
    await flush();
    expect(toggle().getAttribute("aria-pressed")).toBe("true");
  });

  it("Escape on its reading turns the switch off instead of starting the next reply", async () => {
    const { toggle, readNewReply } = await load();
    toggle().click();
    await flush();
    readNewReply("p:a@1", Date.now() + 1, "p:a#0", () => body("First."));
    readNewReply("p:b@1", Date.now() + 2, "p:b#0", () => body("Second."));
    await flush();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await flush();
    expect(spoken()).toHaveLength(1);
    expect(toggle().getAttribute("aria-pressed")).toBe("false");
  });

  it("a press leaves a reply the person chose with Listen playing", async () => {
    const { toggle } = await load();
    toggle().click();
    await flush();
    const { shared } = await import("./listenButton");
    void shared().play("p:x#0", body("Chosen."));
    await flush();
    expect(toggle().classList.contains("speaking")).toBe(false);
    toggle().click();
    await flush();
    expect(cmds()).not.toContain("tts_stop");
    expect(shared().state.status).toBe("playing");
  });

  it("reads only replies that appear while their chat stays on screen", async () => {
    const { toggle, readNewReply, chatShown } = await load();
    toggle().click();
    await flush();
    const at = Date.now() + 1;
    // Another chat opens: what its first draw shows finished while it wasn't on screen.
    chatShown("q", false);
    readNewReply("q:old@1", at, "q:old#0", () => body("Already there."));
    await flush();
    expect(spoken()).toEqual([]);
    // Drawn again with a reply that wasn't there before: that one arrived live.
    chatShown("q", true);
    readNewReply("q:old@1", at, "q:old#0", () => body("Already there."));
    readNewReply("q:new@1", at, "q:new#0", () => body("Just arrived."));
    await flush();
    expect(spoken().map((x) => x.text)).toEqual(["Just arrived."]);
    finish(spoken()[0].id);
    await flush();
    // Away on the Board and back to the same chat: a reply that finished meanwhile isn't read,
    // even when the poll brings it only after the chat came back.
    const away = Date.now();
    await new Promise((r) => setTimeout(r, 5));
    chatShown("q", false);
    chatShown("q", true);
    readNewReply("q:away@1", away, "q:away#0", () => body("While away."));
    await flush();
    expect(spoken().map((x) => x.text)).toEqual(["Just arrived."]);
  });

  it("the global Stop turns it off", async () => {
    const { toggle } = await load();
    toggle().click();
    await flush();
    const { stopped } = await import("../stopSignal");
    stopped();
    await flush();
    expect(toggle().getAttribute("aria-pressed")).toBe("false");
  });

  it("a double press while the status is read turns it on once", async () => {
    const { toggle } = await load();
    app.call.mockClear();
    toggle().click();
    toggle().click();
    await flush();
    expect(toggle().getAttribute("aria-pressed")).toBe("true");
    expect(cmds().filter((c) => c === "ai_status")).toHaveLength(1);
  });

  it("hears each status read once", async () => {
    await load();
    const { onAiStatus, readStatus } = await import("./listenButton");
    const heard = vi.fn();
    onAiStatus(heard);
    await readStatus(true);
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it("Escape on a Listen reply doesn't start the next queued reply", async () => {
    const { toggle, readNewReply } = await load();
    toggle().click();
    await flush();
    const { shared } = await import("./listenButton");
    void shared().play("p:x#0", body("Chosen."));
    await flush();
    readNewReply("p:a@1", Date.now() + 1, "p:a#0", () => body("Queued."));
    await flush();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await flush();
    expect(spoken().map((x) => x.text)).toEqual(["Chosen."]);
    expect(toggle().getAttribute("aria-pressed")).toBe("false");
  });

  it("drops the previous chat's queued replies when another project's chat opens", async () => {
    const { toggle, readNewReply, chatShown } = await load();
    toggle().click();
    await flush();
    readNewReply("p:a@1", Date.now() + 1, "p:a#0", () => body("First."));
    readNewReply("p:b@1", Date.now() + 2, "p:b#0", () => body("Second."));
    await flush();
    expect(spoken()).toHaveLength(1);
    chatShown("q", false);
    finish(spoken()[0].id);
    await flush();
    expect(spoken().map((x) => x.text)).toEqual(["First."]);
    expect(toggle().getAttribute("aria-pressed")).toBe("true");
  });

  it("drops the queued replies when the chat gives way to another view, and doesn't bring them back", async () => {
    const { toggle, readNewReply, chatShown, chatHidden } = await load();
    toggle().click();
    await flush();
    readNewReply("p:a@1", Date.now() + 1, "p:a#0", () => body("First."));
    readNewReply("p:b@1", Date.now() + 2, "p:b#0", () => body("Second."));
    await flush();
    expect(spoken()).toHaveLength(1);
    chatHidden();
    finish(spoken()[0].id);
    await flush();
    expect(spoken().map((x) => x.text)).toEqual(["First."]);
    // Back to the same chat: the reply queued before leaving stays unread.
    chatShown("p", false);
    readNewReply("p:b@1", Date.now() + 2, "p:b#0", () => body("Second."));
    chatShown("p", true);
    readNewReply("p:b@1", Date.now() + 2, "p:b#0", () => body("Second."));
    await flush();
    expect(spoken().map((x) => x.text)).toEqual(["First."]);
    expect(toggle().getAttribute("aria-pressed")).toBe("true");
  });

  it("keeps the queued replies when the same project's chat is drawn again", async () => {
    const { toggle, readNewReply, chatShown } = await load();
    toggle().click();
    await flush();
    readNewReply("p:a@1", Date.now() + 1, "p:a#0", () => body("First."));
    readNewReply("p:b@1", Date.now() + 2, "p:b#0", () => body("Second."));
    await flush();
    expect(spoken()).toHaveLength(1);
    chatShown("p", true);
    finish(spoken()[0].id);
    await flush();
    expect(spoken().map((x) => x.text)).toEqual(["First.", "Second."]);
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
    const { toggle, readNewReply } = await load();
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
    statusChanged();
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
    statusChanged();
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
      for (const leave of [() => elsewhere.dispatchEvent(new Event("focusin", { bubbles: true })), () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })), () => ((status = ON), statusChanged())]) {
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

it("reads new replies in Speak by default and keeps muted word playback metered once", async () => {
  saved.clear(); document.body.replaceChildren(); status = ON; charge = { status: "ok", balance_units: 1 }; app.state.role = "host";
  const mod = await load();
  const playback = await import("../speech/playback");
  playback.setSpeakMode(true);
  mod.readNewReply("p:spoken", Date.now() + 1, "p:spoken#0", () => body("Speak back to me."));
  await flush();
  expect(spoken()).toHaveLength(1);
  playback.setRepliesMuted(true); await flush();
  const muted = app.call.mock.calls.filter(([cmd]) => cmd === "tts_speak").at(-1)?.[1];
  expect(muted).toMatchObject({ muted: true });
  expect(cmds().filter(cmd => cmd === "tts_charge")).toHaveLength(1);
  playback.setSpeakMode(false);
});

it("does not restore a hidden legacy read-aloud switch", async () => {
  saved.clear(); saved.set("yoke.readAloud", "1"); document.body.replaceChildren(); status = ON;
  expect((await load()).readAloudOn()).toBe(false);
});
it("Escape blocks later automatic replies until Speak is selected again", async () => {
  saved.clear(); document.body.replaceChildren(); status = ON; charge = { status: "ok", balance_units: 1 }; app.state.role = "host";
  const mod = await load(), playback = await import("../speech/playback");
  playback.setSpeakMode(true);
  mod.readNewReply("p:first", Date.now() + 1, "p:first#0", () => body("First reply.")); await flush();
  expect(spoken()).toHaveLength(1);
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  statusChanged(); await flush();
  mod.readNewReply("p:second", Date.now() + 2, "p:second#0", () => body("Second reply.")); await flush();
  expect(spoken()).toHaveLength(1);
  playback.setSpeakMode(false);
});

it("stopping a manual Listen leaves future Speak replies enabled", async () => {
  saved.clear(); document.body.replaceChildren(); status = ON; charge = { status: "ok", balance_units: 1 }; app.state.role = "host";
  const mod = await load(), playback = await import("../speech/playback"), { shared } = await import("./listenButton");
  playback.setSpeakMode(true);
  await shared().play("manual", body("Manual reading.")); await flush();
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  mod.readNewReply("p:after-manual", Date.now() + 1, "p:after-manual#0", () => body("Next automatic reply.")); await flush();
  expect(spoken()).toHaveLength(2);
  playback.setSpeakMode(false);
});

it("recovers automatic Speak replies after an AI status refusal", async () => {
  saved.clear(); document.body.replaceChildren(); status = ON; charge = { status: "ok", balance_units: 1 }; app.state.role = "host";
  const mod = await load(), playback = await import("../speech/playback"); playback.setSpeakMode(true);
  status = { ...ON, enabled: false }; statusChanged(); await flush();
  status = ON; statusChanged(); await flush();
  mod.readNewReply("p:recovered", Date.now() + 1, "p:recovered#0", () => body("AI is available again.")); await flush();
  expect(spoken()).toHaveLength(1); playback.setSpeakMode(false);
});
