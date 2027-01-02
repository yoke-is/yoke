// @vitest-environment happy-dom
// Words written for one channel never go to another unless the person chooses it: the real composer,
// chat and channels, against a stand-in backend that records each chat_send.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TextBox } from "../voice/textBox";
import type { VoiceEvent } from "../voice/backend";

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" }, chief: "AD" };
const general = { id: "general", name: "General", at: 0 };
const secret = { id: "c1", name: "secret", at: 1, people: ["sam"] };
const other = { id: "c2", name: "plans", at: 2 };
type Send = { text: string; channel?: string; message?: string };
let sends: Send[] = [];
/** What the backend does with a send: takes it, or holds or refuses it. */
let answer: (a: Send) => Promise<unknown> = async () => null;
let hostChannels: object[] = [];
/** Whether this Mac's list of channels can't be read. */
let channelsUnread = false;
/** The sketch draft kept on this Mac, as the backend keeps it across a restart. */
let keptSketch: unknown = null;
/** The past sketches in the project's history. */
let pastSketches: object[] = [];
const call = vi.fn(async (cmd: string, a?: Record<string, unknown>): Promise<unknown> => {
  if (cmd === "sketch_draft") {
    if (a!.clear) return (keptSketch = null);
    if (a!.draft) keptSketch = a!.draft;
    return keptSketch;
  }
  if (cmd === "sketch_history") return pastSketches;
  if (cmd === "sketch_history_keep") return { id: "h2" };
  if (cmd === "sketch_history_scene") return JSON.stringify({ type: "excalidraw", elements: [{ id: "past" }], files: {} });
  if (cmd === "chat_send") {
    sends.push(a as unknown as Send);
    return answer(a as unknown as Send);
  }
  if (cmd === "guest_view") return app.state.joined[0];
  if (cmd === "channels_list" && channelsUnread) throw { kind: "failed", message: "The disk is busy." };
  if (cmd === "channels_list") return { channels: a!.id === "several" ? [general, secret] : hostChannels, placed: {} };
  if (cmd === "channel_add") return { channel: secret, view: { channels: [general, secret], placed: {} } };
  if (cmd === "channel_remove") return { channels: [general], placed: {} };
  if (cmd === "drawing_save") return "/tmp/shot.png";
  if (cmd === "chat_attach") return { path: a!.path, name: "shot.png", thumb: "data:image/png;base64,AAAA", image: "data:image/png;base64,BBBB" };
  return null;
});
const app = {
  call, render: vi.fn(), refreshProject: vi.fn(), setView: vi.fn(), setMode: vi.fn(), initBeads: vi.fn(), showNotice: vi.fn(), statusWriter: vi.fn(),
  selectedProject: () => p,
  state: { role: "guest", joined: [] as unknown[], projects: [p], selected: "p", view: "chat", status: new Map<string, unknown>(), beads: new Map(), mode: { kind: "view" } },
};
vi.mock("../app", () => app);
const openFiles = vi.fn();
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: openFiles }));
let hear: ((e: VoiceEvent) => void) | null = null;
vi.mock("../voice/backend", async (real) => ({
  ...(await real<typeof import("../voice/backend")>()),
  tauriVoiceBackend: () => ({
    status: async () => ({ available: true, mic: "authorized", settings_link: false, model_ready: true, model_loaded: true, listening: false }),
    prepare: async () => {}, start: async () => "Mic", stop: async () => "", openSettings: async () => {},
    onEvent: async (cb: (e: VoiceEvent) => void) => ((hear = cb), () => {}),
  }),
}));
const store = new Map<string, string>();
/** The timers of the windows opened so far. A quit ends them; loading the modules again doesn't. */
const timers: ReturnType<typeof setInterval>[] = [];
const startTimer = globalThis.setInterval;
vi.stubGlobal("setInterval", (...a: Parameters<typeof setInterval>) => {
  const id = startTimer(...a);
  timers.push(id);
  return id;
});
vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k), clear: () => store.clear() });
const flush = async () => {
  for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
};

const view = (channels: object[] | null, more: object = {}) => ({ room: "p", member: "sam", name: "Sam", access: "collaborator", admitted: true, connected: true, host_online: true, outbox: [], host: { name: "Dan" }, channels: channels && { channels, placed: { m9: "general" }, names: { sam: "Sam" } }, ...more });
const box = () => document.querySelector<TextBox>(".vc-text")!;
const type = (text: string) => {
  box().value = text;
  box().dispatchEvent(new Event("input", { bubbles: true }));
};
const enter = async () => {
  box().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  document.querySelector<HTMLButtonElement>(".vc-send")!.click();
  await flush();
};
const asks = () => document.querySelector(".words-for-said")?.textContent ?? "";
const pick = (id: string) => document.querySelector<HTMLButtonElement>(`.words-for [data-to="${id}"]`)!.click();
const went = () => sends.map((s) => [s.text, s.channel ?? "general"]);

let panel: typeof import("./channelsPanel");
let composer: typeof import("./composer");
const draw = () => document.body.replaceChildren(composer.composer(p as never));

beforeEach(async () => {
  vi.resetModules();
  sends = [];
  keptSketch = null;
  pastSketches = [];
  channelsUnread = false;
  answer = async () => null;
  hear = null;
  store.clear();
  hostChannels = [general, secret];
  app.state.role = "guest";
  app.state.joined = [view([general, secret, other])];
  composer = await import("./composer");
  panel = await import("./channelsPanel");
  app.render.mockImplementation(draw);
  document.body.replaceChildren();
  draw();
  await flush();
  panel.choose("p", "c1");
});
afterEach(() => void vi.useRealTimers());

/** Each way a channel stops being one this person can write in. The backend hands the window the
 *  same view for them on a Mac and in the browser. */
const LOSSES: [string, () => void][] = [
  ["they are taken out of it", () => (app.state.joined = [view([general, other])])],
  ["it is removed, and no other is left", () => (app.state.joined = [view([general])])],
  ["the owner stops sharing channels", () => (app.state.joined = [view(null)])],
];

describe("an invited person's words, when their channel goes", () => {
  for (const [how, lose] of LOSSES) {
    it(`typed but not sent: wait for a choice when ${how}`, async () => {
      type("Our secret");
      lose();
      draw();
      await enter();
      await enter();
      expect(went()).toEqual([]);
      expect(box().value).toBe("Our secret");
      expect(asks()).toContain("secret is gone, or you’re not in it any more.");
      expect(document.querySelector<HTMLButtonElement>(".vc-send")!.disabled).toBe(true);
      // Choosing doesn't send: the person still presses Send.
      pick("general");
      await flush();
      expect(went()).toEqual([]);
      expect(asks()).toBe("");
      await enter();
      expect(went()).toEqual([["Our secret", "general"]]);
    });

    it(`typed after it went, before the person chose: wait too when ${how}`, async () => {
      lose();
      draw();
      expect(asks()).toContain("Choose another channel:");
      type("Our secret");
      await enter();
      expect(went()).toEqual([]);
      expect(asks()).toContain("hasn’t been sent");
    });

    it(`being sent: handed back and not sent on elsewhere when ${how}`, async () => {
      let refuse!: (e: unknown) => void;
      answer = () => new Promise((_, no) => (refuse = no));
      type("Our secret");
      await enter();
      lose();
      draw();
      refuse({ kind: "invalid", message: "That channel is gone. Choose another one." });
      await flush();
      expect(box().value).toBe("Our secret");
      answer = async () => null;
      await enter();
      expect(went()).toEqual([["Our secret", "c1"]]);
      expect(asks()).toContain("secret is gone");
    });
  }

  it("made private without them: words typed while it was open wait", async () => {
    app.state.joined = [view([general, other])];
    panel.choose("p", "c2");
    type("The plan");
    app.state.joined = [view([general])];
    draw();
    await enter();
    expect(went()).toEqual([]);
    expect(asks()).toContain("plans is gone, or you’re not in it any more.");
  });

  it("renamed: they go to the same channel, and it is asked about by its new name once gone", async () => {
    type("Our secret");
    app.state.joined = [view([general, { ...secret, name: "hiring" }])];
    draw();
    await enter();
    expect(went()).toEqual([["Our secret", "c1"]]);
    type("More");
    app.state.joined = [view([general])];
    draw();
    expect(asks()).toContain("hiring is gone");
  });

  it("removed from the project, then let back in without the channel: they still wait", async () => {
    type("Our secret");
    app.state.joined = [view([general], { removed: true })];
    draw();
    expect(document.querySelector(".vc-send")).toBeNull();
    app.state.joined = [view([general])];
    draw();
    await enter();
    expect(went()).toEqual([]);
    expect(box().value).toBe("Our secret");
  });

  it("back in the channel: they go there with nothing to choose", async () => {
    type("Our secret");
    app.state.joined = [view([general])];
    draw();
    app.state.joined = [view([general, secret])];
    draw();
    expect(asks()).toBe("");
    await enter();
    expect(went()).toEqual([["Our secret", "c1"]]);
  });

  it("being sent when the person has already gone to General: handed back for their own channel", async () => {
    let refuse!: (e: unknown) => void;
    answer = () => new Promise((_, no) => (refuse = no));
    type("Our secret");
    await enter();
    panel.choose("p", "general");
    app.state.joined = [view([general])];
    draw();
    refuse({ kind: "invalid", message: "That channel is gone. Choose another one." });
    await flush();
    answer = async () => null;
    await enter();
    expect(went()).toEqual([["Our secret", "c1"]]);
    expect(asks()).toContain("secret is gone");
  });

  it("a second message queued behind one being sent: waits", async () => {
    let take!: (e: unknown) => void;
    answer = () => new Promise((yes) => (take = yes));
    type("First");
    await enter();
    type("Second");
    await enter();
    app.state.joined = [view([general])];
    take(null);
    await flush();
    expect(went()).toEqual([["First", "c1"]]);
    expect(box().value).toBe("Second");
  });

  it("a long paste with no words waits as words do", async () => {
    const paste = new Event("paste", { bubbles: true, cancelable: true });
    Object.assign(paste, { clipboardData: { files: [], getData: () => "secret line\n".repeat(80) } });
    box().dispatchEvent(paste);
    expect(document.querySelector(".paste-strip")).not.toBeNull();
    app.state.joined = [view([general])];
    draw();
    await enter();
    expect(went()).toEqual([]);
    expect(document.querySelector(".paste-strip")).not.toBeNull();
  });
});

