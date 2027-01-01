// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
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
let notice: { el: HTMLElement; destroy(): void } | null = null;
let charge: unknown = { status: "ok", balance_units: 1 };

function body(text: string) {
  const el = document.createElement("div");
  el.innerHTML = `<p>${text}</p>`;
  return el;
}

/** Settings announcing an AI status change; Speak reads the status again. */
const statusChanged = () => document.dispatchEvent(new CustomEvent(AI_STATUS_EVENT));

const cmds = () => app.call.mock.calls.map(([cmd]) => cmd);
const spoken = () => app.call.mock.calls.filter(([cmd]) => cmd === "tts_speak").map(([, a]) => a as { id: string; text: string });
const finish = (id: string) => events.handlers.get("tts_done")?.({ payload: { id } });

/** Fresh modules, with `ai_status` answering `status`; no app-bar switch is mounted. */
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
  notice?.destroy();
  notice = (await import("./replyAudioNotice")).replyAudioNotice();
  document.body.append(notice.el);
  await (await import("./listenButton")).readStatus();
  await flush();
  return mod;
}

afterEach(() => {
  notice?.destroy();
  notice = null;
});

beforeEach(async () => {
  (await import("../speech/playback")).setSpeakMode(false);
  document.body.replaceChildren(); saved.clear(); status = ON;
  charge = { status: "ok", balance_units: 1 }; app.state.role = "host";
});

it("does not send the first new reply for synthesis when Speak starts with zero credits", async () => {
  status = { ...ON, active: false, balance_units: 0 };
  const { readNewReply } = await load(true);
  (await import("../speech/playback")).setSpeakMode(true);

  readNewReply("p:a@1", Date.now() + 1, "p:a#0", () => body("First reply."));
  await flush();

  expect(cmds()).not.toContain("tts_natural");
  expect(cmds()).not.toContain("tts_charge");
  expect(spoken()).toEqual([]);
});

