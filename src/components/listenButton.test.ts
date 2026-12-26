// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ call: vi.fn(), render: vi.fn(), state: { role: "host" as string } }));
vi.mock("../app", () => app);
const events = vi.hoisted(() => ({ handlers: new Map<string, (e: { payload: unknown }) => void>() }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (name: string, fn: (e: { payload: unknown }) => void) => (events.handlers.set(name, fn), () => events.handlers.delete(name)),
}));

const ON = { enabled: true, active: true, balance_units: 100, units_per_credit: 1, problem: null };
const flush = () => new Promise((r) => setTimeout(r, 0));

function body(text: string) {
  const el = document.createElement("div");
  el.innerHTML = `<p>${text}</p>`;
  return el;
}

/** A fresh module (its availability is read once per window), answering `ai_status` with `status`. */
async function load(status: unknown) {
  vi.resetModules();
  app.call.mockReset();
  app.render.mockReset();
  app.state.role = "host";
  events.handlers.clear();
  app.call.mockImplementation(async (cmd: string) => {
    if (cmd === "ai_status") {
      if (status instanceof Error) throw status;
      return status;
    }
    if (cmd === "tts_charge") return { status: "ok", balance_units: 1 };
    return null;
  });
  const mod = await import("./listenButton");
  // The first ask starts the read; until it answers, Listen shows (pressing re-reads anyway).
  expect(mod.listenButton("p:t#0", () => body("Hi."))).not.toBeNull();
  await flush();
  return mod;
}

/** Answers every later call: `ai_status` with `status`, `tts_charge` with `charge`. */
function answer(status: unknown, charge: unknown = { status: "ok", balance_units: 1 }) {
  app.call.mockImplementation(async (cmd: string) => {
    if (cmd === "ai_status") {
      if (status instanceof Error) throw status;
      return status;
    }
    if (cmd === "tts_charge") return charge;
    return null;
  });
}

const spoken = () => app.call.mock.calls.filter(([cmd]) => cmd === "tts_speak");