describe("spoken words, when their channel goes", () => {
  const say = (text: string) => {
    hear!({ type: "speaking", speaking: true } as VoiceEvent);
    hear!({ type: "partial", text } as VoiceEvent);
    hear!({ type: "speaking", speaking: false } as VoiceEvent);
    hear!({ type: "speech-end" } as VoiceEvent);
  };
  const words = "Please file the countdown tuning as its own task.";
  // Built again under fake timers, so the countdown runs on them.
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.resetModules();
    document.hasFocus = () => true;
    composer = await import("./composer");
    panel = await import("./channelsPanel");
    draw();
    composer.composerShown();
    await vi.advanceTimersByTimeAsync(10);
    panel.choose("p", "c1");
    document.querySelector<HTMLButtonElement>('[data-mode="speak"]')!.click();
    await vi.advanceTimersByTimeAsync(10);
  });
  it("Auto-send sends them in the channel while it is there", async () => {
    say(words);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(went()).toEqual([[words, "c1"]]);
  });
  it("Auto-send's countdown sends nothing once it is gone", async () => {
    say(words);
    await vi.advanceTimersByTimeAsync(200);
    app.state.joined = [view([general])];
    draw();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(went()).toEqual([]);
    expect(box().value).toBe(words);
    expect(asks()).toContain("secret is gone");
  });
  it("choosing a channel stops the countdown: only a press sends them", async () => {
    say(words);
    await vi.advanceTimersByTimeAsync(200);
    app.state.joined = [view([general])];
    draw();
    pick("general");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(went()).toEqual([]);
    expect(box().value).toBe(words);
    document.querySelector<HTMLButtonElement>(".vc-send")!.click();
    await vi.advanceTimersByTimeAsync(10);
    expect(went()).toEqual([[words, "general"]]);
  });
  it("a spoken “send it” sends nothing once the channel is gone", async () => {
    app.state.joined = [view([general])];
    say("Look at the icon. Send it.");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(went()).toEqual([]);
  });
  describe("after ⌥↩", () => {
    const steer = () => box().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", altKey: true, bubbles: true, cancelable: true }));
    const how = () => sends.map((s) => [s.text, (s as { steer?: boolean }).steer ? "steered" : "sent"]);
    const took = async (a: Send) => ({ type: "sent", id: "m1", at: Date.now(), text: a.text, to: "p", label: "Builder", cook: "codex-1" });
    beforeEach(async () => {
      app.state.role = "host";
      app.state.joined = [];
      app.state.status = new Map([["p", { kitchen_id: "k", agents: [{ name: "sous", role: "sous", state: "idle", active: null }, { name: "codex-1", role: "eng", state: "busy", active: "t9" }] }]]);
      panel.channelsOf("p");
      await vi.advanceTimersByTimeAsync(10);
      panel.choose("p", "general");
      answer = took;
    });
    afterEach(() => void (app.state.status = new Map()));

    /** One message on its way, and a steer pressed behind it. */
    const steerBehindOne = async () => {
      let end!: { ok: () => void; fail: () => void };
      answer = (a) => new Promise((ok, no) => (end = { ok: () => ok(took(a)), fail: () => no({ kind: "failed", message: "The disk is busy." }) }));
      type("@codex-1 first");
      document.querySelector<HTMLButtonElement>(".vc-send")!.click();
      await vi.advanceTimersByTimeAsync(10);
      type("@codex-1 use the v2 API");
      steer();
      await vi.advanceTimersByTimeAsync(10);
      expect(how()).toEqual([["@codex-1 first", "sent"]]);
      answer = took;
      return end;
    };
    it("still steers once the message ahead of it has gone", async () => {
      (await steerBehindOne()).ok();
      await vi.advanceTimersByTimeAsync(10);
      expect(how()).toEqual([["@codex-1 first", "sent"], ["use the v2 API", "steered"]]);
    });
    it("Auto-send queues the words when the message ahead of it failed", async () => {
      (await steerBehindOne()).fail();
      await vi.advanceTimersByTimeAsync(10);
      expect(box().value).toBe("@codex-1 first @codex-1 use the v2 API");
      say(words);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(how().slice(1)).toEqual([[`@codex-1 first @codex-1 use the v2 API ${words}`, "sent"]]);
    });
    it("Auto-send queues the words when ⌥↩ was held until a channel was chosen", async () => {
      panel.choose("p", "c1");
      type("@codex-1 use the v2 API");
      panel.showChannel("p", "general");
      steer();
      await vi.advanceTimersByTimeAsync(10);
      expect(how()).toEqual([]);
      pick("general");
      say(words);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(how()).toEqual([[`@codex-1 use the v2 API ${words}`, "sent"]]);
    });
  });
  it("said just before a jump and heard after it, they are for where they were said", async () => {
    hear!({ type: "speaking", speaking: true } as VoiceEvent);
    hear!({ type: "speaking", speaking: false } as VoiceEvent);
    panel.revealChannel("p", "m9", {});
    draw();
    hear!({ type: "partial", text: words } as VoiceEvent);
    hear!({ type: "speech-end" } as VoiceEvent);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(went()).toEqual([]);
    expect(asks()).toContain("for secret");
  });
  it("said after Stop cut an earlier sentence off, they are for where they were said", async () => {
    panel.choose("p", "general");
    hear!({ type: "speaking", speaking: true } as VoiceEvent);
    document.querySelector<HTMLButtonElement>('[data-mode="send"]')!.click();
    await vi.advanceTimersByTimeAsync(20_000);
    panel.choose("p", "c1");
    draw();
    document.querySelector<HTMLButtonElement>('[data-mode="speak"]')!.click();
    await vi.advanceTimersByTimeAsync(10);
    say(words);
    expect(asks()).toBe("");
    panel.revealChannel("p", "m9", {});
    draw();
    expect(asks()).toContain("for secret");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(went()).toEqual([]);
  });
  it("said partly in another channel, with the chat back before they are heard, they wait", async () => {
    const v = view([general, secret, other]);
    v.channels!.placed = { m1: "c1", m9: "general" } as never;
    app.state.joined = [v];
    draw();
    panel.choose("p", "general");
    hear!({ type: "speaking", speaking: true } as VoiceEvent);
    panel.revealChannel("p", "m1", {});
    panel.revealChannel("p", "m9", {});
    draw();
    hear!({ type: "partial", text: words } as VoiceEvent);
    hear!({ type: "speaking", speaking: false } as VoiceEvent);
    hear!({ type: "speech-end" } as VoiceEvent);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(went()).toEqual([]);
    expect(asks()).toContain("for secret");
  });
  it("refused while the mic closes for another box, they are kept with what was typed since", async () => {
    let refuse!: (e: unknown) => void;
    answer = () => new Promise((_, no) => (refuse = no));
    type("Our secret");
    document.querySelector<HTMLButtonElement>(".vc-send")!.click();
    await vi.advanceTimersByTimeAsync(10);
    type("later");
    const by = {};
    const parked = composer.parkComposer(by);
    await vi.advanceTimersByTimeAsync(10);
    refuse({ kind: "failed", message: "no" });
    await vi.advanceTimersByTimeAsync(20_000);
    await parked;
    await composer.unparkComposer(by, async () => {});
    draw();
    expect(box().value).toBe("Our secret later");
  });
  it("held as someone else's and claimed after a jump, they are for where they were said", async () => {
    hear!({ type: "speaking", speaking: true } as VoiceEvent);
    hear!({ type: "partial", text: words, voice: { matched: false, score: 0.1 } } as VoiceEvent);
    hear!({ type: "speaking", speaking: false } as VoiceEvent);
    hear!({ type: "speech-end" } as VoiceEvent);
    panel.revealChannel("p", "m9", {});
    draw();
    [...document.querySelectorAll("button")].find((b) => b.textContent === "It was me")!.click();
    draw();
    expect(box().value).toBe(words);
    expect(asks()).toContain("for secret");
    document.querySelector<HTMLButtonElement>(".vc-send")!.click();
    await vi.advanceTimersByTimeAsync(10);
    expect(went()).toEqual([]);
  });
  it("the mic closing leaves nothing that asks about words typed later", async () => {
    document.querySelector<HTMLButtonElement>('[data-mode="send"]')!.click();
    await vi.advanceTimersByTimeAsync(5_000);
    panel.revealChannel("p", "m9", {});
    draw();
    type("Hello all");
    expect(asks()).toBe("");
    document.querySelector<HTMLButtonElement>(".vc-send")!.click();
    await vi.advanceTimersByTimeAsync(10);
    expect(went()).toEqual([["Hello all", "general"]]);
  });
  it.each([[false, [[words, "c1"]]], [true, []]])("a push to talk's last words, with a jump before they come (%s)", async (jumps, expected) => {
    document.querySelector<HTMLButtonElement>('[data-mode="ptt"]')!.click();
    await vi.advanceTimersByTimeAsync(10);
    const key = (kind: string) => window.dispatchEvent(new KeyboardEvent(kind, { key: "Fn", code: "Fn", bubbles: true }));
    key("keydown");
    await vi.advanceTimersByTimeAsync(1_000);
    hear!({ type: "speaking", speaking: true } as VoiceEvent);
    key("keyup");
    await vi.advanceTimersByTimeAsync(10);
    if (jumps) {
      panel.revealChannel("p", "m9", {});
      draw();
    }
    hear!({ type: "partial", text: words } as VoiceEvent);
    hear!({ type: "final", text: words } as VoiceEvent);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(went()).toEqual(expected);
    if (jumps) expect(asks()).toContain("for secret");
  });
  it("said while the chat jumps elsewhere, they wait for a choice", async () => {
    hear!({ type: "speaking", speaking: true } as VoiceEvent);
    hear!({ type: "interim", text: "Please file" } as VoiceEvent);
    panel.revealChannel("p", "m9", {});
    draw();
    say(words);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(went()).toEqual([]);
    expect(box().value).toBe(words);
    expect(asks()).toBe("You wrote this message for secret. Choose where it goes:");
  });
});