it("reads a new reply if credits have been added since the cached zero balance", async () => {
  status = { ...ON, active: false, balance_units: 0 };
  const { readNewReply } = await load();
  const playback = await import("../speech/playback");
  playback.setSpeakMode(true);
  status = ON;

  readNewReply("p:a@1", Date.now() + 1, "p:a#0", () => body("First reply."));
  await flush();

  expect(spoken().map(({ text }) => text)).toEqual(["First reply."]);
  expect(cmds().filter((cmd) => cmd === "ai_status")).toHaveLength(2);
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

it("reads new replies in Speak by default, each charged once", async () => {
  const mod = await load(), playback = await import("../speech/playback");
  playback.setSpeakMode(true);
  mod.readNewReply("p:spoken", Date.now() + 1, "p:spoken#0", () => body("Speak back to me."));
  await flush();
  expect(spoken().map(s => s.text)).toEqual(["Speak back to me."]);
  expect(cmds().filter(cmd => cmd === "tts_charge")).toHaveLength(1);
  playback.setSpeakMode(false);
});

it.each([["the Mac voice", false], ["the Google voice", true]])("turned off in Settings, makes and charges no reply with %s", async (_voice, natural) => {
  const mod = await load(natural), playback = await import("../speech/playback");
  playback.setSpeakMode(true);
  playback.setSpokenReplies(false);
  mod.readNewReply("p:silent", Date.now() + 1, "p:silent#0", () => body("Arrives as text."));
  await flush();
  for (const cmd of ["tts_charge", "tts_natural", "tts_speak"]) expect(cmds()).not.toContain(cmd);
  playback.setSpeakMode(false);
});

it("turned off in Settings, stops the reply being read and the one waiting, and says nothing is paused", async () => {
  const mod = await load(), playback = await import("../speech/playback");
  playback.setSpeakMode(true);
  mod.readNewReply("p:first", Date.now() + 1, "p:first#0", () => body("First reply."));
  mod.readNewReply("p:second", Date.now() + 1, "p:second#0", () => body("Second reply."));
  await flush();
  const stops = cmds().filter(c => c === "tts_stop").length;
  playback.setSpokenReplies(false); await flush();
  expect(cmds().filter(c => c === "tts_stop")).toHaveLength(stops + 1);
  expect((await import("./listenButton")).shared().state.status).toBe("idle");
  // The composer rebuilt in Speak, as when a person comes back from Settings.
  playback.setSpeakMode(false); playback.setSpeakMode(true); await flush();
  expect(spoken().map(s => s.text)).toEqual(["First reply."]);
  expect(document.querySelector(".speak-refusal")).toBeNull();
  playback.setSpeakMode(false);
});

it("turned on again, reads only replies that finish from then on", async () => {
  const mod = await load(), playback = await import("../speech/playback");
  playback.setSpeakMode(true);
  playback.setSpokenReplies(false);
  const wait = () => new Promise(r => setTimeout(r, 5));
  await wait(); const missed = Date.now(); await wait();
  playback.setSpokenReplies(true);
  mod.readNewReply("p:missed", missed, "p:missed#0", () => body("Came while off."));
  mod.readNewReply("p:next", Date.now() + 1, "p:next#0", () => body("Came after."));
  await flush();
  expect(spoken().map(s => s.text)).toEqual(["Came after."]);
  playback.setSpeakMode(false);
});

it("turned on again, lifts a pause left by Escape and its notice", async () => {
  const mod = await load(), playback = await import("../speech/playback");
  playback.setSpeakMode(true);
  mod.readNewReply("p:first", Date.now() + 1, "p:first#0", () => body("First reply.")); await flush();
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); await flush();
  expect(document.querySelector(".speak-refusal")?.textContent).toContain("Speak paused.");
  playback.setSpokenReplies(false); await flush();
  expect(document.querySelector(".speak-refusal")).toBeNull();
  // Rebuilt in Speak while off, it doesn't say Speak is paused again.
  playback.setSpeakMode(false); playback.setSpeakMode(true); await flush();
  expect(document.querySelector(".speak-refusal")).toBeNull();
  playback.setSpokenReplies(true);
  mod.readNewReply("p:next", Date.now() + 1, "p:next#0", () => body("Next reply.")); await flush();
  expect(spoken().map(s => s.text)).toEqual(["First reply.", "Next reply."]);
  playback.setSpeakMode(false);
});

it("turned off, a failed Listen says nothing about new replies waiting", async () => {
  await load();
  const playback = await import("../speech/playback"), { shared } = await import("./listenButton");
  playback.setSpeakMode(true);
  playback.setSpokenReplies(false);
  void shared().play("p:listened#0", body("Listened to.")); await flush();
  events.handlers.get("tts_error")?.({ payload: { id: spoken()[0].id, message: "no audio output" } }); await flush();
  expect(shared().state.status).toBe("error");
  expect(document.querySelector(".speak-refusal")).toBeNull();
  playback.setSpeakMode(false);
});

it("reads nothing before Speak is on, even with a legacy saved preference", async () => {
  saved.clear(); saved.set("yoke.readAloud", "1"); document.body.replaceChildren(); status = ON;
  const mod = await load();
  mod.readNewReply("p:legacy", Date.now() + 1, "p:legacy#0", () => body("Legacy preference."));
  await flush();
  expect(cmds()).not.toContain("tts_charge");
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

it("keeps Escape blocked when the composer is rebuilt in Speak, until a person picks Speak", async () => {
  saved.clear(); document.body.replaceChildren(); status = ON; charge = { status: "ok", balance_units: 1 }; app.state.role = "host";
  const mod = await load(), playback = await import("../speech/playback");
  const before = {}, rebuilt = {};
  playback.setSpeakMode(true, before);
  mod.readNewReply("p:first", Date.now() + 1, "p:first#0", () => body("First reply.")); await flush();
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  // Opening or closing a popover destroys the composer and builds one that restores Speak.
  playback.setSpeakMode(false, before);
  playback.setSpeakMode(true, rebuilt);
  mod.readNewReply("p:second", Date.now() + 2, "p:second#0", () => body("Second reply.")); await flush();
  expect(spoken()).toHaveLength(1);
  expect(cmds().filter(c => c === "tts_charge")).toHaveLength(1);
  playback.speakPicked();
  mod.readNewReply("p:third", Date.now() + 3, "p:third#0", () => body("Third reply.")); await flush();
  expect(spoken().map(s => s.text)).toEqual(["First reply.", "Third reply."]);
  playback.setSpeakMode(false, rebuilt);
});

it("says Speak is paused after Escape or Stop, across a rebuild, until a person picks Speak", async () => {
  const held = "Speak paused. Select Speak to resume.";
  const shown = () => document.querySelector(".speak-refusal")?.textContent ?? "";
  const mod = await load(), playback = await import("../speech/playback");
  const before = {}, rebuilt = {};
  playback.setSpeakMode(true, before);
  mod.readNewReply("p:first", Date.now() + 1, "p:first#0", () => body("First reply.")); await flush();
  expect(shown()).not.toContain(held);
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); await flush();
  expect(shown()).toContain(held);
  statusChanged(); await flush();
  expect(shown()).toContain(held);
  playback.setSpeakMode(false, before);
  playback.setSpeakMode(true, rebuilt); await flush();
  expect(shown()).toContain(held);
  playback.speakPicked(); await flush();
  expect(shown()).not.toContain(held);

  (await import("../stopSignal")).stopped(); await flush();
  expect(shown()).toContain(held);
  // Closed, it stays closed when the composer is rebuilt; the hold itself stays on.
  [...document.querySelectorAll<HTMLButtonElement>(".speak-refusal button")].find(b => /dismiss|close/i.test(b.getAttribute("aria-label") ?? b.textContent ?? ""))!.click(); await flush();
  expect(shown()).not.toContain(held);
  playback.setSpeakMode(false, rebuilt);
  playback.setSpeakMode(true, rebuilt); await flush();
  expect(shown()).not.toContain(held);
  mod.readNewReply("p:held", Date.now() + 3, "p:held#0", () => body("Held reply.")); await flush();
  expect(spoken().map(x => x.text)).toEqual(["First reply."]);
  playback.speakPicked(); await flush();
  expect(shown()).not.toContain(held);
  playback.setSpeakMode(false, rebuilt);
});

it("says Speak is paused once, not again on a rebuild, and never as a person picks Speak", async () => {
  const held = "Speak paused. Select Speak to resume.";
  const said: string[] = [];
  const mod = await load(), playback = await import("../speech/playback");
  const live = () => document.querySelector('.visually-hidden[role="status"]');
  // Each write to the live region: a repeated announcement gains a trailing space, so it counts.
  let last = "";
  const watcher = new MutationObserver(() => { const t = live()?.textContent ?? ""; if (t && t !== last) said.push(t.trim()); last = t; });
  watcher.observe(document.body, { subtree: true, childList: true, characterData: true });
  const before = {}, rebuilt = {};
  playback.setSpeakMode(true, before);
  mod.readNewReply("p:first", Date.now() + 1, "p:first#0", () => body("First reply.")); await flush();
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); await flush();
  playback.setSpeakMode(false, before);
  playback.setSpeakMode(true, rebuilt); await flush();
  expect(said.filter(t => t === held)).toHaveLength(1);
  // A person picks Speak: the composer turns Speak off and on, then reports the pick, in one click.
  playback.setSpeakMode(false, rebuilt);
  playback.setSpeakMode(true, rebuilt);
  playback.speakPicked(); await flush();
  expect(said.filter(t => t === held)).toHaveLength(1);
  expect(document.querySelector(".speak-refusal")?.textContent ?? "").not.toContain(held);
  watcher.disconnect();
  playback.setSpeakMode(false, rebuilt);
});

it("says nothing is paused when Stop also turns Speak off", async () => {
  const mod = await load(), playback = await import("../speech/playback"), stop = await import("../stopSignal");
  const live = () => document.querySelector('.visually-hidden[role="status"]')?.textContent ?? "";
  playback.setSpeakMode(true);
  mod.readNewReply("p:first", Date.now() + 1, "p:first#0", () => body("First reply.")); await flush();
  // The composer, built after Speak's own listener, sets Send on Stop.
  stop.onStop(() => playback.setSpeakMode(false));
  stop.stopped(); await flush();
  expect(live()).not.toContain("Speak paused");
  expect(document.querySelector(".speak-refusal")).toBeNull();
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

it.each([
  ["AI Enabled is off", { ...ON, enabled: false, active: false }],
  ["no credits left", { ...ON, active: false, balance_units: 0 }],
])("shows a visible Speak refusal for %s without the app-bar control", async (words, refused) => {
  saved.clear(); document.body.replaceChildren(); status = ON; app.state.role = "host";
  const mod = await load();
  document.getElementById("root")?.replaceChildren();
  (await import("../speech/playback")).setSpeakMode(true);
  status = refused; statusChanged(); await flush();
  mod.readNewReply("p:refused", Date.now() + 1, "p:refused#0", () => body("New reply."));
  await flush();
  expect(document.querySelector(".speak-refusal")?.textContent).toContain(words);
  expect(spoken()).toEqual([]);
  expect(cmds()).not.toContain("tts_charge");
});

it("queues only new visible replies, once, without interrupting the current reply", async () => {
  const mod = await load(); (await import("../speech/playback")).setSpeakMode(true);
  mod.readNewReply("p:old", 1, "old", () => body("Old reply."));
  for (const id of ["first", "second", "second"]) mod.readNewReply(`p:${id}`, Date.now() + 1, id, () => body(id));
  await flush(); expect(spoken().map(x => x.text)).toEqual(["first"]);
  finish(spoken()[0].id); await flush();
  expect(spoken().map(x => x.text)).toEqual(["first", "second"]);
  finish(spoken()[1].id); await flush(); expect(spoken()).toHaveLength(2);
});

it.each(["hidden", "project"])("drops queued replies on a %s route change", async route => {
  const mod = await load(); (await import("../speech/playback")).setSpeakMode(true);
  for (const id of ["first", "second"]) mod.readNewReply(`p:${id}`, Date.now() + 1, id, () => body(id));
  await flush();
  if (route === "hidden") mod.chatHidden(); else mod.chatShown("other", false);
  finish(spoken()[0].id); await flush(); expect(spoken()).toHaveLength(1);
});

it("global Stop blocks new replies until Speak is selected again", async () => {
  const mod = await load(), playback = await import("../speech/playback"); playback.setSpeakMode(true);
  (await import("../stopSignal")).stopped();
  mod.readNewReply("p:blocked", Date.now() + 1, "blocked", () => body("Blocked.")); await flush();
  expect(spoken()).toHaveLength(0);
  playback.setSpeakMode(false); playback.setSpeakMode(true); playback.speakPicked();
  mod.readNewReply("p:resumed", Date.now() + 2, "resumed", () => body("Resumed.")); await flush();
  expect(spoken().map(x => x.text)).toEqual(["Resumed."]);
});

it("a status read begun before a charge refusal doesn't resume Speak; a later healthy read does", async () => {
  const mod = await load(), playback = await import("../speech/playback"), { readStatus } = await import("./listenButton");
  playback.setSpeakMode(true);
  const charges = () => cmds().filter(c => c === "tts_charge").length;
  let answer!: () => void;
  status = new Promise(resolve => { answer = () => resolve(ON); });
  const stale = readStatus(true);

  charge = { status: "no_credits" };
  mod.readNewReply("p:first", Date.now() + 1, "first", () => body("First.")); await flush();
  expect(charges()).toBe(1);
  expect(document.querySelector(".speak-refusal")?.textContent).toContain("no credits left");

  // The read answers healthy only now, but it began before the server refused the charge.
  answer(); await stale; await flush();
  mod.readNewReply("p:second", Date.now() + 2, "second", () => body("Second.")); await flush();
  expect(charges()).toBe(1);
  expect(document.querySelector(".speak-refusal")?.textContent).toContain("no credits left");

  // Credits added: a read begun after the refusal lets the next reply play, which clears the
  // notice; the refused reply is never read again.
  status = ON; charge = { status: "ok", balance_units: 1 }; statusChanged(); await flush();
  mod.readNewReply("p:third", Date.now() + 3, "third", () => body("Third.")); await flush();
  expect(spoken().map(x => x.text)).toEqual(["Third."]);
  expect(document.querySelector(".speak-refusal")).toBeNull();

  // An explicit Stop still holds through a healthy read.
  (await import("../stopSignal")).stopped(); await flush();
  statusChanged(); await flush();
  mod.readNewReply("p:fourth", Date.now() + 4, "fourth", () => body("Fourth.")); await flush();
  expect(spoken().map(x => x.text)).toEqual(["Third."]);
  playback.setSpeakMode(false);
});

it("never reads a guest's replies automatically", async () => {
  const mod = await load(); app.state.role = "guest"; (await import("../speech/playback")).setSpeakMode(true);
  mod.readNewReply("p:guest", Date.now() + 1, "guest", () => body("Guest.")); await flush();
  expect(cmds()).not.toContain("tts_charge"); expect(spoken()).toHaveLength(0);
});

it("on a Mac that hosts, reads its own project's replies and not those in one it joined", async () => {
  Object.assign(app.state, { joined: [{ room: "p" }] });
  try {
    const mod = await load(); (await import("../speech/playback")).setSpeakMode(true);
    mod.readNewReply("p:theirs", Date.now() + 1, "theirs", () => body("Theirs.")); await flush();
    // Nor does it say why it can't, which is about this Mac's credits.
    status = { ...ON, active: false, balance_units: 0 }; statusChanged(); await flush();
    expect(document.querySelector(".speak-refusal")).toBeNull();
    expect(cmds()).not.toContain("tts_charge");
    mod.chatHidden();
    statusChanged(); await flush();
    expect(document.querySelector(".speak-refusal")).toBeNull();
    status = ON; statusChanged(); await flush();
    mod.chatShown("own", false); mod.chatShown("own", true);
    mod.readNewReply("own:reply", Date.now() + 1, "reply", () => body("Ours.")); await flush();
    expect(spoken().map((x) => x.text)).toEqual(["Ours."]);
  } finally {
    Object.assign(app.state, { joined: [] });
  }
});

it("shows the player's charge refusal visibly without repeating its announcement", async () => {
  const mod = await load(); (await import("../speech/playback")).setSpeakMode(true); charge = { status: "no_credits" };
  mod.readNewReply("p:refused", Date.now() + 1, "refused", () => body("Refused.")); await flush();
  expect(document.querySelector(".speak-refusal")?.textContent).toContain("no credits left");
  expect(document.querySelector('.visually-hidden[role="status"]')?.textContent).toContain("no credits left");
  expect(document.querySelector(".speak-refusal")?.getAttribute("role")).toBe("region");
});

it.each([
  ["AI Enabled is off", { ...ON, enabled: false, active: false }],
  ["no credits left", { ...ON, active: false, balance_units: 0 }],
])("keeps %s visible after five seconds with an Open Settings action", async (words, refused) => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    await load(); (await import("../speech/playback")).setSpeakMode(true);
    status = refused; statusChanged(); await flush();
    await vi.advanceTimersByTimeAsync(5000);
    const notice = document.querySelector(".speak-refusal")!;
    expect(notice?.textContent).toContain(words);
    const open = [...notice.querySelectorAll("button")].find(b => b.textContent === "Open Settings");
    expect(open).toBeDefined(); open!.click();
    expect(app.setMode).toHaveBeenCalledWith({ kind: "settings" });
    expect(notice.isConnected).toBe(false);
  } finally { vi.useRealTimers(); }
});

it("stops charging queued replies when the audio output fails, until a Listen plays", async () => {
  const mod = await load(); (await import("../speech/playback")).setSpeakMode(true);
  const charges = () => cmds().filter(c => c === "tts_charge").length;
  mod.readNewReply("p:a", Date.now() + 1, "a", () => body("First reply."));
  mod.readNewReply("p:b", Date.now() + 2, "b", () => body("Second reply.")); await flush();
  expect(spoken().map(x => x.text)).toEqual(["First reply."]);
  events.handlers.get("tts_error")?.({ payload: { id: spoken()[0].id, message: "no audio output" } }); await flush();
  expect(charges()).toBe(1);
  expect(spoken()).toHaveLength(1);
  expect(document.querySelector(".speak-refusal")?.textContent).toContain("Last playback attempt: Couldn't read this reply aloud. New replies wait until Listen plays one or you select Speak.");
  mod.readNewReply("p:c", Date.now() + 3, "c", () => body("Third reply.")); await flush();
  expect(charges()).toBe(1);
  // A Listen that fails too proves nothing: the Mac voice says "playing" before any sound.
  const { shared } = await import("./listenButton");
  await shared().play("manual", body("Manual Listen.")); await flush();
  events.handlers.get("tts_error")?.({ payload: { id: spoken().at(-1)!.id, message: "no audio output" } }); await flush();
  mod.readNewReply("p:d", Date.now() + 4, "d", () => body("Fourth reply.")); await flush();
  expect(charges()).toBe(2);
  expect(document.querySelector(".speak-refusal")).not.toBeNull();
  // A Listen that speaks a word shows the output works again: new replies are read once more.
  await shared().play("manual", body("Manual Listen again.")); await flush();
  expect(document.querySelector(".speak-refusal")).not.toBeNull();
  events.handlers.get("tts_word")?.({ payload: { id: spoken().at(-1)!.id, start: 0, len: 6 } }); await flush();
  expect(document.querySelector(".speak-refusal")).toBeNull();
  finish(spoken().at(-1)!.id); await flush();
  mod.readNewReply("p:e", Date.now() + 5, "e", () => body("Fifth reply.")); await flush();
  expect(spoken().map(x => x.text)).toEqual(["First reply.", "Manual Listen.", "Manual Listen again.", "Fifth reply."]);
});

it("a failed manual Listen also pauses Speak: the reply queued behind it is not charged", async () => {
  const mod = await load(); (await import("../speech/playback")).setSpeakMode(true);
  const charges = () => cmds().filter(c => c === "tts_charge").length;
  const { shared } = await import("./listenButton");
  await shared().play("manual", body("Manual Listen.")); await flush();
  mod.readNewReply("p:a", Date.now() + 1, "a", () => body("Queued reply.")); await flush();
  expect(charges()).toBe(1);
  events.handlers.get("tts_error")?.({ payload: { id: spoken()[0].id, message: "no audio output" } }); await flush();
  expect(charges()).toBe(1);
  expect(spoken().map(x => x.text)).toEqual(["Manual Listen."]);
  expect(document.querySelector(".speak-refusal")?.textContent).toContain("New replies wait until Listen plays one or you select Speak.");
});

it("keeps the pause and its notice after a failed reply when the composer is rebuilt, until a person selects Speak", async () => {
  const mod = await load(), playback = await import("../speech/playback");
  playback.setSpeakMode(true);
  const charges = () => cmds().filter(c => c === "tts_charge").length;
  const shown = () => document.querySelector(".speak-refusal")?.textContent ?? null;
  mod.readNewReply("p:a", Date.now() + 1, "a", () => body("First reply.")); await flush();
  events.handlers.get("tts_error")?.({ payload: { id: spoken()[0].id, message: "no audio output" } }); await flush();
  playback.setSpeakMode(false); playback.setSpeakMode(true); await flush();
  expect(shown()).toContain("New replies wait until Listen plays one or you select Speak.");
  mod.readNewReply("p:b", Date.now() + 2, "b", () => body("After the rebuild.")); await flush();
  expect(charges()).toBe(1);
  playback.speakPicked(); await flush();
  expect(shown()).toBeNull();
  mod.readNewReply("p:c", Date.now() + 3, "c", () => body("After selecting Speak.")); await flush();
  expect(spoken().map(x => x.text)).toEqual(["First reply.", "After selecting Speak."]);
});

it("pauses Speak for an audio failure that comes while the window is unfocused", async () => {
  const mod = await load(), playback = await import("../speech/playback");
  let eligible = true;
  const source = {}, policy = { eligible: () => eligible, prepare: async () => true, release: () => {} };
  playback.setSpeakPolicy(source, policy); playback.setSpeakMode(true, source);
  const charges = () => cmds().filter(c => c === "tts_charge").length;
  mod.readNewReply("p:a", Date.now() + 1, "a", () => body("First reply.")); await flush();
  expect(charges()).toBe(1);
  eligible = false; playback.setSpeakPolicy(source, policy);
  events.handlers.get("tts_error")?.({ payload: { id: spoken()[0].id, message: "no audio output" } }); await flush();
  eligible = true; playback.setSpeakPolicy(source, policy);
  mod.readNewReply("p:b", Date.now() + 2, "b", () => body("After refocus.")); await flush();
  expect(charges()).toBe(1);
  expect(document.querySelector(".speak-refusal")?.textContent).toContain("New replies wait until Listen plays one or you select Speak.");
  playback.setSpeakMode(false, source);
});

it("starts an already queued automatic reply after Escape ends a manual Listen", async () => {
  const mod = await load(); (await import("../speech/playback")).setSpeakMode(true);
  const { shared } = await import("./listenButton");
  await shared().play("manual", body("Manual."));
  mod.readNewReply("p:queued", Date.now() + 1, "queued", () => body("Queued automatic reply.")); await flush();
  expect(spoken()).toHaveLength(1);
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); await flush();
  expect(spoken().map(x => x.text)).toEqual(["Manual.", "Queued automatic reply."]);
});

