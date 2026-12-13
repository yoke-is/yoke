import { describe, expect, it } from "vitest";
import { botVia, CONTEXT_BYTES, CONTEXT_TURNS, grokMessages, isGrok, runGrokExchange } from "./grok";
import { HOST, type Turn } from "./thread";
import type { BotEvent } from "./bots";

const turn = (over: Partial<Turn>): Turn => ({ id: "t", at: 1, text: "", to: "p", label: "@AP", replies: [], answered: true, author: HOST, ...over });

describe("isGrok", () => {
  it("is true only for an alias that points at xAI", () => {
    const s = { aliases: { grok: "xai", plowgrok: "cht_abc" }, plow_home: null };
    expect([isGrok(s, "grok"), isGrok(s, "plowgrok"), isGrok(s, "nope"), isGrok(s, "constructor")]).toEqual([true, false, false, false]);
  });
});

describe("botVia", () => {
  it("credits xAI for a Grok agent's replies and Plow for a chat's", () => {
    const s = { aliases: { grok: "xai", other: "cht_abc" }, plow_home: null };
    expect([botVia(s, "grok"), botVia(s, "other")]).toEqual(["via xAI", "via Plow"]);
  });
});

describe("grokMessages", () => {
  it("sends the thread's recent turns, Grok's own answers as its turns, then the question", () => {
    const earlier = [
      turn({ text: "plan the launch", replies: [{ at: 2, text: "Filed yoke-1.", isFinal: true }] }),
      turn({ text: "@grok what do you think?", label: "@grok", bot: "grok", to: "", replies: [{ at: 3, text: "Ship Tuesday.", isFinal: true, from: "Grok" }, { at: 4, text: "Sent to @grok.", isFinal: true, note: true }] }),
      turn({ text: "@codexbot review", label: "@codexbot", bot: "codexbot", to: "", replies: [{ at: 5, text: "LGTM", isFinal: true, from: "Codex" }] }),
      turn({ posted: true, text: "", label: "", replies: [{ at: 6, text: "Build is green.", isFinal: true }] }),
      // Yoke's markers are for Yoke, not for Grok.
      turn({ posted: true, text: "", label: "", replies: [{ at: 7, text: "<!-- yoke:needs-answer -->\nShip it?", isFinal: true }] }),
    ];
    const m = grokMessages(earlier, "grok", "and the risks?", "Yoke");
    expect(m[0].role).toBe("system");
    expect(m[0].content).toContain('@grok to their Yoke project "Yoke"');
    expect(m.slice(1)).toEqual([
      { role: "user", content: "[User to @AP] plan the launch" },
      { role: "user", content: "[@AP] Filed yoke-1." },
      { role: "user", content: "[User to @grok] @grok what do you think?" },
      { role: "assistant", content: "Ship Tuesday." },
      { role: "user", content: "[User to @codexbot] @codexbot review" },
      { role: "user", content: "[Codex] LGTM" },
      { role: "user", content: "[Concierge] Build is green." },
      { role: "user", content: "[Concierge] Ship it?" },
      { role: "user", content: "and the risks?" },
    ]);
  });

  it("keeps only the latest turns, dropping the oldest past the size cap", () => {
    const many = Array.from({ length: CONTEXT_TURNS + 5 }, (_, i) => turn({ id: `t${i}`, text: `m${i}` }));
    const m = grokMessages(many, "grok", "q", "P");
    expect(m.length).toBe(CONTEXT_TURNS + 2);
    expect(m[1].content).toBe(`[User to @AP] m5`);
    const big = Array.from({ length: 10 }, (_, i) => turn({ id: `b${i}`, text: `${i}`.padEnd(3_900, "x") }));
    const sized = grokMessages(big, "grok", "q", "P");
    const ctx = sized.slice(1, -1);
    expect(ctx.reduce((n, x) => n + x.content.length, 0)).toBeLessThanOrEqual(CONTEXT_BYTES);
    expect(ctx[ctx.length - 1].content).toContain("[User to @AP] 9");
    // Counted in bytes: 2,000 three-byte characters a turn is 6 KB, so only 3 fit.
    const wide = Array.from({ length: 6 }, (_, i) => turn({ id: `w${i}`, text: "界".repeat(2_000) }));
    const ctxWide = grokMessages(wide, "grok", "q", "P").slice(1, -1);
    expect(ctxWide.length).toBe(3);
  });
});

describe("runGrokExchange", () => {
  it("emits Grok's answer as a reply from Grok", async () => {
    const calls: [string, Record<string, unknown>][] = [];
    const events: BotEvent[] = [];
    const call = async <T,>(cmd: string, args: Record<string, unknown>) => (calls.push([cmd, args]), { text: "Hi.", model: "grok-4.7" } as T);
    await runGrokExchange("grok", [{ role: "user", content: "hello" }], { call }, (e) => events.push(e));
    expect(calls).toEqual([["grok_ask", { messages: [{ role: "user", content: "hello" }] }]]);
    expect(events).toEqual([{ kind: "reply", alias: "grok", message: { uid: "grok-grok", body: "Hi.", sender: "Grok", created_at: null }, from: "Grok" }]);
  });

  it("emits xAI's own words when the call fails", async () => {
    const events: BotEvent[] = [];
    const call = async () => {
      throw { kind: "invalid", message: "xAI didn't accept the API key (401). Make a new one at console.x.ai" };
    };
    await runGrokExchange("grok", [{ role: "user", content: "x" }], { call }, (e) => events.push(e));
    expect(events).toEqual([{ kind: "error", alias: "grok", message: "xAI didn't accept the API key (401). Make a new one at console.x.ai", notConfigured: false }]);
  });
});