describe("spoken words edited with no beforeinput", () => {
  // An edit that fires input with no beforeinput first, as some input tools do, after the voice
  // composer replaced the box's words.
  const bare = (text: string) => {
    box().value = text;
    box().dispatchEvent(new Event("input", { bubbles: true }));
  };
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.resetModules();
    document.hasFocus = () => true;
    composer = await import("./composer");
    panel = await import("./channelsPanel");
    draw();
    composer.composerShown();
    await vi.advanceTimersByTimeAsync(10);
    panel.choose("p", "c1");
    document.querySelector<HTMLButtonElement>('[data-mode="speak"]')!.click();
    await vi.advanceTimersByTimeAsync(10);
  });
  it("said in a private channel, then edited in General, they still wait for a choice", async () => {
    hear!({ type: "speaking", speaking: true } as VoiceEvent);
    hear!({ type: "partial", text: "Our secret" } as VoiceEvent);
    hear!({ type: "speaking", speaking: false } as VoiceEvent);
    hear!({ type: "speech-end" } as VoiceEvent);
    await vi.advanceTimersByTimeAsync(200);
    expect(box().value).toBe("Our secret");
    panel.revealChannel("p", "m9", {});
    draw();
    await vi.advanceTimersByTimeAsync(10);
    expect(asks()).toContain("for secret");
    bare("Our secret!");
    await vi.advanceTimersByTimeAsync(20_000);
    document.querySelector<HTMLButtonElement>(".vc-send")!.click();
    await vi.advanceTimersByTimeAsync(10);
    expect(went()).toEqual([]);
    expect(asks()).toContain("for secret");
  });
});

describe("words when the chat moves to another channel by itself", () => {
  it("a jump to a message in General leaves them for their channel until the person chooses", async () => {
    type("Our secret");
    panel.revealChannel("p", "m9", {});
    draw();
    expect(panel.currentChannel("p")).toBe("general");
    await enter();
    expect(went()).toEqual([]);
    expect(asks()).toBe("You wrote this message for secret. Choose where it goes:");
    pick("c1");
    await enter();
    expect(went()).toEqual([["Our secret", "c1"]]);
  });

  it("a jump with nothing written asks nothing, nor do words written after the old ones are cleared", async () => {
    panel.revealChannel("p", "m9", {});
    draw();
    expect(asks()).toBe("");
    panel.choose("p", "c1");
    type("Our secret");
    panel.revealChannel("p", "m9", {});
    draw();
    type("");
    type("Hello all");
    expect(asks()).toBe("");
    await enter();
    expect(went()).toEqual([["Hello all", "general"]]);
  });

  it("words whose every letter changes case, as a Make Upper Case tool does, are still for their channel", async () => {
    type("our secret");
    panel.revealChannel("p", "m9", {});
    draw();
    expect(asks()).toContain("for secret");
    box().dispatchEvent(new InputEvent("beforeinput", { inputType: "insertReplacementText", bubbles: true, cancelable: true }));
    box().value = "OUR SECRET";
    box().dispatchEvent(new InputEvent("input", { inputType: "insertReplacementText", bubbles: true }));
    await enter();
    expect(went()).toEqual([]);
    expect(asks()).toBe("You wrote this message for secret. Choose where it goes:");
  });

  for (const how of ["the picker", "a colon name"]) {
    it(`words given an emoji from ${how} are still for their channel`, async () => {
      type(how === "the picker" ? "Our secret" : "Our secret :tad");
      panel.revealChannel("p", "m9", {});
      draw();
      expect(asks()).toContain("for secret");
      const press = (at: Element, key: string) => at.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
      if (how === "the picker") {
        box().setSelectionRange(10, 10);
        document.querySelector<HTMLButtonElement>(".emoji-button")!.click();
        const search = document.querySelector<HTMLInputElement>(".emoji-search")!;
        search.value = "tada";
        search.dispatchEvent(new Event("input", { bubbles: true }));
        press(search, "Enter");
      } else {
        box().setSelectionRange(15, 15);
        box().setRangeText("a", 15, 15, "end");
        press(box(), "Tab");
      }
      expect(box().value).toBe(how === "the picker" ? "Our secret🎉" : "Our secret 🎉");
      await enter();
      expect(went()).toEqual([]);
      expect(asks()).toBe("You wrote this message for secret. Choose where it goes:");
    });
  }

  const letter = (key: string) => {
    box().dispatchEvent(new InputEvent("beforeinput", { inputType: "insertText", data: key, bubbles: true, cancelable: true }));
    box().value += key;
    box().setSelectionRange(box().value.length, box().value.length);
    box().dispatchEvent(new InputEvent("input", { inputType: "insertText", data: key, bubbles: true }));
  };
  for (const [how, finish] of [
    ["picked", () => box().dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }))],
    ["closed with a colon", () => [..."a:"].forEach(letter)],
  ] as const) {
    it(`an emoji name alone, ${how} after the chat moved, is still for its channel`, async () => {
      [...":tad"].forEach(letter);
      panel.revealChannel("p", "m9", {});
      draw();
      expect(asks()).toContain("for secret");
      finish();
      expect(box().value).toBe("🎉");
      expect(asks()).toBe("You wrote this message for secret. Choose where it goes:");
      await enter();
      expect(went()).toEqual([]);
    });
  }
  it("an emoji name alone, picked before the chat moved, is still for its channel", async () => {
    [...":tad"].forEach(letter);
    box().dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
    expect(box().value).toBe("🎉");
    panel.revealChannel("p", "m9", {});
    draw();
    await enter();
    expect(went()).toEqual([]);
    expect(asks()).toBe("You wrote this message for secret. Choose where it goes:");
  });
  it("words a writing tool replaced from end to end are still for their channel", async () => {
    type("our secret");
    panel.revealChannel("p", "m9", {});
    draw();
    box().dispatchEvent(new InputEvent("beforeinput", { inputType: "insertReplacementText", bubbles: true, cancelable: true }));
    box().value = "A thing we keep quiet.";
    box().dispatchEvent(new InputEvent("input", { inputType: "insertReplacementText", bubbles: true }));
    await enter();
    expect(went()).toEqual([]);
    expect(asks()).toBe("You wrote this message for secret. Choose where it goes:");
  });

  it("formatted words pasted over all of them are new words, for where the chat is now", async () => {
    type("our secret");
    panel.revealChannel("p", "m9", {});
    draw();
    box().setSelectionRange(0, box().value.length);
    const data: Record<string, string> = { "text/plain": "Hi all", "text/html": "<p><b>Hi</b> all</p>" };
    const e = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(e, "clipboardData", { value: { getData: (type: string) => data[type] ?? "" } });
    box().dispatchEvent(e);
    expect(box().value).toBe("**Hi** all");
    expect(asks()).toBe("");
    await enter();
    expect(went()).toEqual([["**Hi** all", "general"]]);
  });

  it("a channel the person chooses takes them, as before", async () => {
    type("Hello");
    panel.choose("p", "c2");
    await enter();
    expect(went()).toEqual([["Hello", "c2"]]);
  });
});

