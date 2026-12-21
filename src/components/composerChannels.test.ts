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
type Send = { text: string; channel?: string };
let sends: Send[] = [];
/** What the backend does with a send: takes it, or holds or refuses it. */
let answer: (a: Send) => Promise<unknown> = async () => null;
let hostChannels: object[] = [];
const call = vi.fn(async (cmd: string, a?: Record<string, unknown>): Promise<unknown> => {
  if (cmd === "chat_send") {
    sends.push(a as unknown as Send);
    return answer(a as unknown as Send);
  }
  if (cmd === "guest_view") return app.state.joined;
  if (cmd === "channels_list") return { channels: hostChannels, placed: {} };
  if (cmd === "channel_add") return { channel: secret, view: { channels: [general, secret], placed: {} } };
  if (cmd === "channel_remove") return { channels: [general], placed: {} };
  if (cmd === "chat_attach") return { path: a!.path, name: "shot.png", thumb: "data:image/png;base64,AAAA" };
  return null;
});
const app = {
  call, render: vi.fn(), refreshProject: vi.fn(), setView: vi.fn(), setMode: vi.fn(), initBeads: vi.fn(), showNotice: vi.fn(), statusWriter: vi.fn(),
  selectedProject: () => p,
  state: { role: "guest", joined: null as unknown, projects: [p], selected: "p", view: "chat", status: new Map<string, unknown>(), beads: new Map(), mode: { kind: "view" } },
};
vi.mock("../app", () => app);
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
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
  answer = async () => null;
  hear = null;
  store.clear();
  hostChannels = [general, secret];
  app.state.role = "guest";
  app.state.joined = view([general, secret, other]);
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
  ["they are taken out of it", () => (app.state.joined = view([general, other]))],
  ["it is removed, and no other is left", () => (app.state.joined = view([general]))],
  ["the host stops sharing channels", () => (app.state.joined = view(null))],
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
    app.state.joined = view([general, other]);
    panel.choose("p", "c2");
    type("The plan");
    app.state.joined = view([general]);
    draw();
    await enter();
    expect(went()).toEqual([]);
    expect(asks()).toContain("plans is gone, or you’re not in it any more.");
  });

  it("renamed: they go to the same channel, and it is asked about by its new name once gone", async () => {
    type("Our secret");
    app.state.joined = view([general, { ...secret, name: "hiring" }]);
    draw();
    await enter();
    expect(went()).toEqual([["Our secret", "c1"]]);
    type("More");
    app.state.joined = view([general]);
    draw();
    expect(asks()).toContain("hiring is gone");
  });

  it("removed from the project, then let back in without the channel: they still wait", async () => {
    type("Our secret");
    app.state.joined = view([general], { removed: true });
    draw();
    expect(document.querySelector(".vc-send")).toBeNull();
    app.state.joined = view([general]);
    draw();
    await enter();
    expect(went()).toEqual([]);
    expect(box().value).toBe("Our secret");
  });

  it("back in the channel: they go there with nothing to choose", async () => {
    type("Our secret");
    app.state.joined = view([general]);
    draw();
    app.state.joined = view([general, secret]);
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
    app.state.joined = view([general]);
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
    app.state.joined = view([general]);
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
    app.state.joined = view([general]);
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
    app.state.joined = view([general]);
    draw();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(went()).toEqual([]);
    expect(box().value).toBe(words);
    expect(asks()).toContain("secret is gone");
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

  it("a channel the person chooses takes them, as before", async () => {
    type("Hello");
    panel.choose("p", "c2");
    await enter();
    expect(went()).toEqual([["Hello", "c2"]]);
  });
});

describe("the host's words", () => {
  beforeEach(async () => {
    app.state.role = "host";
    app.state.joined = null;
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
    document.body.append(panel.channelsPanel(p as never, [], new Set()));
    document.querySelector<HTMLButtonElement>(".channel-undo")!.click();
    await flush();
    await enter();
    expect(went()).toEqual([]);
    expect(asks()).toContain("secret is gone");
    pick("general");
    await enter();
    expect(went()).toEqual([["Our secret", "general"]]);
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