it("dismisses a refusal explicitly and clears a status notice after recovery", async () => {
  await load(); (await import("../speech/playback")).setSpeakMode(true);
  const refuse = async () => { status = { ...ON, active: false, balance_units: 0 }; statusChanged(); await flush(); };
  await refuse();
  const dismiss = [...document.querySelectorAll<HTMLButtonElement>(".speak-refusal button")].find(b => b.textContent === "Dismiss");
  expect(dismiss).toBeDefined(); dismiss!.click();
  expect(document.querySelector(".speak-refusal")).toBeNull();
  status = ON; statusChanged(); await flush();
  await refuse(); expect(document.querySelector(".speak-refusal")).not.toBeNull();
  status = ON; statusChanged(); await flush();
  expect(document.querySelector(".speak-refusal")).toBeNull();
});

it("keeps a charge refusal historical until a new playback clears it", async () => {
  const mod = await load(); (await import("../speech/playback")).setSpeakMode(true); charge = { status: "no_credits" };
  mod.readNewReply("p:refused", Date.now() + 1, "refused", () => body("Refused.")); await flush();
  status = ON; statusChanged(); await flush();
  const notice = document.querySelector(".speak-refusal")!;
  expect(notice.textContent).toContain("Last playback attempt:");
  expect([...notice.querySelectorAll("button")].some(b => b.textContent === "Open Settings")).toBe(true);
  charge = { status: "ok", balance_units: 1 };
  mod.readNewReply("p:recovered", Date.now() + 2, "recovered", () => body("Recovered.")); await flush();
  expect(spoken().map(x => x.text)).toEqual(["Recovered."]);
  expect(document.querySelector(".speak-refusal")).toBeNull();
});