describe("content written in more than one channel, or after the chat moved", () => {
  const jump = (key: string) => {
    panel.revealChannel("p", key, {});
    draw();
  };
  const paste = (text: string) => {
    const e = new Event("paste", { bubbles: true, cancelable: true });
    Object.assign(e, { clipboardData: { files: [], getData: () => text } });
    box().dispatchEvent(e);
  };
  const long = "a line\n".repeat(80);
  beforeEach(() => {
    const v = view([general, secret, other]);
    v.channels!.placed = { m1: "c1", m9: "general" } as never;
    app.state.joined = [v];
  });

  it("an earlier message's channel isn't remembered for the next one", async () => {
    panel.choose("p", "general");
    type("hi all");
    jump("m1");
    jump("m9");
    await enter();
    jump("m1");
    type("Our secret");
    expect(asks()).toBe("");
    jump("m9");
    expect(asks()).toContain("for secret");
    await enter();
    expect(went()).toEqual([["hi all", "general"]]);
  });

  it("nor is a removed paste's", async () => {
    panel.choose("p", "general");
    paste(long);
    jump("m1");
    document.querySelector<HTMLButtonElement>('.paste-strip button[aria-label^="Remove"]')!.click();
    draw();
    type("Our secret");
    expect(asks()).toBe("");
    jump("m9");
    await enter();
    expect(went()).toEqual([]);
  });

  it("words handed back among words for another channel wait wherever the chat is", async () => {
    let refuse!: (e: unknown) => void;
    answer = () => new Promise((_, no) => (refuse = no));
    type("Our secret");
    await enter();
    panel.choose("p", "general");
    type("Hi all");
    jump("m1");
    refuse({ kind: "failed", message: "no" });
    await flush();
    answer = async () => null;
    expect(box().value).toContain("Our secret");
    for (const key of ["m9", "m1"]) {
      jump(key);
      await enter();
    }
    expect(went()).toEqual([["Our secret", "c1"]]);
  });

  it("a paste on its way with its message asks nothing about the next one", async () => {
    let take!: (e: unknown) => void;
    answer = () => new Promise((yes) => (take = yes));
    paste(long);
    await enter();
    jump("m9");
    expect(asks()).toBe("");
    type("Hello all");
    take(null);
    await flush();
    expect(asks()).toBe("");
    answer = async () => null;
    await enter();
    expect(went().map(([, c]) => c)).toEqual(["c1", "general"]);
  });

  it("choosing a channel cancels a send queued before, whether asked or by its row", async () => {
    let take!: (e: unknown) => void;
    answer = () => new Promise((yes) => (take = yes));
    type("First");
    await enter();
    type("Second secret");
    await enter();
    panel.choose("p", "general");
    draw();
    take(null);
    await flush();
    expect(went()).toEqual([["First", "c1"]]);
    expect(box().value).toBe("Second secret");
    // Theirs to send now: they chose General with the words in the box.
    answer = async () => null;
    await enter();
    expect(went().at(-1)).toEqual(["Second secret", "general"]);
  });

  it("refused after switching project and back, the words are in the box again", async () => {
    const q = { ...p, id: "q", name: "Other" };
    app.state.projects = [p, q];
    app.state.role = "host";
    app.state.joined = [];
    panel.channelsOf("p");
    await flush();
    let refuse!: (e: unknown) => void;
    answer = () => new Promise((_, no) => (refuse = no));
    type("Our secret");
    await enter();
    for (const to of [q, p]) {
      document.body.replaceChildren(composer.composer(to as never));
      await flush();
    }
    refuse({ kind: "failed", message: "no" });
    await flush();
    expect(box().value).toBe("Our secret");
    app.state.projects = [p];
  });

  it("refused after switching project, with the redraw after it failing, holds up no later message", async () => {
    const q = { ...p, id: "q", name: "Other" };
    app.state.projects = [p, q];
    app.state.role = "host";
    app.state.joined = [];
    panel.channelsOf("p");
    await flush();
    let refuse!: (e: unknown) => void;
    answer = () => new Promise((_, no) => (refuse = no));
    type("Our secret");
    await enter();
    document.body.replaceChildren(composer.composer(q as never));
    await flush();
    let thrown = false;
    app.render.mockImplementation(() => {
      const caller = new Error().stack!.split("\n").find((l) => l.includes("/src/") && !l.includes(".test.ts"));
      if (!thrown && caller?.includes("/components/composer.ts")) {
        thrown = true;
        throw new Error("draw failed");
      }
    });
    try {
      refuse({ kind: "failed", message: "no" });
      await flush();
      await flush();
      expect(thrown).toBe(true);
      document.body.replaceChildren(composer.composer(p as never));
      await flush();
      expect(box().value).toBe("Our secret");
      answer = async () => null;
      const before = went().length;
      await enter();
      await flush();
      expect(went().slice(before)).toEqual([["Our secret", "c1"]]);
    } finally {
      app.render.mockImplementation(() => {});
      app.state.projects = [p];
    }
  });

  it("a paste turned into regular text is still for where it was pasted", async () => {
    paste(long);
    jump("m9");
    document.querySelector<HTMLButtonElement>(".paste-strip button")!.click();
    [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent === "Show as regular text")!.click();
    draw();
    expect(box().value).toContain("a line");
    expect(asks()).toContain("for secret");
    await enter();
    expect(went()).toEqual([]);
  });

  /** An edit the way the browser makes it: all the words replaced with `text`. */
  const replaceAll = (text: string) => {
    box().focus();
    box().setSelectionRange(0, box().value.length);
    const e = new InputEvent("beforeinput", { inputType: "insertFromPaste", data: text, bubbles: true, cancelable: true });
    box().dispatchEvent(e);
  };

  it("words that replace longer ones are for where they were written, and the old ones are forgotten", async () => {
    panel.choose("p", "general");
    type("Hello everyone, a long note");
    jump("m1");
    replaceAll("Our secret");
    expect(box().value).toBe("Our secret");
    expect(asks()).toBe("");
    jump("m9");
    expect(asks()).toContain("for secret");
    await enter();
    expect(went()).toEqual([]);
  });

  it("words Undo brings back are for where they were written", async () => {
    type("Our secret");
    jump("m9");
    box().setSelectionRange(0, box().value.length);
    box().dispatchEvent(Object.assign(new Event("cut", { bubbles: true, cancelable: true }), { clipboardData: { setData: () => {} } }));
    draw();
    expect(box().value).toBe("");
    expect(asks()).toBe("");
    box().dispatchEvent(new InputEvent("beforeinput", { inputType: "historyUndo", bubbles: true, cancelable: true }));
    expect(box().value).toBe("Our secret");
    expect(asks()).toContain("for secret");
    await enter();
    expect(went()).toEqual([]);
  });

  it("taking words out in another channel asks nothing about it afterwards", () => {
    type("Our secret plan");
    jump("m9");
    type("Our secret");
    jump("m1");
    expect(asks()).toBe("");
  });

  it("a letter typed and erased while a message goes leaves nothing to ask about", async () => {
    let take!: (e: unknown) => void;
    answer = () => new Promise((yes) => (take = yes));
    type("Our secret");
    await enter();
    type("x");
    type("");
    jump("m9");
    type("Hi all");
    expect(asks()).toBe("");
    take(null);
    await flush();
    expect(asks()).toBe("");
  });

  it.each([["goes", [["the paste", "c1"], ["Hi all", "general"]]], ["comes back", [["the paste", "c1"]]]])(
    "a paste still being sent when the box is lent out isn't sent again with the next message, when it %s", async (how, expected) => {
      let settle!: () => void;
      answer = () => new Promise((yes, no) => (settle = () => (how === "goes" ? yes(null) : no({ kind: "failed", message: "no" }))));
      paste(long);
      await enter();
      const by = {};
      await composer.parkComposer(by);
      await composer.unparkComposer(by, async () => {});
      draw();
      await flush();
      jump("m9");
      type("Hi all");
      await enter();
      expect(went()).toHaveLength(1);
      answer = async () => null;
      settle();
      await flush();
      await flush();
      expect(went().map(([t, c]) => [t.includes("a line") ? "the paste" : t, c])).toEqual(expected);
      if (how !== "goes") {
        expect(box().value).toBe("Hi all");
        expect(asks()).toContain("for secret");
      }
    });

  const lendOut = async () => {
    const by = {};
    await composer.parkComposer(by);
    await composer.unparkComposer(by, async () => {});
    draw();
    await flush();
  };

  it.each(["goes", "comes back"])("a message waiting for one sent before keeps its words when the box is lent out again, and the first %s", async (how) => {
    let settle!: () => void;
    answer = () => new Promise((yes, no) => (settle = () => (how === "goes" ? yes(null) : no({ kind: "failed", message: "no" }))));
    type("First");
    await enter();
    await lendOut();
    type("Second");
    await enter();
    await lendOut();
    jump("m9");
    settle();
    await flush();
    await flush();
    expect(went()).toEqual([["First", "c1"]]);
    expect(box().value).toContain("Second");
    if (how !== "goes") expect(box().value).toContain("First");
    expect(asks()).toContain("for secret");
  });

  it("a paste alone, sent twice around the box being lent out, goes once and sends nothing empty", async () => {
    let take!: (e: unknown) => void;
    answer = () => new Promise((yes) => (take = yes));
    paste(long);
    await enter();
    await lendOut();
    await enter();
    take(null);
    await flush();
    await flush();
    expect(went()).toHaveLength(1);
  });

  it("a message waiting for an earlier one asks where it goes as soon as it is handed back", async () => {
    let take!: (e: unknown) => void;
    answer = () => new Promise((yes) => (take = yes));
    type("First");
    await enter();
    await lendOut();
    type("Second");
    await enter();
    jump("m9");
    take(null);
    await flush();
    expect(box().value).toBe("Second");
    expect(asks()).toBe("You wrote this message for secret. Choose where it goes:");
  });

  it("handed back after the box was lent out, words ask about no channel they weren't written in", async () => {
    let refuse!: (e: unknown) => void;
    answer = () => new Promise((_, no) => (refuse = no));
    type("Our secret");
    await enter();
    await lendOut();
    jump("m9");
    refuse({ kind: "failed", message: "no" });
    await flush();
    await flush();
    expect(box().value).toBe("Our secret");
    jump("m1");
    expect(asks()).toBe("");
  });

  it("a press of Send queued behind a message waiting for an earlier one doesn't send the earlier one again when it comes back", async () => {
    let refuse!: (e: unknown) => void;
    answer = () => new Promise((_, no) => (refuse = no));
    type("First");
    await enter();
    await lendOut();
    answer = async () => null;
    type("Second");
    await enter();
    type("Third");
    await enter();
    refuse({ kind: "failed", message: "no" });
    await flush();
    await flush();
    expect(went()).toEqual([["First", "c1"], ["Second", "c1"]]);
    expect(box().value).toContain("First");
  });

  it("refused while a later message waits for it, words changed with no key pressed first still ask where they go", async () => {
    let refuse!: (e: unknown) => void;
    answer = () => new Promise((_, no) => (refuse = no));
    type("First");
    await enter();
    await lendOut();
    type("Second");
    await enter();
    answer = async () => null;
    refuse({ kind: "failed", message: "no" });
    await flush();
    await flush();
    expect(went()).toEqual([["First", "c1"], ["Second", "c1"]]);
    expect(box().value).toBe("First");
    jump("m9");
    type("First!");
    await enter();
    expect(went()).toHaveLength(2);
    expect(asks()).toBe("You wrote this message for secret. Choose where it goes:");
  });

  it("words waiting for an earlier message hold up an update", async () => {
    let take!: (e: unknown) => void;
    answer = () => new Promise((yes) => (take = yes));
    type("First");
    await enter();
    await lendOut();
    type("Second");
    await enter();
    expect(box().value).toBe("");
    expect(composer.hasComposerDrafts()).toBe(true);
    take(null);
    await flush();
  });

  it.each(["goes", "comes back"])("a message on its way when the box is lent out holds up an update until it %s", async (how) => {
    let settle!: () => void;
    answer = () => new Promise((yes, no) => (settle = () => (how === "goes" ? yes(null) : no({ kind: "failed", message: "no" }))));
    type("First");
    await enter();
    await lendOut();
    expect(box().value).toBe("");
    expect(composer.hasComposerDrafts()).toBe(true);
    settle();
    await flush();
    await flush();
    if (how !== "goes") {
      expect(box().value).toBe("First");
      type("");
    }
    expect(composer.hasComposerDrafts()).toBe(false);
  });

  it.each(["", "Kept"])("a redraw that fails while the box lets %j go neither loses them nor holds up updates for good", async (words) => {
    type(words);
    app.render.mockImplementationOnce(() => { throw new Error("draw failed"); });
    const by = {};
    await composer.parkComposer(by).catch(() => {});
    await composer.unparkComposer(by, async () => {});
    draw();
    await flush();
    expect(box().value).toBe(words);
    expect(composer.hasComposerDrafts()).toBe(!!words);
  });

  it("a message that comes back unsent, with the redraw after it failing, holds up no update and no later message", async () => {
    let refuse!: (e: unknown) => void;
    answer = () => new Promise((_, no) => (refuse = no));
    type("First");
    await enter();
    // The composer's own redraw fails once; the chat's, when the send is refused, draws.
    let thrown = false;
    app.render.mockImplementation(() => {
      const caller = new Error().stack!.split("\n").find((l) => l.includes("/src/") && !l.includes(".test.ts"));
      if (!thrown && caller?.includes("/components/composer.ts")) {
        thrown = true;
        throw new Error("draw failed");
      }
    });
    try {
      refuse({ kind: "failed", message: "no" });
      await flush();
      await flush();
      expect(box().value).toBe("First");
      answer = async () => null;
      await enter();
      await flush();
      expect(thrown).toBe(true);
      expect(went().at(-1)).toEqual(["First", "c1"]);
      expect(composer.hasComposerDrafts()).toBe(false);
    } finally {
      app.render.mockImplementation(() => {});
    }
  });

  it("a message refused after the box was lent out, which the box fails to take back, holds up no update and no later message", async () => {
    let refuse!: (e: unknown) => void;
    answer = () => new Promise((_, no) => (refuse = no));
    type("First");
    await enter();
    await lendOut();
    // Taking the words back starts by dropping a press of Send that waits in the box.
    const { VoiceController } = await import("../voice/controller");
    const hold = vi.spyOn(VoiceController.prototype, "holdSend").mockImplementation(() => { throw new Error("no room"); });
    refuse({ kind: "failed", message: "no" });
    await flush();
    await flush();
    expect(hold).toHaveBeenCalledTimes(1);
    hold.mockRestore();
    type("");
    expect(composer.hasComposerDrafts()).toBe(false);
    answer = async () => null;
    type("Second");
    await enter();
    await flush();
    expect(went()).toEqual([["First", "c1"], ["Second", "c1"]]);
  });

  it("words in the box hold up an update while it lets them go", async () => {
    type("Kept");
    const by = {};
    let done = false;
    const parked = composer.parkComposer(by).then(() => (done = true));
    const seen: boolean[] = [];
    while (!done) {
      seen.push(composer.hasComposerDrafts());
      await Promise.resolve();
    }
    await parked;
    seen.push(composer.hasComposerDrafts());
    expect(seen).not.toContain(false);
    await composer.unparkComposer(by, async () => {});
  });

  it("handed back while the chat shows another channel, words changed with no key pressed first still wait", async () => {
    let refuse!: (e: unknown) => void;
    answer = () => new Promise((_, no) => (refuse = no));
    type("Our secret");
    await enter();
    jump("m9");
    refuse({ kind: "failed", message: "no" });
    await flush();
    expect(box().value).toBe("Our secret");
    type("Our secret!");
    answer = async () => null;
    await enter();
    expect(went()).toEqual([["Our secret", "c1"]]);
    expect(asks()).toBe("You wrote this message for secret. Choose where it goes:");
  });

  it("a task the message is about, added in another channel, counts as written there", () => {
    type("Our secret");
    jump("m9");
    panel.choose("p", "c1");
    draw();
    jump("m9");
    composer.referTo(p as never, "yoke-1");
    draw();
    jump("m1");
    expect(asks()).toContain("for General");
  });

  it("a Viewer isn't asked where words they can't send go", () => {
    type("Our secret");
    app.state.joined = [{ ...(app.state.joined[0] as object), access: "viewer" }];
    panel.revealChannel("p", "m9", {});
    draw();
    expect(asks()).toBe("");
  });

  it("a retry in the same channel keeps its message id; the same words chosen for another are a new message", async () => {
    answer = async () => {
      throw { kind: "failed", message: "no" };
    };
    type("Our secret");
    await enter();
    await enter();
    panel.choose("p", "general");
    draw();
    await enter();
    expect(went().map(([, channel]) => channel)).toEqual(["c1", "c1", "general"]);
    const [first, retry, elsewhere] = sends.map((s) => s.message);
    expect(first).toBeTruthy();
    expect(retry).toBe(first);
    expect(elsewhere).not.toBe(first);
  });

  it("an invited person's picked picture is for the channel they picked it in", async () => {
    let picked!: (paths: string[]) => void;
    openFiles.mockReturnValue(new Promise((yes) => (picked = yes)));
    document.querySelector<HTMLButtonElement>('[aria-label="Attach a file"]')!.click();
    await flush();
    jump("m9");
    picked(["/Users/sam/shot.png"]);
    await vi.waitFor(() => expect(document.querySelector(".attach-strip")).not.toBeNull());
    expect(asks()).toContain("for secret");
    await enter();
    expect(went()).toEqual([]);
  });

  it("an invited person's sketch is for the channel they started it in", async () => {
    const { useCanvasAdapter } = await import("./attachments");
    const { observeStop } = await import("../stopSignal");
    observeStop(false);
    const scene = JSON.stringify({ type: "excalidraw", elements: [{ id: "stroke" }], files: {} });
    let change: (value: { text: string; empty: boolean }) => void = () => {};
    useCanvasAdapter(async () => ({
      mount: (_host, _initial, onChange) => ((change = onChange), { destroy: vi.fn(), toScene: () => scene, toPng: async () => new Blob(["picture"]) }),
      preview: async () => new Blob(["picture"]),
    }));
    const started = (await import("./channelsPanel")).currentChannel("p");
    document.querySelector<HTMLButtonElement>('[aria-label="Draw on a canvas"]')!.click();
    await flush();
    change({ text: scene, empty: false });
    jump("m9");
    expect((await import("./channelsPanel")).currentChannel("p")).not.toBe(started);
    expect(document.querySelector(".sketch-place")!.textContent).toBe("for #secret");
    document.querySelector<HTMLButtonElement>(".inline-sketch .primary")!.click();
    // It goes in the channel it was started in.
    await vi.waitFor(() => expect(went()).toEqual([[expect.any(String), started]]));
    await vi.waitFor(() => expect(document.querySelector(".inline-sketch")).toBeNull());
    const { currentChannel } = await import("./channelsPanel");
    expect(currentChannel("p")).toBe(started);
    expect(asks()).toBe("");
  });

  it("a sketch whose channel goes while it is open names no channel, and Attach moves the chat nowhere", async () => {
    const { useCanvasAdapter } = await import("./attachments");
    const { observeStop } = await import("../stopSignal");
    observeStop(false);
    const scene = JSON.stringify({ type: "excalidraw", elements: [{ id: "stroke" }], files: {} });
    let change: (value: { text: string; empty: boolean }) => void = () => {};
    useCanvasAdapter(async () => ({
      mount: (_host, _initial, onChange) => ((change = onChange), { destroy: vi.fn(), toScene: () => scene, toPng: async () => new Blob(["picture"]) }),
      preview: async () => new Blob(["picture"]),
    }));
    const started = (await import("./channelsPanel")).currentChannel("p");
    document.querySelector<HTMLButtonElement>('[aria-label="Draw on a canvas"]')!.click();
    await flush();
    change({ text: scene, empty: false });
    expect(document.querySelector(".sketch-place")!.textContent).toBe("for #secret");
    jump("m9");
    app.state.joined = [view([general])];
    draw();
    const { currentChannel } = await import("./channelsPanel");
    const shown = currentChannel("p");
    expect(shown).not.toBe(started);
    expect(document.querySelector(".sketch-place")!.textContent).toBe("");
    document.querySelector<HTMLButtonElement>(".inline-sketch .primary")!.click();
    await vi.waitFor(() => expect(document.querySelector(".inline-sketch")).toBeNull());
    expect(currentChannel("p")).toBe(shown);
    expect(asks()).toContain("secret is gone");
    expect(document.activeElement).toBe(box());
  });

  it("⌥Enter steers nobody once the channel is gone", async () => {
    type("@dragon our secret");
    app.state.joined = [view([general])];
    draw();
    box().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", altKey: true, bubbles: true, cancelable: true }));
    await flush();
    expect(went()).toEqual([]);
  });
});