describe("listenButton", () => {
  beforeEach(() => document.body.replaceChildren());

  it("offers no Listen to a guest, whose credits and charges the host refuses", async () => {
    const { listenButton } = await load(new Error("host_only"));
    app.state.role = "guest";
    app.call.mockClear();
    expect(listenButton("p:t#1", () => body("Hi."))).toBeNull();
    expect(app.call).not.toHaveBeenCalled();
  });

  it("reads the reply in the saved default voice and speed, loaded before the first paragraph", async () => {
    const { listenButton } = await load(ON);
    const { readAloudVoice } = await import("../voices");
    const { SOURCE } = await import("../voiceLogic");
    app.call.mockImplementation(async (cmd: string) => {
      if (cmd === "ai_status") return ON;
      if (cmd === "tts_charge") return { status: "ok", balance_units: 1 };
      // Slower than the charge, so the first paragraph would beat it without the wait.
      if (cmd === "voices_get") return new Promise((r) => setTimeout(r, 30)).then(() => ({ voices: { [SOURCE]: { default: "dan", agents: { "p/app": "sam" } } }, speed: { default: 1.5, agents: { "p/app": 0.75 } } }));
      if (cmd === "tts_voices") return [{ id: "dan", name: "Daniel", language: "en-GB", quality: "default", gender: "male" }, { id: "sam", name: "Samantha", language: "en-US", quality: "default", gender: "female" }];
      return null;
    });
    const button = listenButton("p:t#0", () => body("Hi."), readAloudVoice)!;
    document.body.append(button);
    button.click();
    await vi.waitFor(() => expect(spoken()).toHaveLength(1));
    expect(spoken()[0][1]).toMatchObject({ voice: "dan", rate: 1.5 });
  });

  it("still reads, in the default voice, when the saved voices never load", async () => {
    const { listenButton } = await load(ON);
    const { readAloudVoice } = await import("../voices");
    vi.useFakeTimers();
    try {
      app.call.mockImplementation(async (cmd: string) => {
        if (cmd === "ai_status") return ON;
        if (cmd === "tts_charge") return { status: "ok", balance_units: 1 };
        if (cmd === "voices_get" || cmd === "tts_voices") return new Promise(() => {});
        return null;
      });
      const button = listenButton("p:t#0", () => body("Hi."), readAloudVoice)!;
      document.body.append(button);
      button.click();
      await vi.advanceTimersByTimeAsync(2000);
      await vi.waitFor(() => expect(spoken()).toHaveLength(1));
      expect(spoken()[0][1]).toMatchObject({ voice: null, rate: 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows Listen once AI Enabled is on with active credits", async () => {
    const { listenButton } = await load(ON);
    const button = listenButton("p:t#0", () => body("Hi."))!;
    expect(button.getAttribute("aria-label")).toBe("Listen");
    // The hover tip shared with the Copy button reads data-tip; empty, it draws a blank bar.
    expect(button.dataset.tip).toBe("Listen");
    expect(button.title).toBe("Read this reply aloud");
  });

  it("shows no Listen button once AI Enabled is known to be off, and never speaks", async () => {
    const { listenButton } = await load({ ...ON, enabled: false, active: false });
    expect(app.render).toHaveBeenCalled();
    expect(listenButton("p:t#0", () => body("Hi."))).toBeNull();
    expect(spoken()).toEqual([]);
  });

  it.each([
    ["no active credits", { ...ON, active: false, balance_units: 0 }, false],
    ["an unreadable status", new Error("offline"), true],
  ])("keeps Listen with %s and shows a notice when playback is refused", async (_, status, attemptsCharge) => {
    const { listenButton } = await load(status);
    const wrap = listenButton("p:t#0", () => body("Hello."))!;
    expect(wrap).not.toBeNull();
    document.body.append(wrap);
    answer(status, { status: "no_credits" });
    wrap.click();
    await flush();
    await flush();
    expect(app.call.mock.calls.some(([cmd]) => cmd === "tts_charge")).toBe(attemptsCharge);
    expect(spoken()).toEqual([]);
    expect(wrap.nextElementSibling?.textContent).toBe("Credit-based AI is paused: no credits left. It resumes when credits are added.");
  });

  it("an unreadable status at launch doesn't hide Listen: once credits read, a press plays", async () => {
    const { listenButton } = await load(new Error("offline"));
    const wrap = listenButton("p:t#0", () => body("Hello there."))!;
    document.body.append(wrap);
    answer(ON);
    wrap.click();
    await flush();
    await flush();
    expect(spoken()[0][1]).toMatchObject({ text: "Hello there." });
  });

  it("keeps a refusal's notice when the chat redraws and rebuilds the button", async () => {
    const { listenButton, redrawListen } = await load(ON);
    answer(ON, { status: "no_credits" });
    const header = document.createElement("div");
    document.body.append(header);
    header.append(listenButton("p:t#0", () => body("Hello."))!);
    header.querySelector("button")!.click();
    await flush();
    await flush();
    expect(header.querySelector(".listen-notice")?.textContent).toBe("Credit-based AI is paused: no credits left. It resumes when credits are added.");
    // A render builds the header row anew: the button exists before it is on the page.
    const again = listenButton("p:t#0", () => body("Hello."))!;
    header.replaceChildren(again);
    redrawListen(header);
    expect(again.nextElementSibling?.textContent).toBe("Credit-based AI is paused: no credits left. It resumes when credits are added.");
  });

  it("a button built ahead of its place on the page is brought up to date once there", async () => {
    const { listenButton, redrawListen } = await load(ON);
    const header = document.createElement("div");
    document.body.append(header);
    header.append(listenButton("p:t#0", () => body("Hello."))!);
    const ahead = document.createElement("div");
    ahead.append(listenButton("p:t#0", () => body("Hello."))!);
    answer(ON, { status: "no_credits" });
    header.querySelector("button")!.click();
    await flush();
    await flush();
    expect(ahead.querySelector(".listen-notice")).toBeNull();
    header.replaceWith(ahead);
    redrawListen(ahead);
    expect(ahead.querySelector(".listen-notice")?.textContent).toBe("Credit-based AI is paused: no credits left. It resumes when credits are added.");
  });

  it("a speech failure partway through a charged reply shows the play-failed notice", async () => {
    const { listenButton } = await load(ON);
    const header = document.createElement("div");
    document.body.append(header);
    const button = listenButton("p:t#0", () => body("Hello there."))!;
    header.append(button);
    button.click();
    await flush();
    await flush();
    const id = spoken()[0][1].id;
    events.handlers.get("tts_error")!({ payload: { id, message: "The voice stopped." } });
    expect(button.nextElementSibling?.textContent).toBe("Couldn't read this reply aloud.");
    expect(button.getAttribute("aria-label")).toBe("Listen");
  });

  it("a double press charges the reply once", async () => {
    const { listenButton } = await load(ON);
    const button = listenButton("p:t#0", () => body("Hello."))!;
    document.body.append(button);
    button.click();
    button.click();
    await flush();
    await flush();
    expect(app.call.mock.calls.filter(([cmd]) => cmd === "tts_charge")).toHaveLength(1);
    expect(spoken()).toHaveLength(1);
  });

  it("announces a refusal through one live region", async () => {
    const { listenButton } = await load(ON);
    answer(ON, { status: "ai_off" });
    const button = listenButton("p:t#0", () => body("Hello."))!;
    document.body.append(button);
    button.click();
    await flush();
    await flush();
    const regions = document.querySelectorAll('[role="status"]');
    expect(regions).toHaveLength(1);
    expect(regions[0].textContent).toBe("AI Enabled is off on this Mac.");
    expect(document.querySelector(".listen-notice")?.getAttribute("role")).toBeNull();
  });

  it("a Settings change during a read under way is read afresh", async () => {
    const { listenButton, AI_STATUS_EVENT } = await load(ON);
    let answerOld!: (s: unknown) => void;
    app.call.mockImplementation((cmd: string) => (cmd === "ai_status" ? new Promise((r) => (answerOld = r)) : Promise.resolve(null)));
    const button = listenButton("p:t#0", () => body("Hi."))!;
    document.body.append(button);
    button.click();
    const old = answerOld;
    app.call.mockImplementation(async (cmd: string) => (cmd === "ai_status" ? { ...ON, enabled: false, active: false } : null));
    document.dispatchEvent(new CustomEvent(AI_STATUS_EVENT, { detail: { enabled: false } }));
    await flush();
    old(ON);
    await flush();
    await flush();
    expect(listenButton("p:t#0", () => body("Hi."))).toBeNull();
    expect(spoken()).toEqual([]);
  });

  it("re-reads availability when Settings changes AI Enabled", async () => {
    const { listenButton, AI_STATUS_EVENT } = await load(ON);
    expect(listenButton("p:t#0", () => body("Hi."))).not.toBeNull();
    app.render.mockClear();
    answer({ ...ON, enabled: false, active: false });
    document.dispatchEvent(new CustomEvent(AI_STATUS_EVENT, { detail: { enabled: false } }));
    await flush();
    expect(app.render).toHaveBeenCalled();
    expect(listenButton("p:t#0", () => body("Hi."))).toBeNull();
  });

  it("plays the reply body, flips to Stop, and stops on a second press", async () => {
    const { listenButton } = await load(ON);
    const button = listenButton("p:t#0", () => body("Hello there."))!;
    document.body.append(button);
    button.click();
    await flush();
    await flush();
    expect(app.call.mock.calls.map(([cmd]) => cmd)).toEqual(expect.arrayContaining(["tts_charge", "tts_speak"]));
    expect(spoken()[0][1]).toMatchObject({ text: "Hello there.", replyKey: "p:t#0" });
    expect(button.getAttribute("aria-label")).toBe("Stop");
    expect(button.dataset.tip).toBe("Stop");
    button.click();
    await flush();
    expect(app.call.mock.calls.at(-1)?.[0]).toBe("tts_stop");
    expect(button.getAttribute("aria-label")).toBe("Listen");
  });

  it("re-reads availability on press and never speaks once AI Enabled turned off", async () => {
    const { listenButton } = await load(ON);
    const wrap = listenButton("p:t#0", () => body("Hello."))!;
    document.body.append(wrap);
    app.call.mockImplementation(async (cmd: string) => (cmd === "ai_status" ? { ...ON, enabled: false, active: false } : null));
    wrap.click();
    await flush();
    await flush();
    expect(spoken()).toEqual([]);
    expect(app.call.mock.calls.map(([cmd]) => cmd)).not.toContain("tts_charge");
    expect(listenButton("p:t#0", () => body("Hello."))).toBeNull();
  });

  it("shows the meter's notice beside the button when a reading is refused", async () => {
    const { listenButton } = await load(ON);
    app.call.mockImplementation(async (cmd: string) => (cmd === "ai_status" ? ON : cmd === "tts_charge" ? { status: "no_credits" } : null));
    const wrap = listenButton("p:t#0", () => body("Hello."))!;
    document.body.append(wrap);
    wrap.click();
    await flush();
    await flush();
    expect(spoken()).toEqual([]);
    expect(wrap.nextElementSibling?.textContent).toBe("Credit-based AI is paused: no credits left. It resumes when credits are added.");
    // Credits came back: the next press plays and the notice goes away.
    answer(ON);
    wrap.click();
    await flush();
    await flush();
    expect(spoken()).toHaveLength(1);
    expect(document.querySelector(".listen-notice")).toBeNull();
  });

  it("asks for a verified email address when the account has none", async () => {
    const { listenButton } = await load(ON);
    app.call.mockImplementation(async (cmd: string) => (cmd === "ai_status" ? ON : cmd === "tts_charge" ? { status: "verify_email" } : null));
    const wrap = listenButton("p:t#0", () => body("Hello."))!;
    document.body.append(wrap);
    wrap.click();
    await flush();
    await flush();
    expect(spoken()).toEqual([]);
    expect(wrap.nextElementSibling?.textContent).toBe("To use credits, verify an email address on your Yoke account. For help, go to yoke.is/support.");
  });

  it("gives the voice menus a preview, which stops a reading and then speaks the fixed line", async () => {
    const { listenButton } = await load(ON);
    const { voicePreview } = await import("../voices");
    const button = listenButton("p:t#0", () => body("Hello there."))!;
    document.body.append(button);
    button.click();
    await flush();
    await flush();
    expect(button.getAttribute("aria-label")).toBe("Stop");
    voicePreview()!("dan", 1.25);
    await flush();
    const cmds = app.call.mock.calls.map(([cmd]) => cmd);
    expect(cmds.indexOf("tts_stop")).toBeGreaterThan(-1);
    expect(cmds.indexOf("tts_preview")).toBeGreaterThan(cmds.indexOf("tts_stop"));
    expect(app.call.mock.calls.at(-1)).toEqual(["tts_preview", { voice: "dan", rate: 1.25 }]);
    expect(button.getAttribute("aria-label")).toBe("Listen");
  });

  it("announces why a preview was refused", async () => {
    await load(ON);
    const { voicePreview } = await import("../voices");
    app.call.mockImplementation(async (cmd: string) => {
      if (cmd === "tts_preview") throw { kind: "stopped", message: "Everything is stopped. Resume to preview a voice." };
      return cmd === "ai_status" ? ON : null;
    });
    voicePreview()!(null, 1);
    await flush();
    await flush();
    expect(document.querySelector('.visually-hidden[role="status"]')?.textContent).toBe("Everything is stopped. Resume to preview a voice.");
    // Seen too, not only heard: the live region is hidden. The toast doesn't say it a second time.
    expect(document.querySelector(".toast")?.textContent).toBe("Everything is stopped. Resume to preview a voice.");
    expect(document.querySelectorAll('[role="status"]')).toHaveLength(1);
    expect(document.querySelector(".toast")?.getAttribute("aria-hidden")).toBe("true");
    // Pressed again, the same refusal is announced again.
    voicePreview()!(null, 1);
    await flush();
    await flush();
    expect(document.querySelector('.visually-hidden[role="status"]')?.textContent).toBe("Everything is stopped. Resume to preview a voice.\u00a0");
    expect(document.querySelectorAll(".toast")).toHaveLength(1);
  });
});

it("applies the Speak mute preference to manual Listen too", async () => {
  const { listenButton } = await load(ON), playback = await import("../speech/playback");
  playback.setSpeakMode(true); playback.setRepliesMuted(true);
  const button = listenButton("p:muted#0", () => body("Read this quietly."))!;
  document.body.append(button); button.click();
  await vi.waitFor(() => expect(spoken()).toHaveLength(1));
  expect(spoken()[0][1]).toMatchObject({ muted: true });
  // While it plays, the button says the reading is muted and still uses credits.
  expect([button.getAttribute("aria-label"), button.dataset.tip, button.title]).toEqual(["Stop (muted)", "Stop (muted)", "Stop reading aloud. It's muted and uses credits as usual."]);
  playback.setSpeakMode(false);
});

it("keeps the manual Listen mute context captured before asynchronous status checks", async () => {
  const { listenButton } = await load(ON), playback = await import("../speech/playback");
  playback.setSpeakMode(true); playback.setRepliesMuted(true);
  let release!: (r: unknown) => void;
  answer(new Promise(resolve => { release = resolve; }));
  const button = listenButton("delayed", () => body("Keep this private."))!;
  document.body.append(button); button.click();
  playback.setSpeakMode(false);
  release(ON);
  await vi.waitFor(() => expect(spoken()).toHaveLength(1));
  expect(spoken()[0][1]).toMatchObject({ muted: true });
});