it("keeps history while manual Listen charges and clears it when that playback starts", async () => {
  const mod = await load(); (await import("../speech/playback")).setSpeakMode(true); charge = { status: "no_credits" };
  mod.readNewReply("p:refused", Date.now() + 1, "refused", () => body("Refused.")); await flush();
  let authorize!: (value: unknown) => void;
  charge = new Promise(resolve => { authorize = resolve; });
  const { shared } = await import("./listenButton");
  const playing = shared().play("manual", body("Manual Listen.")); await flush();
  expect(shared().state.status).toBe("charging");
  expect(document.querySelector(".speak-refusal")).not.toBeNull();
  authorize({ status: "ok", balance_units: 1 }); await playing; await flush();
  expect(shared().state.status).toBe("playing");
  expect(document.querySelector(".speak-refusal")).toBeNull();
});

it("loads the saved voice and speed before Speak reads its first paragraph", async () => {
  const mod = await load();
  const { readAloudVoice } = await import("../voices");
  (await import("../speech/playback")).setSpeakMode(true);
  const answer = app.call.getMockImplementation()!;
  app.call.mockImplementation(async (cmd: string) => {
    // The saved preference arrives after the charge, so playback must wait for it.
    if (cmd === "voices_get") return new Promise(r => setTimeout(r, 30)).then(() => ({ voices: { system: { default: "dan", agents: {} } }, speed: { default: 1.5, agents: {} } }));
    if (cmd === "tts_voices") return [{ id: "dan", name: "Daniel", language: "en-GB", quality: "default", gender: "male" }];
    return answer(cmd);
  });
  mod.readNewReply("p:voice", Date.now() + 1, "voice", () => body("First paragraph."), readAloudVoice);
  await vi.waitFor(() => expect(spoken()).toHaveLength(1));
  expect(spoken()[0]).toMatchObject({ voice: "dan", rate: 1.5 });
});

