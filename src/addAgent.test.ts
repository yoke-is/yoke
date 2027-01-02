import { describe, expect, it } from "vitest";
import { AGENT_NAMES, AGENT_TYPES, accountChoices, guestHireText, heldHireText, aliasFor, andList, deriveAlias, listCommand, listProblem, modelText, busyByAccount, nextCookName, preselect, reachesPeople, signinText, slugAlias, writtenBy, type PickableAccount, type PlowChat } from "./addAgent";

describe("the alias Add agent suggests", () => {
  it("is the chat's name, lowercased, with anything but letters and digits as one dash", () => {
    expect(slugAlias("Grok")).toBe("grok");
    expect(slugAlias("Grok 4 (beta)")).toBe("grok-4-beta");
    expect(slugAlias("  Patrick, Sam  ")).toBe("patrick-sam");
    expect(slugAlias("Café Bot")).toBe("cafe-bot");
  });

  it("falls back to agent when the name has no letters or digits", () => {
    expect(slugAlias("🤖")).toBe("agent");
    expect(slugAlias("")).toBe("agent");
  });

  it("fits the app's 32-character limit without a trailing dash", () => {
    const a = slugAlias("A very long chat name that goes on - and on and on");
    expect(a.length).toBeLessThanOrEqual(32);
    expect(a).toBe("a-very-long-chat-name-that-goes");
  });

  it("numbers a name that's taken: grok-2, then grok-3", () => {
    expect(deriveAlias("Grok", [])).toBe("grok");
    expect(deriveAlias("Grok", ["grok"])).toBe("grok-2");
    expect(deriveAlias("Grok", ["grok", "grok-2"])).toBe("grok-3");
    const long = "x".repeat(40);
    expect(deriveAlias(long, ["x".repeat(32)])).toBe(`${"x".repeat(30)}-2`);
  });
});