describe("the host's words", () => {
  beforeEach(async () => {
    app.state.role = "host";
    app.state.joined = [];
    panel.channelsOf("p");
    await flush();
  });
  const add = async () => {
    document.body.append(panel.channelsPanel(p as never, [], new Set()));
    document.querySelector<HTMLButtonElement>(".channel-add")!.click();
    document.body.append(panel.channelsPanel(p as never, [], new Set()));
    const name = document.querySelector<HTMLInputElement>(".channel-input")!;
    name.value = "secret";
    name.dispatchEvent(new Event("input"));
    document.querySelector<HTMLFormElement>(".channel-form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    await flush();
  };

  it("written in a new channel wait when Undo removes it", async () => {
    panel.choose("p", "general");
    await add();
    type("Our secret");
    panel.openChannelSettings("p", panel.currentChannel("p"));
    document.body.append(panel.channelSettingsPanel(p as never)!);
    document.querySelector<HTMLButtonElement>(".channel-undo")!.click();
    await flush();
    await enter();
    expect(went()).toEqual([]);
    expect(asks()).toContain("secret is gone");
    pick("general");
    await enter();
    expect(went()).toEqual([["Our secret", "general"]]);
  });

  it("still wait after the settings of the channel on screen are opened", async () => {
    panel.choose("p", "general");
    type("Hello all");
    panel.showChannel("p", "c1");
    expect(asks()).toContain("for General");
    panel.openChannelSettings("p", "c1");
    expect(panel.channelSettingsPanel(p as never)).not.toBeNull();
    expect(asks()).toContain("for General");
    await enter();
    expect(went()).toEqual([]);
  });

  it("with a picture still being attached when the chat jumps, are for where it was attached", async () => {
    const png = new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], "a.png", { type: "image/png" });
    const e = new Event("paste", { bubbles: true, cancelable: true });
    Object.assign(e, { clipboardData: { files: [png], getData: () => "" } });
    box().dispatchEvent(e);
    panel.revealChannel("p", "m9", {});
    draw();
    await vi.waitFor(() => expect(document.querySelector(".attach-strip")).not.toBeNull());
    expect(asks()).toContain("for secret");
    type("Look at this");
    await enter();
    expect(went()).toEqual([]);
  });

  it("to a Plow chat aren't put in General from another channel", async () => {
    const { chat } = await import("../chat");
    chat.bots = { aliases: { grok: "cht_x" }, plow_home: null } as never;
    call.mockClear();
    type("@grok our secret");
    await enter();
    expect(call.mock.calls.filter(([cmd]) => /chat_record|bot_|plow/.test(cmd))).toEqual([]);
    expect(box().value).toBe("@grok our secret");
    expect(document.querySelector(".vc-banner")?.textContent).toContain("this was written for secret");
  });
});