it("meters an unknown balance returned by the native offline status", async () => {
  status = { ...ON, active: false, balance_units: 0 };
  const mod = await load();
  (await import("../speech/playback")).setSpeakMode(true);
  status = { ...ON, active: false, balance_units: null, problem: "offline" };
  mod.readNewReply("p:offline", Date.now() + 1, "offline", () => body("Still authorize this reply."));
  await flush();
  expect(cmds()).toContain("tts_charge");
  expect(spoken().map(x => x.text)).toEqual(["Still authorize this reply."]);
  expect(document.querySelector(".speak-refusal")?.textContent ?? "").not.toContain("no credits");
});

it("removes a queued reply when manual Listen starts charging it", async () => {
  const mod = await load();
  (await import("../speech/playback")).setSpeakMode(true);
  for (const id of ["first", "second", "third"]) mod.readNewReply(`p:${id}`, Date.now() + 1, id, () => body(id));
  await flush();
  await (await import("./listenButton")).shared().play("second", body("second"));
  await flush();
  finish(spoken().at(-1)!.id); await flush();
  expect(spoken().map(x => x.text)).toEqual(["first", "second", "third"]);
  expect(cmds().filter(x => x === "tts_charge")).toHaveLength(3);
});

it("redacts credentials in automatic Mac speech", async () => {
  const mod = await load();
  (await import("../speech/playback")).setSpeakMode(true);
  const fake = "ghp_" + "SYNTHETIC_TOKEN_ONLY_".repeat(3);
  const original = body(`Before ${fake} and after.`);
  mod.readNewReply("p:secret", Date.now() + 1, "secret", () => original);
  await flush();
  expect(spoken()).toHaveLength(1);
  expect(spoken()[0].text).not.toMatch(/ghp_|SYNTHETIC|TOKEN_ONLY/);
  expect(spoken()[0].text).toHaveLength(original.textContent!.length);
  expect(original.textContent).toContain(fake);
});

