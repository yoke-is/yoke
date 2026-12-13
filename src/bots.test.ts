import { describe, expect, it } from "vitest";
import {
  GIVE_UP_AFTER_MS,
  POLL_EVERY_MS,
  botSuggestions,
  eventLine,
  routeBot,
  runBotExchange,
  senderName,
  type BotEvent,
  type BotSettings,
} from "./bots";

const none: BotSettings = { aliases: {}, plow_home: null };
const grok: BotSettings = { aliases: { grok: "cht_abc" }, plow_home: null };

describe("routeBot", () => {
  it("routes a configured alias with the rest as the body", () => {
    expect(routeBot("@grok what's new?", grok)).toEqual({ kind: "bot", alias: "grok", body: "what's new?" });
    expect(routeBot("  @Grok   hi", grok)).toEqual({ kind: "bot", alias: "grok", body: "hi" });
  });

  it("points an unconfigured @grok at Settings instead of failing silently", () => {
    expect(routeBot("@grok hi", none)).toEqual({ kind: "setup", alias: "grok" });
    expect(routeBot("@grok4 hi", none)).toEqual({ kind: "setup", alias: "grok4" });
  });

  it("never mistakes an object's built-in names for configured aliases", () => {
    expect(routeBot("@constructor hi", grok)).toBeNull();
    expect(routeBot("@__proto__ hi", grok)).toBeNull();
    expect(routeBot("@toString hi", grok)).toBeNull();
  });

  it("leaves other text and other mentions to the kitchen router", () => {
    expect(routeBot("hello @grok", grok)).toBeNull();
    expect(routeBot("@AP hello", grok)).toBeNull();
    expect(routeBot("@grokky", none)).toEqual({ kind: "setup", alias: "grokky" });
    expect(routeBot("plain", grok)).toBeNull();
  });
});

describe("botSuggestions", () => {
  it("offers Add agent when Grok isn't configured", () => {
    expect(botSuggestions("gr", none)).toEqual([{ kind: "setup", label: "Add Grok with Add agent" }]);
    expect(botSuggestions("", none)).toEqual([{ kind: "setup", label: "Add Grok with Add agent" }]);
    expect(botSuggestions("ap", none)).toEqual([]);
  });

  it("offers configured aliases", () => {
    expect(botSuggestions("g", grok)).toEqual([{ kind: "alias", alias: "grok", label: "@grok · Plow chat", insert: "@grok ", detail: "Plow chat" }]);
    const viaXai: BotSettings = { aliases: { grok: "xai" }, plow_home: null };
    expect(botSuggestions("g", viaXai)).toEqual([{ kind: "alias", alias: "grok", label: "@grok · Grok", insert: "@grok ", detail: "Grok" }]);
  });
});

describe("senderName", () => {
  it("handles Plow's sender shapes", () => {
    expect(senderName({ display_name: "Grok" }, "@grok")).toBe("Grok");
    expect(senderName("Grok bot", "@grok")).toBe("Grok bot");
    expect(senderName(null, "@grok")).toBe("@grok");
    expect(senderName({ handle: "+1555" }, "@grok")).toBe("+1555");
  });
});

/** A fake backend and clock: each sleep advances time. */
function rig(responses: { send?: () => unknown; polls: (() => unknown)[] }) {
  let t = 0;
  const calls: [string, Record<string, unknown>][] = [];
  let poll = 0;
  const events: BotEvent[] = [];
  const deps = {
    now: () => t,
    sleep: async (ms: number) => {
      t += ms;
    },
    call: async <T>(cmd: string, args: Record<string, unknown>): Promise<T> => {
      calls.push([cmd, args]);
      if (cmd === "bot_send") return (responses.send ?? (() => ({ chat: "cht_abc", baseline: "msg_2", sent_uid: "msg_3", outcome_unknown: false })))() as T;
      const f = responses.polls[Math.min(poll++, responses.polls.length - 1)];
      return f() as T;
    },
  };
  return { deps, calls, events, emit: (e: BotEvent) => events.push(e) };
}

const reply = (uid: string, body: string) => ({ uid, body, sender: { display_name: "Grok" }, created_at: null });

describe("runBotExchange", () => {
  it("sends, then shows each reply once, polling from our message, then the baseline", async () => {
    const r = rig({
      polls: [
        () => [],
        () => [reply("m4", "Hi!")],
        () => [reply("m4", "Hi!"), reply("m5", "More.")],
      ],
    });
    await runBotExchange("grok", "hello", r.deps, r.emit, () => r.calls.length >= 5);
    expect(r.calls[0]).toEqual(["bot_send", { alias: "grok", text: "hello" }]);
    expect(r.calls[1]).toEqual(["bot_poll", { alias: "grok", after: ["msg_3", "msg_2"] }]);
    const replies = r.events.filter((e) => e.kind === "reply").map((e) => (e.kind === "reply" ? [e.from, e.message.body] : null));
    expect(replies).toEqual([
      ["Grok", "Hi!"],
      ["Grok", "More."],
    ]);
  });

  it("says when nothing comes back, then gives up after ten minutes", async () => {
    const r = rig({ polls: [() => []] });
    await runBotExchange("grok", "hello", r.deps, r.emit);
    const kinds = r.events.map((e) => e.kind);
    expect(kinds).toEqual(["sent", "quiet", "gave_up"]);
    expect(eventLine(r.events[2])).toMatch(/Plow may not be returning/);
    expect(r.calls.length).toBe(1 + GIVE_UP_AFTER_MS / POLL_EVERY_MS);
  });

  it("reports a not-configured error without polling", async () => {
    const r = rig({
      send: () => {
        throw { kind: "invalid", message: "Plow isn't set up on this Mac: this machine has no Plow agent credential" };
      },
      polls: [],
    });
    await runBotExchange("grok", "hello", r.deps, r.emit);
    expect(r.events).toHaveLength(1);
    const e = r.events[0];
    expect(e.kind === "error" && e.notConfigured).toBe(true);
    expect(eventLine(e)).toMatch(/Check Settings/);
    expect(r.calls).toHaveLength(1);
  });

  it("says when Plow lost the send", async () => {
    const r = rig({ send: () => ({ chat: "cht_abc", baseline: null, sent_uid: null, outcome_unknown: true }), polls: [() => []] });
    await runBotExchange("grok", "hello", r.deps, r.emit, () => r.calls.length > 1);
    expect(eventLine(r.events[0])).toMatch(/may not have gone/);
  });

  it("reports a repeated poll error once", async () => {
    let n = 0;
    const r = rig({
      polls: [
        () => {
          throw { kind: "failed", message: "plow plow_unreachable: down" };
        },
      ],
    });
    await runBotExchange("grok", "hello", r.deps, r.emit, () => ++n > 6);
    expect(r.events.filter((e) => e.kind === "error")).toHaveLength(1);
  });
});