describe("the words for the chat list's states", () => {
  it("has nothing to say about a list with chats in it", () => {
    expect(listProblem({ state: "ready", chats: [{ uid: "cht_1", name: "Grok", members: ["You", "Grok"], kind: "agent", people: [] }] })).toBeNull();
  });

  it("says, in one sentence, what's wrong and what to do next", () => {
    const people: PlowChat = { uid: "cht_p", name: "Patrick, Sam", members: ["You", "Patrick", "Sam"], kind: "people", people: ["Patrick", "Sam"] };
    const said = [
      listProblem({ state: "ready", chats: [] }),
      listProblem({ state: "ready", chats: [people] }),
      listProblem({ state: "no_plow" }),
      listProblem({ state: "signed_out", detail: "no credential" }),
      listProblem({ state: "error", message: "timed out" }),
    ];
    for (const s of said) {
      expect(s!.text).toMatch(/^[^.]+\.$/);
      expect(s!.text).toMatch(/Try again|manually/);
      expect(s!.text).not.toMatch(/uid|chat list|`/i);
    }
    expect(said[0]!.text).toContain("isn't in any chats yet");
    expect(said[1]!.text).toContain("None of your Plow chats has another agent in it yet");
    expect(said[2]!.text).toContain("isn't installed");
    expect(said[3]!.text).toContain("isn't signed in");
    expect(said[4]!.text).toContain("timed out");
  });

  it("puts a command to run in Terminal beside the sentence, never inside it", () => {
    expect(listProblem({ state: "no_plow" })).toEqual({ text: expect.stringContaining("run this in Terminal"), command: "plow setup" });
    expect(listProblem({ state: "signed_out", detail: "" })!.command).toBe("plow setup");
    expect(listProblem({ state: "ready", chats: [] })!.command).toBeNull();
    expect(listProblem({ state: "error", message: "can't run `plow`" })).toEqual({ text: expect.stringContaining("(can't run `plow`)"), command: null });
  });

  it("gives the exact command that lists chat IDs, with the configured Plow home", () => {
    expect(listCommand(null)).toBe("plow chat list --pretty");
    expect(listCommand("/Users/me/agents/yoke/.plow")).toBe("PLOW_HOME=/Users/me/agents/yoke/.plow plow chat list --pretty");
    expect(listCommand("/Users/me/My Agent/.plow")).toBe("PLOW_HOME='/Users/me/My Agent/.plow' plow chat list --pretty");
  });
});

describe("chats with people in them", () => {
  it("names the people the way a person would", () => {
    expect(andList(["Patrick"])).toBe("Patrick");
    expect(andList(["Patrick", "Sam"])).toBe("Patrick and Sam");
    expect(andList(["Ada", "Patrick", "Sam"])).toBe("Ada, Patrick and Sam");
  });

  it("says who a message will reach before one is added", () => {
    expect(reachesPeople({ uid: "cht_p", name: "x", members: [], kind: "people", people: ["Patrick", "Sam"] })).toBe("This chat includes Patrick and Sam. Messages you @ will reach them.");
    // Plow didn't say who is in it: still a warning, never a blank name.
    expect(reachesPeople({ uid: "cht_p", name: "Plow chat", members: [], kind: "people", people: [] })).toBe("Yoke can't tell who is in this chat. Messages you @ will reach everyone in it.");
  });

  it("calls the chat with just you @me, not after this Mac's agent line", () => {
    expect(aliasFor({ uid: "cht_me", name: "Just you", members: ["You"], kind: "own_line", people: [] }, [])).toBe("me");
    expect(aliasFor({ uid: "cht_g", name: "Grok", members: ["You", "Grok"], kind: "agent", people: [] }, ["grok"])).toBe("grok-2");
  });
});

describe("the agent types Add agent offers", () => {
  it("starts Claude and Codex cooks, opens Plow chats, points to the Grok app, and offers nothing for the rest yet", () => {
    expect(AGENT_TYPES.map((t) => [t.label, t.action.kind === "hire" ? t.action.backend : t.action.kind])).toEqual([
      ["Claude", "claude"], ["Codex", "codex"], ["Plow agent", "plow"], ["Grok", "app"], ["Muse", "soon"],
    ]);
  });

  it("uses numeric suffixes only after the shared name pool is occupied", () => {
    expect(nextCookName(AGENT_NAMES)).toBe("Atlas-2");
    expect(nextCookName([...AGENT_NAMES, "ATLAS-2"])).toBe("Cedar-2");
  });

  it("keeps the shared pool short, distinct and valid as actual agent names", () => {
    expect(AGENT_NAMES.length).toBeGreaterThanOrEqual(24);
    expect(new Set(AGENT_NAMES.map((name) => name.toLowerCase())).size).toBe(AGENT_NAMES.length);
    expect(AGENT_NAMES.every((name) => /^[A-Z][a-z]{2,7}$/.test(name))).toBe(true);
  });
});

describe("Add agent's account picker", () => {
  const now = 1000;
  const acc = (id: string, provider: string, over: Partial<PickableAccount> = {}): PickableAccount => ({
    id, provider, label: id, dir: id.endsWith("-default") ? "" : `/acc/${id}`, email: null, logged_in: true, meter: null, ...over,
  });
  const meter = (...used: [number, number][]) => ({ windows: used.map(([used_percent, resets_at]) => ({ used_percent, resets_at })) });
  const accounts = [
    acc("claude-default", "claude", { label: "This Mac's Claude login", meter: meter([70, 2000]) }),
    acc("work", "claude", { label: "Work", email: "w@x.com", meter: meter([20, 2000], [55, 9000]) }),
    acc("home", "claude", { label: "h@x.com", email: "h@x.com", meter: meter([10, 2000], [30, 9000]) }),
    acc("stale", "claude", { meter: meter([5, 500]) }),
    acc("gone", "claude", { logged_in: false, meter: meter([0, 2000]) }),
    acc("codex-default", "codex", { label: "This Mac's Codex login" }),
    acc("cx2", "codex", { label: "Second ChatGPT" }),
  ];

  it("lists this Mac's login first, then each saved account of that kind with its usage", () => {
    expect(accountChoices(accounts, "claude", now)).toEqual([
      { id: "claude-default", text: "This Mac's Claude login · 70% used", disabled: null },
      { id: "work", text: "Work (w@x.com) · 55% used", disabled: null },
      { id: "home", text: "h@x.com · 30% used", disabled: null },
      { id: "stale", text: "stale", disabled: null },
      { id: "gone", text: "gone · 0% used", disabled: "signed out" },
    ]);
  });

  it("offers a second Codex account only as something kitchen can't run yet", () => {
    expect(accountChoices(accounts, "codex", now).map((c) => [c.id, c.disabled])).toEqual([
      ["codex-default", null],
      ["cx2", "not yet usable by agents"],
    ]);
    const cx2 = (codex: { supported: boolean; sign_in_again: string[] }) => accountChoices(accounts, "codex", now, codex).find((c) => c.id === "cx2")!.disabled;
    expect(cx2({ supported: false, sign_in_again: [] })).toBe("not yet usable by agents");
    expect(cx2({ supported: true, sign_in_again: ["cx2"] })).toBe("sign in to it again to use it");
    expect(cx2({ supported: true, sign_in_again: [] })).toBeNull();
  });

  it("starts on the usable account with the most headroom, never a signed-out one", () => {
    const choices = accountChoices(accounts, "claude", now);
    // Stale's only window has reset, so it has room, as an account never read does.
    expect(preselect(choices, accounts, now)).toBe("stale");
    expect(preselect(choices.filter((c) => c.id !== "stale"), accounts, now)).toBe("home");
    expect(preselect(choices.filter((c) => c.id !== "stale" && c.id !== "home"), accounts, now)).toBe("work");
    // An account never read counts as empty, ahead of one in use.
    const fresh = [acc("claude-default", "claude", { meter: meter([20, 2000]) }), acc("unused", "claude")];
    expect(preselect(accountChoices(fresh, "claude", now), fresh, now)).toBe("unused");
    // Nothing known: this Mac's own login.
    expect(preselect(accountChoices([acc("x", "claude")], "claude", now), [acc("x", "claude")], now)).toBe("claude-default");
    // This Mac's login known and busier: a saved account with more headroom, but never a signed-out one.
    const known = [
      acc("claude-default", "claude", { meter: meter([60, 2000]) }),
      acc("out", "claude", { logged_in: false, meter: meter([1, 2000]) }),
      acc("ok", "claude", { meter: meter([40, 2000]) }),
    ];
    expect(preselect(accountChoices(known, "claude", now), known, now)).toBe("ok");
    // The first choice is always this Mac's login, built from its own entry; a tie keeps it.
    expect(accountChoices(known, "claude", now)[0]).toEqual({ id: "claude-default", text: "claude-default · 60% used", disabled: null });
    const tie = [acc("claude-default", "claude", { meter: meter([40, 2000]) }), acc("same", "claude", { meter: meter([40, 2000]) })];
    expect(preselect(accountChoices(tie, "claude", now), tie, now)).toBe("claude-default");
    // This Mac's login unknown: stay on it rather than move to a known, busy account.
    const busy = [acc("claude-default", "claude"), acc("busy", "claude", { meter: meter([95, 2000]) })];
    expect(preselect(accountChoices(busy, "claude", now), busy, now)).toBe("claude-default");
  });

  it("offers an account whose sign-in couldn't be checked, without starting on it", () => {
    const list = [
      acc("claude-default", "claude", { meter: meter([60, 2000]) }),
      acc("odd", "claude", { logged_in: false, sign_in: "unchecked", meter: meter([1, 2000]) }),
      acc("out", "claude", { logged_in: false, sign_in: "out" }),
    ];
    const choices = accountChoices(list, "claude", now);
    expect(choices.slice(1)).toEqual([
      { id: "odd", text: "odd · couldn't check sign-in", disabled: null },
      { id: "out", text: "out", disabled: "signed out" },
    ]);
    expect(preselect(choices, list, now)).toBe("claude-default");
  });

  it("offers this Mac's login on a saved account once, under that account's name, as Settings shows it", () => {
    const linked = [
      acc("claude-default", "claude", { label: "This Mac's Claude login", same_login_as: "Personal", meter: meter([30, 2000]) }),
      acc("personal", "claude", { label: "Personal", email: "p@x.com", mac_login: true, meter: meter([30, 2000]) }),
      acc("work", "claude", { label: "Work", meter: meter([50, 2000]) }),
    ];
    const choices = accountChoices(linked, "claude", now);
    expect(choices).toEqual([
      { id: "claude-default", text: "Personal (p@x.com) · 30% used", disabled: null },
      { id: "work", text: "Work · 50% used", disabled: null },
    ]);
    expect(preselect(choices, linked, now)).toBe("claude-default");
    // For an agent on this Mac's node it is the saved account itself, which the agent keeps.
    const node = (list: PickableAccount[]) => accountChoices(list, "claude", now, undefined, true)[0];
    expect(node(linked)).toEqual({ id: "personal", text: "Personal (p@x.com) · 30% used", disabled: null });
    // One on no saved account says whose it is there.
    const alone = [acc("claude-default", "claude", { label: "This Mac's Claude login", email: "p@x.com" })];
    expect(node(alone)).toEqual({ id: "claude-default", text: "This Mac's Claude login (p@x.com)", disabled: null });
    // While the saved account reads signed out, Settings shows both cards, and so does the picker.
    const lapsed = linked.map((a) => (a.id === "personal" ? { ...a, sign_in: "out" as const } : a));
    expect(accountChoices(lapsed, "claude", now).map((c) => [c.id, c.text])).toEqual([
      ["claude-default", "This Mac's Claude login · 30% used"],
      ["personal", "Personal (p@x.com) · 30% used"],
      ["work", "Work · 50% used"],
    ]);
    // It is named after the signed-in one, as Settings folds it.
    const stale = [acc("old", "claude", { label: "Old", mac_login: true, logged_in: false }), ...linked];
    expect(accountChoices(stale, "claude", now).map((c) => c.id)).toEqual(["claude-default", "old", "work"]);
    expect(accountChoices(stale, "claude", now)[0].text).toBe("Personal (p@x.com) · 30% used");
    // Agents hired on the saved account count against the one choice that stands for it.
    const even = linked.map((a) => (a.id === "work" ? { ...a, meter: meter([30, 2000]) } : a));
    expect(preselect(accountChoices(even, "claude", now), even, now, { personal: 1 })).toBe("work");
  });

  it("counts each account's agents with work, this Mac's login by kind for agents on no saved account", () => {
    const ag = (name: string, over: Record<string, unknown> = {}) => ({ name, role: "eng", state: "idle", active: null, ...over });
    expect(
      busyByAccount([
        { kitchen_id: "k1", agents: [ag("a", { state: "busy", account: "work" }), ag("b", { active: "t1", account: "work" }), ag("c", { account: "work" })] },
        { kitchen_id: "k2", agents: [ag("d", { queued: 2, account: "home" }), ag("sous", { state: "busy" }), ag("e", { state: "busy", backend: "codex" })] },
        // A second project on kitchen k1 lists the same agents: not counted twice.
        { kitchen_id: "k1", agents: [ag("a", { state: "busy", account: "work" }), ag("b", { active: "t1", account: "work" })] },
      ]),
    ).toEqual({ work: 2, home: 1, "claude-default": 1, "codex-default": 1 });
  });

  it("counts a shared kitchen's agent on its account even when another project's copy of it comes first", () => {
    const ag = (name: string, over: Record<string, unknown> = {}) => ({ name, role: "eng", state: "busy", active: null, ...over });
    // Only the project that hired eng1 knows its account; the other lists it plainly.
    expect(
      busyByAccount([
        { kitchen_id: "k1", agents: [ag("eng1"), ag("sous")] },
        { kitchen_id: "k1", agents: [ag("eng1", { account: "work" }), ag("sous")] },
      ]),
    ).toEqual({ work: 1, "claude-default": 1 });
    // Either order; busy in any copy counts; a same-named cook in another kitchen is another agent.
    expect(
      busyByAccount([
        { kitchen_id: "k1", agents: [ag("eng1", { account: "work", state: "idle" })] },
        { kitchen_id: "k1", agents: [ag("eng1")] },
        { kitchen_id: "k2", agents: [ag("eng1")] },
      ]),
    ).toEqual({ work: 1, "claude-default": 1 });
  });

  it("weighs busy agents against usage: an idle account can win over one with less usage", () => {
    const pair = [acc("claude-default", "claude", { meter: meter([30, 2000]) }), acc("spare", "claude", { meter: meter([40, 2000]) })];
    const choices = accountChoices(pair, "claude", now);
    expect(preselect(choices, pair, now)).toBe("claude-default");
    expect(preselect(choices, pair, now, { "claude-default": 1 })).toBe("claude-default");
    expect(preselect(choices, pair, now, { "claude-default": 2 })).toBe("spare");
    expect(preselect(choices, pair, now, { "claude-default": 3, spare: 2 })).toBe("claude-default");
  });

  it("tells the person what each step of a sign-in needs from them", () => {
    expect(signinText({ state: "open", provider: "claude", url: "https://x", code: null })).toContain("copy the link");
    expect(signinText({ state: "open", provider: "codex", url: "https://x", code: "AB-CD" })).toContain("enter the code");
    expect(signinText({ state: "failed", provider: "claude", message: "It timed out." })).toBe("It timed out.");
    expect(signinText({ state: "saved", account: { id: "1", provider: "claude", label: "w@x.com" } })).toBe("Saved w@x.com. New agents can use it from now on.");
    expect(signinText({ state: "saved", account: { id: "2", provider: "codex", label: "Second" } })).toContain("once multiple Codex accounts are supported");
    expect(signinText({ state: "saved", account: { id: "2", provider: "codex", label: "Second" } }, true)).toBe("Saved Second. New agents can use it from now on.");
  });
});

it("proposes short memorable names from one pool across runtimes", () => {
  expect(nextCookName([])).toBe("Atlas");
  expect(nextCookName(["atlas", "CEDAR"])).toBe("Finch");
});

describe("an agent's model and effort in words", () => {
  it("shortens the model a session log names", () => {
    expect(writtenBy("claude-opus-5-5")).toBe("Opus 5.5");
    expect(writtenBy("claude-fable-5")).toBe("Fable 5");
    expect(writtenBy("claude-haiku-4-5-20251001")).toBe("Haiku 4.5");
    expect(writtenBy("claude-sonnet-4-20250514")).toBe("Sonnet 4");
    expect(writtenBy("us.anthropic.claude-opus-5-6")).toBe("Opus 5.6");
    expect(writtenBy("gpt-6.1-sol")).toBe("Codex");
    expect(writtenBy("someone-elses-model")).toBe("someone-elses-model");
  });

  it("names what was chosen and nothing for the runtime's own defaults", () => {
    expect(modelText("opus", "high")).toBe("Opus, high effort");
    expect(modelText("sol", "xhigh")).toBe("Sol, extra high effort");
    expect(modelText("sonnet", null)).toBe("Sonnet");
    expect(modelText(null, "max")).toBe("Max effort");
    expect(modelText(null, null)).toBe("");
    // A full model id, as a moved agent may carry, is shown as kitchen gave it.
    expect(modelText("claude-opus-5-5", "low")).toBe("claude-opus-5-5, low effort");
  });
});

describe("an Owner guest's new agent", () => {
  it("says whether it started or waits for the host's approval", () => {
    expect(guestHireText({ state: "added", name: "eng2" })).toBe("Added eng2 on the owner's Mac. It shows under Agents when it's ready.");
    expect(guestHireText({ state: "waiting", name: "eng2" })).toContain("Nothing starts until they approve it");
    expect(guestHireText({ state: "starting", name: "eng2" })).toBe("eng2 starts by itself on the owner's Mac. How it went shows here.");
    expect(heldHireText({ id: "a", name: "eng2", state: "starting" })).toBe("eng2 starts on the owner's Mac when it's its turn.");
  });

  it("says how the host answered one they kept for approval", () => {
    expect(heldHireText({ id: "a", name: "eng2", state: "waiting" })).toBe("eng2 waits for the owner's approval.");
    expect(heldHireText({ id: "a", name: "eng2", state: "room" })).toBe("eng2 waits for room on the owner's Mac and starts by itself.");
    expect(heldHireText({ id: "a", name: "eng2", state: "added" })).toBe("Added eng2 on the owner's Mac. It shows under Agents when it's ready.");
    expect(heldHireText({ id: "a", name: "eng2", state: "refused", error: "the owner declined it." })).toBe("eng2 wasn't added: the owner declined it.");
  });
});