it("cancels owned automatic authorization when its composer loses eligibility", async () => {
  const mod = await load(), playback = await import("../speech/playback");
  let eligible = true, release!: (r: unknown) => void;
  charge = new Promise(resolve => { release = resolve; });
  const source = {};
  playback.setSpeakPolicy(source, { eligible: () => eligible, prepare: async () => true, release: () => {} });
  playback.setSpeakMode(true, source);
  mod.readNewReply("p:pending", Date.now() + 1, "pending", () => body("Private pending reply."));
  await flush(); expect(cmds()).toContain("tts_charge");
  eligible = false; playback.setSpeakPolicy(source, { eligible: () => eligible, prepare: async () => true, release: () => {} });
  release({ status: "ok", balance_units: 1 }); await flush();
  expect(spoken()).toEqual([]);
  playback.setSpeakMode(false, source);
});

it("keeps Escape blocked across focus loss and recovery without reselecting Speak", async () => {
  const mod = await load(), playback = await import("../speech/playback");
  let eligible = true;
  const source = {}, policy = { eligible: () => eligible, prepare: async () => true, release: () => {} };
  playback.setSpeakPolicy(source, policy); playback.setSpeakMode(true, source);
  mod.readNewReply("p:before", Date.now() + 1, "before", () => body("Before Escape.")); await flush();
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  eligible = false; playback.setSpeakPolicy(source, policy);
  eligible = true; playback.setSpeakPolicy(source, policy);
  mod.readNewReply("p:after", Date.now() + 2, "after", () => body("After refocus.")); await flush();
  expect(spoken()).toHaveLength(1);
  playback.setSpeakMode(false, source);
});