describe("a sketch kept on this Mac, after Yoke quits and opens again", () => {
  const scene = JSON.stringify({ type: "excalidraw", elements: [{ id: "stroke" }], files: {} });
  let change: (value: { text: string; empty: boolean }) => void = () => {};
  /** What is on the canvas, when that isn't `scene`. */
  let drawn: string | null = null;
  /** Add a stroke; `told`: the editor has reported it, as it does once a line is finished. */
  const stroke = (id: string, told = true) => {
    const { elements } = JSON.parse(drawn ?? scene);
    drawn = JSON.stringify({ type: "excalidraw", elements: [...elements, { id }], files: {} });
    if (told) change({ text: drawn, empty: false });
  };
  const keepDraft = async () => {
    [...document.querySelectorAll<HTMLButtonElement>(".inline-sketch-actions button")].find((b) => b.textContent === "Keep draft")!.click();
    await flush();
  };
  const unknown = "Yoke doesn’t know which channel this sketch was drawn in. Choose where your message goes:";
  /** This window's modules, as a fresh launch loads them: nothing in memory but what the backend kept. */
  const launch = async (unseen = false) => {
    timers.splice(0).forEach((id) => clearInterval(id));
    drawn = null;
    vi.resetModules();
    composer = await import("./composer");
    panel = await import("./channelsPanel");
    (await import("../stopSignal")).observeStop(false);
    (await import("./attachments")).useCanvasAdapter(async () => ({
      mount: (_host, initial, onChange) => ((change = onChange), { destroy: vi.fn(), toScene: () => drawn ?? initial ?? scene, toPng: async () => new Blob(["picture"]) }),
      preview: async () => new Blob(["picture"]),
    }));
    // A Mac that never saw this project's channels.
    if (unseen) store.clear();
    document.body.replaceChildren();
    draw();
    panel.channelsOf("p");
    await flush();
  };
  const canvas = async () => {
    document.querySelector<HTMLButtonElement>('[aria-label="Draw on a canvas"]')!.click();
    await flush();
  };
  /** Press Send to chat where there is nothing to ask: it goes at once. */
  const sendNow = async () => {
    document.querySelector<HTMLButtonElement>(".inline-sketch .primary")!.click();
    await vi.waitFor(() => expect(went()).toHaveLength(1));
  };
  const attach = async () => {
    document.querySelector<HTMLButtonElement>(".inline-sketch .primary")!.click();
    await vi.waitFor(() => expect(document.querySelector(".attach-strip")).not.toBeNull());
  };
  const openPast = async (name: string) => {
    document.querySelector<HTMLButtonElement>(".sketch-history-item")!.click();
    await vi.waitFor(() => expect(document.querySelector<HTMLInputElement>(".inline-sketch input")!.value).toBe(name));
    await flush();
  };
  beforeEach(async () => {
    app.state.role = "host";
    app.state.joined = [];
    hostChannels = [general, secret];
    await launch();
  });

  it("drawn in a private channel and kept, goes there when sent from General", async () => {
    panel.choose("p", "c1");
    await canvas();
    change({ text: scene, empty: false });
    [...document.querySelectorAll<HTMLButtonElement>(".inline-sketch-actions button")].find((b) => b.textContent === "Keep draft")!.click();
    await flush();
    await launch();
    expect(panel.currentChannel("p")).toBe("general");
    await canvas();
    expect(document.querySelector(".sketch-place")!.textContent).toBe("for #secret");
    document.querySelector<HTMLButtonElement>(".inline-sketch .primary")!.click();
    await vi.waitFor(() => expect(went()).toEqual([[expect.any(String), "c1"]]));
    expect(panel.currentChannel("p")).toBe("c1");
  });

  it("an invited person's, drawn in a private channel and kept, goes there when sent from General", async () => {
    app.state.role = "guest";
    app.state.joined = [view([general, secret, other])];
    await launch();
    panel.choose("p", "c1");
    await canvas();
    change({ text: scene, empty: false });
    [...document.querySelectorAll<HTMLButtonElement>(".inline-sketch-actions button")].find((b) => b.textContent === "Keep draft")!.click();
    await flush();
    await launch();
    expect(panel.currentChannel("p")).toBe("general");
    await canvas();
    expect(document.querySelector(".sketch-place")!.textContent).toBe("for #secret");
    document.querySelector<HTMLButtonElement>(".inline-sketch .primary")!.click();
    await vi.waitFor(() => expect(went()).toEqual([[expect.any(String), "c1"]]));
    expect(panel.currentChannel("p")).toBe("c1");
  });

  it("a past sketch kept without its channel asks where it goes, whatever was open before it and wherever the chat is", async () => {
    pastSketches = [{ id: "h1", name: "Secret plan", kind: "attached", at: 1, thumb: null }];
    for (const before of ["general", "c1"]) for (const on of ["general", "c1"]) {
      sends = [];
      keptSketch = { scene, note: "Move the logo", channel: before };
      await launch();
      panel.choose("p", on);
      await canvas();
      document.querySelector<HTMLButtonElement>(".sketch-history-item")!.click();
      await vi.waitFor(() => expect(document.querySelector<HTMLInputElement>(".inline-sketch input")!.value).toBe("Secret plan"));
      await flush();
      expect(keptSketch, `${before}, ${on}`).toMatchObject({ note: "Secret plan" });
      expect(keptSketch, `${before}, ${on}`).not.toHaveProperty("channel");
      expect(document.querySelector(".sketch-place")!.textContent, `${before}, ${on}`).toBe("");
      await attach();
      expect(panel.currentChannel("p"), `${before}, ${on}`).toBe(on);
      expect(asks(), `${before}, ${on}`).toBe(unknown);
      await enter();
      expect(went(), `${before}, ${on}`).toEqual([]);
      pick(on);
      await flush();
      await enter();
      expect(went(), `${before}, ${on}`).toEqual([[expect.any(String), on]]);
    }
  });

  /** Where the core is told the picture that Add snapshot to library keeps comes from. */
  const kept = async () => {
    call.mockClear();
    document.querySelector<HTMLButtonElement>(".sketch-snapshot")!.click();
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith("library_add", expect.anything()));
    const { drawn, message } = call.mock.calls.find(([cmd]) => cmd === "library_add")![1]!;
    return { drawn, message };
  };

  it("a picture for the Library says the channel it was drawn in, wherever the chat is, and none for a past sketch", async () => {
    pastSketches = [{ id: "h1", name: "Secret plan", kind: "attached", at: 1, thumb: null }];
    panel.choose("p", "c1");
    draw();
    await canvas();
    change({ text: scene, empty: false });
    expect(await kept()).toEqual({ drawn: { channel: "c1" }, message: undefined });
    [...document.querySelectorAll<HTMLButtonElement>(".inline-sketch-actions button")].find((b) => b.textContent === "Keep draft")!.click();
    await flush();
    await launch();
    panel.choose("p", "general");
    draw();
    await canvas();
    expect(await kept()).toEqual({ drawn: { channel: "c1" }, message: undefined });
    pastSketches = [{ id: "h1", name: "Secret plan", kind: "attached", at: 1, thumb: null }];
    keptSketch = null;
    await launch();
    await canvas();
    document.querySelector<HTMLButtonElement>(".sketch-history-item")!.click();
    await vi.waitFor(() => expect(document.querySelector<HTMLInputElement>(".inline-sketch input")!.value).toBe("Secret plan"));
    expect(await kept()).toEqual({ drawn: { channel: null }, message: undefined });
    pastSketches = [{ id: "h2", name: "Plan", kind: "attached", at: 1, thumb: null, channel: "c1" }];
    keptSketch = null;
    await launch();
    await canvas();
    await openPast("Plan");
    // Its history doesn't say what it was drawn over, which can be private though c1 is open now.
    expect(await kept()).toEqual({ drawn: { channel: null }, message: undefined });
    await keepDraft();
    expect(keptSketch).toMatchObject({ note: "Plan", channel: "c1" });
    await launch();
    await canvas();
    expect(await kept()).toEqual({ drawn: { channel: null }, message: undefined });
  });

  it("a picture for the Library of an attached sketch says no channel once a person chose another for it", async () => {
    const answer = call.getMockImplementation()!;
    const id = "01JF0000000000000000000001";
    call.mockImplementation(async (cmd, a) => (cmd === "drawing_save" ? `/tmp/Sketch-${id}.png` : cmd === "sketch_scene" ? scene : answer(cmd, a)));
    try {
      panel.choose("p", "c1");
      draw();
      type("Before the map, ");
      await canvas();
      change({ text: scene, empty: false });
      await attach();
      panel.showChannel("p", "general");
      draw();
      pick("general");
      await flush();
      const { editSketch } = await import("./attachments");
      await editSketch(p as never, id, "Map");
      await flush();
      expect(document.querySelector(".sketch-place")!.textContent).toBe("for #General");
      expect(await kept()).toEqual({ drawn: { channel: null }, message: undefined });
    } finally {
      call.mockImplementation(answer);
    }
  });

  it("a sketch started in an open channel is a private one's once it is drawn on there", async () => {
    panel.choose("p", "general");
    draw();
    await canvas();
    change({ text: scene, empty: false });
    expect(await kept()).toEqual({ drawn: { channel: "general" }, message: undefined });
    panel.showChannel("p", "c1");
    stroke("in private");
    // Back before the draft is saved: it is still what was drawn in private.
    panel.showChannel("p", "general");
    expect(await kept()).toEqual({ drawn: { channel: "c1" }, message: undefined });
    await keepDraft();
    expect(keptSketch).toMatchObject({ channel: "c1" });
  });

  it("so is one whose line there isn't finished, or whose note was written there", async () => {
    for (const how of ["line", "note"]) {
      keptSketch = null;
      await launch();
      panel.choose("p", "general");
      draw();
      await canvas();
      change({ text: scene, empty: false });
      panel.showChannel("p", "c1");
      if (how === "line") stroke("unfinished", false);
      else {
        const note = document.querySelector<HTMLInputElement>(".inline-sketch input")!;
        note.value = "Secret plan";
        note.dispatchEvent(new Event("input"));
        panel.showChannel("p", "general");
      }
      expect(await kept(), how).toEqual({ drawn: { channel: "c1" }, message: undefined });
      await keepDraft();
    }
  });

  it("a sketch only looked at in a private channel stays where it was drawn", async () => {
    panel.choose("p", "general");
    draw();
    await canvas();
    change({ text: scene, empty: false });
    panel.showChannel("p", "c1");
    expect(await kept()).toEqual({ drawn: { channel: "general" }, message: undefined });
    await keepDraft();
    expect(keptSketch).toMatchObject({ channel: "general" });
    await launch();
    panel.choose("p", "c1");
    await canvas();
    // As Excalidraw does to a picture it opens.
    drawn = scene.replace('"stroke"', '"stroke","version":2');
    expect(await kept()).toEqual({ drawn: { channel: "general" }, message: undefined });
    await keepDraft();
    expect(keptSketch).toMatchObject({ channel: "general" });
  });

  it("a sketch drawn on in two private channels is of no one channel", async () => {
    hostChannels = [general, secret, { ...other, people: ["lee"] }];
    await launch();
    panel.choose("p", "c1");
    draw();
    await canvas();
    stroke("in secret");
    panel.showChannel("p", "c2");
    stroke("in plans");
    expect(await kept()).toEqual({ drawn: { channel: null }, message: undefined });
    await keepDraft();
    expect(keptSketch).not.toHaveProperty("channel");
  });

  it("a picture for the Library names the message its sketch came from, after a restart and once attached again too", async () => {
    const answer = call.getMockImplementation()!;
    const id = "01JF0000000000000000000001";
    call.mockImplementation(async (cmd, a) => (cmd === "drawing_save" ? `/tmp/Sketch-${id}.png` : cmd === "sketch_scene" ? scene : answer(cmd, a)));
    try {
      const { editSketch } = await import("./attachments");
      await editSketch(p as never, "01JF0000000000000000000000", "Map", "m1");
      await flush();
      expect(await kept()).toEqual({ drawn: { channel: "general" }, message: "m1" });
      change({ text: scene, empty: false });
      [...document.querySelectorAll<HTMLButtonElement>(".inline-sketch-actions button")].find((b) => b.textContent === "Keep draft")!.click();
      await flush();
      await launch();
      await canvas();
      expect(await kept()).toEqual({ drawn: { channel: "general" }, message: "m1" });
      // Words already there keep the sketch in the box, still to be edited.
      type("Before the map, ");
      await attach();
      const again = await import("./attachments");
      await again.editSketch(p as never, id, "Map");
      await flush();
      expect(await kept()).toEqual({ drawn: { channel: "general" }, message: "m1" });
    } finally {
      call.mockImplementation(answer);
    }
  });

  it("a picture for the Library of an attached sketch says the channel it was drawn in, once the chat has moved", async () => {
    const answer = call.getMockImplementation()!;
    const id = "01JF0000000000000000000001";
    call.mockImplementation(async (cmd, a) => (cmd === "drawing_save" ? `/tmp/Sketch-${id}.png` : cmd === "sketch_scene" ? scene : answer(cmd, a)));
    try {
      panel.choose("p", "c1");
      draw();
      type("Before the map, ");
      await canvas();
      change({ text: scene, empty: false });
      await attach();
      panel.showChannel("p", "general");
      draw();
      const { editSketch } = await import("./attachments");
      await editSketch(p as never, id, "Map");
      await flush();
      expect(await kept()).toEqual({ drawn: { channel: "c1" }, message: undefined });
      change({ text: scene, empty: false });
      [...document.querySelectorAll<HTMLButtonElement>(".inline-sketch-actions button")].find((b) => b.textContent === "Keep draft")!.click();
      await flush();
      expect(keptSketch).toMatchObject({ channel: "c1" });
    } finally {
      call.mockImplementation(answer);
    }
  });

  for (const role of ["host", "guest"] as const) {
    it(`the ${role}'s past sketch goes to the channel it was drawn in with no question, wherever the chat is`, async () => {
      app.state.role = role;
      if (role === "guest") app.state.joined = [view([general, secret])];
      for (const drawn of ["general", "c1"]) for (const on of ["general", "c1"]) {
        sends = [];
        // A sketch that was open before, from the other channel, says nothing of this one.
        keptSketch = { scene, note: "Move the logo", channel: drawn === "c1" ? "general" : "c1" };
        pastSketches = [{ id: "h1", name: "Plan", kind: "draft", at: 1, thumb: null, channel: drawn }];
        await launch();
        panel.choose("p", on);
        await canvas();
        await openPast("Plan");
        expect(keptSketch, `${drawn}, ${on}`).toMatchObject({ note: "Plan", channel: drawn });
        expect(document.querySelector(".sketch-place")!.textContent, `${drawn}, ${on}`).toBe(`for #${drawn === "c1" ? "secret" : "General"}`);
        await sendNow();
        expect(asks(), `${drawn}, ${on}`).toBe("");
        expect(went(), `${drawn}, ${on}`).toEqual([[expect.any(String), drawn]]);
        expect(panel.currentChannel("p"), `${drawn}, ${on}`).toBe(drawn);
      }
    });

    it(`the ${role}'s sketch goes in the history with its channel, or none when nobody knows it`, async () => {
      app.state.role = role;
      if (role === "guest") app.state.joined = [view([general, secret])];
      for (const [drawn, expected] of [["c1", "c1"], [undefined, undefined]]) {
        keptSketch = { scene, note: "Plan", ...(drawn ? { channel: drawn } : {}) };
        await launch();
        await canvas();
        call.mockClear();
        await (drawn ? sendNow() : attach());
        await flush();
        const kept = call.mock.calls.filter(([cmd]) => cmd === "sketch_history_keep").map(([, a]) => a!.keep as { kind: string; channel?: string });
        expect(kept.map((k) => [k.kind, k.channel])).toEqual([["attached", expected]]);
      }
    });

    it(`the ${role}'s sketch of a channel nobody knows still asks about itself once the chat moves`, async () => {
      app.state.role = role;
      if (role === "guest") app.state.joined = [view([general, secret])];
      for (const when of ["after", "during"]) {
        sends = [];
        keptSketch = { scene, note: "" };
        await launch();
        await canvas();
        const move = () => { panel.showChannel("p", "c1"); draw(); };
        if (when === "during") {
          document.querySelector<HTMLButtonElement>(".inline-sketch .primary")!.click();
          move();
          await vi.waitFor(() => expect(document.querySelector(".attach-strip")).not.toBeNull());
        } else {
          await attach();
          move();
        }
        expect(asks(), when).toBe(unknown);
        // Once chosen it is for that channel, as words are.
        pick("c1");
        await flush();
        expect(asks(), when).toBe("");
        panel.showChannel("p", "general");
        draw();
        expect(asks(), when).toBe("You wrote this message for secret. Choose where it goes:");
        await enter();
        expect(went(), when).toEqual([]);
      }
    });
  }

  it("a sketch goes in the history with its own channel, though its turn comes once another is open", async () => {
    keptSketch = { scene, note: "Plan", channel: "c1" };
    await launch();
    await canvas();
    let release = () => {};
    const held = new Promise<void>((done) => (release = done));
    const answers = call.getMockImplementation()!;
    const kept: { kind: string; channel?: string }[] = [];
    call.mockImplementation(async (cmd, a) => {
      if (cmd !== "sketch_history_keep") return answers(cmd, a);
      kept.push(a!.keep as never);
      await held;
      return { id: "h2" };
    });
    try {
      [...document.querySelectorAll<HTMLButtonElement>(".inline-sketch-actions button")].find((b) => b.textContent === "Keep draft")!.click();
      await flush();
      await canvas();
      await sendNow();
      panel.showChannel("p", "general");
      draw();
      await canvas();
      await flush();
      expect(document.querySelector(".sketch-place")!.textContent).toBe("for #General");
      expect(kept.map((k) => [k.kind, k.channel])).toEqual([["draft", "c1"]]);
      release();
      await vi.waitFor(() => expect(kept.map((k) => [k.kind, k.channel])).toEqual([["draft", "c1"], ["attached", "c1"]]));
    } finally {
      release();
      call.mockImplementation(answers);
    }
  });

  it("a past sketch of a channel that is gone asks, though nothing on this Mac says there was another", async () => {
    hostChannels = [general];
    pastSketches = [{ id: "h1", name: "Plan", kind: "attached", at: 1, thumb: null, channel: "c1" }];
    await launch(true);
    await canvas();
    await openPast("Plan");
    await attach();
    expect(asks()).toBe("That channel is gone, or you’re not in it any more. Your message is still here and hasn’t been sent. Choose where it goes:");
    await enter();
    expect(went()).toEqual([]);
  });

  it.each([["nobody knows", undefined], ["the history knows", "c1"]])("a new version of an attached sketch whose channel %s is for the same one, in its place", async (_, channel) => {
    // The words wait with the sketch, so the box asks about them where a known channel's sketch goes.
    const question = channel ? "You wrote this message for General. Choose where it goes:" : unknown;
    pastSketches = [{ id: "h1", name: "Secret plan", kind: "attached", at: 1, thumb: null, ...(channel ? { channel } : {}) }];
    const saved = ["01JF0000000000000000000001", "01JF0000000000000000000002", "01JF0000000000000000000003"].map((id) => `/tmp/Sketch-${id}.png`);
    const answer = call.getMockImplementation()!;
    let saves = 0;
    call.mockImplementation(async (cmd, a) => (cmd === "drawing_save" ? saved[saves++] : cmd === "sketch_scene" ? scene : answer(cmd, a)));
    try {
      await launch();
      const { editSketch, messageFor } = await import("./attachments");
      const kept = () => call.mock.calls.filter(([cmd]) => cmd === "sketch_history_keep").map(([, a]) => (a!.keep as { channel?: string }).channel);
      const pictures = () => messageFor("p", "").sent.map((f) => f.path).filter((path) => path?.endsWith(".png"));
      type("Look at this");
      await canvas();
      document.querySelector<HTMLButtonElement>(".sketch-history-item")!.click();
      await vi.waitFor(() => expect(document.querySelector<HTMLInputElement>(".inline-sketch input")!.value).toBe("Secret plan"));
      await attach();
      expect(asks()).toBe(question);
      await flush();
      panel.showChannel("p", "general");
      draw();
      expect(asks()).toBe(channel ? "You wrote this message for secret. Choose where it goes:" : unknown);
      call.mockClear();
      await editSketch(p as never, "01JF0000000000000000000001", "Secret plan");
      await flush();
      document.querySelector<HTMLButtonElement>(".inline-sketch .primary")!.click();
      await vi.waitFor(() => expect(pictures()).toEqual([saved[1]]));
      // Kept with the first one's channel, or none, not the one on screen.
      await vi.waitFor(() => expect(kept()).toEqual([channel]));
      expect(asks()).toBe(question);
      await enter();
      expect(went()).toEqual([]);
      // Once the person chooses, the next version is for that channel.
      pick("general");
      await flush();
      call.mockClear();
      await editSketch(p as never, "01JF0000000000000000000002", "Secret plan");
      await flush();
      document.querySelector<HTMLButtonElement>(".inline-sketch .primary")!.click();
      await vi.waitFor(() => expect(kept()).toEqual(["general"]));
      expect(asks()).toBe("");
    } finally {
      call.mockImplementation(answer);
    }
  });

  it("a past sketch in a thread's box can go only where the thread is", async () => {
    pastSketches = [{ id: "h1", name: "Secret plan", kind: "attached", at: 1, thumb: null }];
    await launch();
    panel.choose("p", "c1");
    app.render.mockImplementation(() => document.body.replaceChildren(composer.composer(p as never, "t1")));
    app.render();
    await flush();
    await canvas();
    document.querySelector<HTMLButtonElement>(".sketch-history-item")!.click();
    await vi.waitFor(() => expect(document.querySelector<HTMLInputElement>(".inline-sketch input")!.value).toBe("Secret plan"));
    await attach();
    expect(asks()).toBe(unknown);
    expect([...document.querySelectorAll<HTMLElement>(".words-for-channel")].map((b) => b.dataset.to)).toEqual(["c1"]);
    pick("c1");
    app.render();
    expect(asks()).toBe("");
  });

  it("a sketch in a thread's box names that thread's channel, not where it was drawn, and attaching it doesn't leave the thread", async () => {
    keptSketch = { scene, note: "Move the logo", channel: "c1" };
    await launch();
    app.render.mockImplementation(() => document.body.replaceChildren(composer.composer(p as never, "t1")));
    app.render();
    await flush();
    await canvas();
    expect(document.querySelector(".sketch-place")!.textContent).toBe("for a thread in #General");
    await attach();
    expect(panel.currentChannel("p")).toBe("general");
    expect(asks()).toContain("for secret");
  });

  it("a past sketch asks nothing in a project that only ever had one channel", async () => {
    hostChannels = [general];
    pastSketches = [{ id: "h1", name: "Logo", kind: "draft", at: 1, thumb: null }];
    await launch(true);
    // Another project's channels say nothing of this one's.
    panel.channelsOf("several");
    await flush();
    expect([...store.keys()]).toEqual(["yoke.severalChannels.several"]);
    await canvas();
    document.querySelector<HTMLButtonElement>(".sketch-history-item")!.click();
    await vi.waitFor(() => expect(document.querySelector<HTMLInputElement>(".inline-sketch input")!.value).toBe("Logo"));
    await flush();
    await sendNow();
    expect(asks()).toBe("");
    expect(went()).toEqual([[expect.any(String), "general"]]);
  });

  it("an invited person's asks nothing in a project that shares only General, whatever another they joined first shares", async () => {
    app.state.role = "guest";
    app.state.joined = [view([general, secret], { room: "first" }), view([general])];
    keptSketch = { scene, note: "Move the logo" };
    await launch(true);
    await canvas();
    await sendNow();
    expect(asks()).toBe("");
    expect(went()).toEqual([[expect.any(String), "general"]]);
  });

  for (const refused of ["getItem", "setItem"] as const) {
    it(`a sketch whose channel nobody knows asks when the window's storage refuses ${refused}`, async () => {
      const real = localStorage[refused].bind(localStorage) as (...a: string[]) => string | null;
      const broken = vi.spyOn(localStorage, refused).mockImplementation(((key: string, ...rest: string[]) => {
        if (key.startsWith("yoke.severalChannels.")) throw new Error("full");
        return real(key, ...rest);
      }) as never);
      app.state.role = "guest";
      // Never more than one, but that can't be read; or one was lost, and that couldn't be kept.
      app.state.joined = [view(refused === "getItem" ? [general] : [general, secret])];
      keptSketch = { scene, note: "Move the logo" };
      await launch(true);
      app.state.joined = [view([general])];
      draw();
      await canvas();
      await attach();
      expect(asks()).toBe(unknown);
      await enter();
      expect(went()).toEqual([]);
      broken.mockRestore();
    });
  }

  it("a sketch whose channel nobody knows asks while the project's channels can't be read", async () => {
    channelsUnread = true;
    keptSketch = { scene, note: "Move the logo" };
    await launch(true);
    await canvas();
    await attach();
    expect(asks()).toBe(unknown);
    await enter();
    expect(went()).toEqual([]);
  });

  it("an invited person's, whose channel nobody knows, asks once there was more than one channel", async () => {
    app.state.role = "guest";
    app.state.joined = [view([general, secret, other])];
    keptSketch = { scene, note: "Move the logo" };
    await launch();
    await canvas();
    await attach();
    const asked = (joined: object | null) => { app.state.joined = joined ? [joined] : []; return panel.waitingWords("p")?.channel; };
    expect(asked(view([general, secret, other]))).toBe("");
    expect(asked(null)).toBe("");
    // Its channel may be one they are no longer in.
    expect(asked(view([general]))).toBe("");
    expect(asked(view(null))).toBe("");
  });

  it("an invited person's, whose channel nobody knows, asks nothing when only General, or the whole thread, was ever shared, once that has arrived", async () => {
    app.state.role = "guest";
    for (const channels of [[general], null]) {
      app.state.joined = [view(channels)];
      keptSketch = { scene, note: "Move the logo" };
      await launch(true);
      await canvas();
      // Beside a message being written, it waits for Send.
      type("Look at this");
      await attach();
      expect(asks()).toBe("");
      app.state.joined = [];
      expect(panel.waitingWords("p")).toEqual({ channel: "", gone: true });
    }
  });

  for (const [how, lose] of LOSSES) for (const first of ["lost", "attached", "lost and Yoke restarted"]) {
    it(`an invited person's past sketch asks when ${how}: ${first} first`, async () => {
      app.state.role = "guest";
      app.state.joined = [view([general, secret])];
      pastSketches = [{ id: "h1", name: "Secret plan", kind: "attached", at: 1, thumb: null }];
      await launch(true);
      if (first !== "attached") (lose(), draw());
      if (first === "lost and Yoke restarted") await launch();
      await canvas();
      document.querySelector<HTMLButtonElement>(".sketch-history-item")!.click();
      await vi.waitFor(() => expect(document.querySelector<HTMLInputElement>(".inline-sketch input")!.value).toBe("Secret plan"));
      await flush();
      await attach();
      if (first === "attached") (lose(), draw());
      expect(asks()).toBe(unknown);
      await enter();
      expect(went()).toEqual([]);
      pick("general");
      await flush();
      await enter();
      expect(went()).toEqual([[expect.any(String), "general"]]);
    });
  }

  it("the host's past sketch asks after a restart once every other channel is gone", async () => {
    pastSketches = [{ id: "h1", name: "Secret plan", kind: "attached", at: 1, thumb: null }];
    await launch(true);
    hostChannels = [general];
    await launch();
    await canvas();
    document.querySelector<HTMLButtonElement>(".sketch-history-item")!.click();
    await vi.waitFor(() => expect(document.querySelector<HTMLInputElement>(".inline-sketch input")!.value).toBe("Secret plan"));
    await flush();
    await attach();
    expect(asks()).toBe(unknown);
    await enter();
    expect(went()).toEqual([]);
  });

  it("kept before its channel was saved, is kept again without one", async () => {
    keptSketch = { scene, note: "Move the logo" };
    await launch();
    await canvas();
    const note = document.querySelector<HTMLInputElement>(".inline-sketch input")!;
    note.value = "Move the logo left";
    note.dispatchEvent(new Event("input"));
    await vi.waitFor(() => expect(keptSketch).toMatchObject({ note: "Move the logo left" }));
    expect(keptSketch).not.toHaveProperty("channel");
  });

  it("kept before its channel was saved, asks where it goes before Send", async () => {
    keptSketch = { scene, note: "Move the logo" };
    await launch();
    await canvas();
    await attach();
    expect(asks()).toBe(unknown);
    await enter();
    expect(went()).toEqual([]);
    pick("general");
    await flush();
    await enter();
    expect(went()).toEqual([[expect.any(String), "general"]]);
  });

  it("kept before its channel was saved, doesn't hide that the words beside it were for a private channel", async () => {
    keptSketch = { scene, note: "" };
    await launch();
    panel.choose("p", "c1");
    type("Our secret");
    panel.revealChannel("p", "m9", {});
    draw();
    await flush();
    expect(panel.currentChannel("p")).toBe("general");
    await canvas();
    await attach();
    expect(asks()).toBe("You wrote this message for secret. Choose where it goes:");
    await enter();
    expect(went()).toEqual([]);
  });

  it("kept before its channel was saved, beside words for the private channel on screen, asks where the whole message goes", async () => {
    keptSketch = { scene, note: "" };
    await launch();
    panel.choose("p", "c1");
    type("Our secret");
    await canvas();
    await attach();
    expect(asks()).toBe(unknown);
    await enter();
    expect(went()).toEqual([]);
    pick("c1");
    await flush();
    await enter();
    expect(went()).toEqual([[expect.stringContaining("Our secret"), "c1"]]);
  });

  it("an invited person's, kept before its channel was saved, asks where it goes before Send", async () => {
    app.state.role = "guest";
    app.state.joined = [view([general, secret, other])];
    keptSketch = { scene, note: "" };
    await launch();
    await canvas();
    await attach();
    expect(asks()).toBe(unknown);
    await enter();
    expect(went()).toEqual([]);
  });

  it("kept before its channel was saved, opened in General and attached in another channel, names no channel", async () => {
    keptSketch = { scene, note: "" };
    await launch();
    await canvas();
    panel.choose("p", "c1");
    draw();
    await flush();
    await attach();
    expect(asks()).toBe(unknown);
  });

  it("an invited person's, kept before its channel was saved, opened in General and attached in another channel, names no channel", async () => {
    app.state.role = "guest";
    app.state.joined = [view([general, secret, other])];
    keptSketch = { scene, note: "" };
    await launch();
    panel.choose("p", "general");
    await canvas();
    panel.choose("p", "c1");
    draw();
    await flush();
    await attach();
    expect(asks()).toBe(unknown);
  });

  it("kept before its channel was saved and taken out of the box again, asks nothing", async () => {
    keptSketch = { scene, note: "" };
    await launch();
    panel.choose("p", "c1");
    type("Our secret");
    await canvas();
    await attach();
    for (const remove of document.querySelectorAll<HTMLButtonElement>('.attach-strip [aria-label^="Remove"]')) remove.click();
    draw();
    await flush();
    expect(asks()).toBe("");
    await enter();
    expect(went()).toEqual([["Our secret", "c1"]]);
  });
});

describe("a channel's row", () => {
  const row = (id: string) => document.querySelector<HTMLButtonElement>(`.channel-row[data-channel="${id}"]`)!;
  const both = () => document.body.replaceChildren(panel.channelsPanel(p as never, [], new Set()), composer.composer(p as never));

  it("opens the channel with the caret in the message box, which names it", async () => {
    app.render.mockImplementation(both);
    both();
    expect(box().placeholder).toContain("in #secret");
    row("general").click();
    expect([document.activeElement === box(), box().placeholder.split(" — ")[0]]).toEqual([true, "Message AD in #General"]);
    type("Hello all");
    await enter();
    expect(went()).toEqual([["Hello all", "general"]]);
  });

  it("leaves the caret alone on a touch screen, where it would bring up the keyboard", () => {
    app.render.mockImplementation(both);
    both();
    const real = window.matchMedia;
    vi.stubGlobal("matchMedia", (q: string) => ({ matches: q === "(pointer: coarse)" }));
    try {
      row("general").click();
      expect(document.activeElement === box()).toBe(false);
      expect(box().placeholder).toContain("in #General");
    } finally {
      vi.stubGlobal("matchMedia", real);
    }
  });
});