it("keeps historical refusal visible while Natural authorization is pending", async () => {
  const mod = await load(true), playback = await import("../speech/playback");
  playback.setSpeakMode(true);
  mod.readNewReply("p:first", Date.now() + 1, "first", () => body("First refused attempt."));
  await flush();
  expect(document.querySelector(".speak-refusal")?.textContent).toContain("Last playback attempt:");
  const original = app.call.getMockImplementation()!;
  let release!: (r: unknown) => void;
  app.call.mockImplementation(cmd => cmd === "tts_natural" ? new Promise(resolve => { release = resolve; }) : original(cmd));
  const { shared } = await import("./listenButton");
  await shared().play("manual", body("Second attempt.")); await flush();
  expect(shared().state.status).toBe("charging");
  expect(document.querySelector(".speak-refusal")?.textContent).toContain("Last playback attempt:");
  release({ status: "no_credits" }); await flush();
  expect(document.querySelector(".speak-refusal")?.textContent).toContain("Last playback attempt:");
});

it("rechecks a cached zero on a later reply after the first zero refusal", async () => {
  status = { ...ON, active: false, balance_units: 0 };
  const mod = await load();
  (await import("../speech/playback")).setSpeakMode(true);
  mod.readNewReply("p:empty", Date.now() + 1, "empty", () => body("No credits yet.")); await flush();
  expect(spoken()).toEqual([]);
  status = ON;
  mod.readNewReply("p:refilled", Date.now() + 2, "refilled", () => body("Credits arrived.")); await flush();
  expect(spoken().map(x => x.text)).toEqual(["Credits arrived."]);
});

it("cancels its own pending playback even if another Speak composer remains eligible", async () => {
  const mod = await load(), playback = await import("../speech/playback");
  let own = true, release!: (r: unknown) => void;
  charge = new Promise(resolve => { release = resolve; });
  const first = {}, second = {};
  const policy = { eligible: () => own, prepare: async () => true, release: () => {} };
  playback.setSpeakPolicy(first, policy); playback.setSpeakMode(true, first);
  playback.setSpeakPolicy(second, { eligible: () => true, prepare: async () => true, release: () => {} }); playback.setSpeakMode(true, second);
  mod.readNewReply("p:owned", Date.now() + 1, "owned", () => body("Owned private reply.")); await flush();
  own = false; playback.setSpeakPolicy(first, policy);
  release({ status: "ok", balance_units: 1 }); await flush();
  expect(spoken()).toEqual([]);
  playback.setSpeakMode(false, first); playback.setSpeakMode(false, second);
});

it("drops failed preparation and continues with the next queued reply", async () => {
  const mod = await load(), playback = await import("../speech/playback"), source = {};
  let attempts = 0;
  playback.setSpeakPolicy(source, { eligible: () => true, prepare: async () => ++attempts > 1, release: () => {} });
  playback.setSpeakMode(true, source);
  for (const id of ["failed", "next"]) mod.readNewReply(`p:${id}`, Date.now() + 1, id, () => body(id));
  await flush();
  expect(spoken().map(x => x.text)).toEqual(["next"]);
  playback.setSpeakMode(false, source);
});
