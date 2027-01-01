import { readFileSync } from "node:fs";
import { describe, expect, expectTypeOf, it } from "vitest";
import answerPlaces from "../test-fixtures/answer-places.json";
import { beadIdsIn } from "./boardLogic";
import type { Project } from "./logic";
import { agentsPaused, leadingMention, cookMentionables, saysSomething, HOST, notFiled, isMine, isRoomConversation, roomConversationKeys, ROOM_MARKER, NEEDS_ANSWER_MARKER, needsAnswer, stripMarkers, waitingOnYou, asksByAsker, settledAsks, waitingAsks, waitingAsksAt, CONCIERGE, authorName, authorPlace, mayNameBeads, pickupConfirmed, pickupUnsure, queuedBehind, mergePolled, takePolled, splitBeadIds, completions, elapsed, mentionAt, mentionables, route, routes, routeOf, isBotRoute, type BotTarget, type Routes, type SwarmTarget, splitMentions, SLOW_MS, turns, waitState, retriesRanOut, oldestWaiting, canDelete, type Author, type ChatEvent, beadMentions, OPENING_QUESTION, eventKey, drawnPlaces, goneFrom } from "./thread";

const yoke: Project = { id: "Y", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" }, chief: "AD" };
const imac: Project = { id: "I", name: "Pool House iMac", folder: "/i", kitchen: { host: "imac", name: "k" }, chief: "AP" };
const plain: Project = { id: "P", name: "Side Thing", folder: "/p", kitchen: { host: "local", name: "s" } };
const all = [yoke, imac, plain];

const to = (...a: Parameters<typeof route>) => {
  const t = route(...a);
  return t.kind === "kitchen" ? t.project : t.kind;
};


/** Which agents asksByAsker names as waiting on the person. */
const askers = (events: ChatEvent[], viewer: Author, reachable: ReadonlySet<string>) => new Set(asksByAsker(events, viewer, reachable).keys());

describe("route", () => {
  it("sends to the thread's own chief of staff by default", () => {
    expect(route("hello", yoke, all)).toEqual({ kind: "kitchen", project: "Y", label: "AD" });
  });
  it("sends @AP to the iMac's chief of staff, case-insensitively", () => {
    expect(route("@AP hello", yoke, all)).toEqual({ kind: "kitchen", project: "I", label: "AP" });
    expect(to("ask @ap about it", yoke, all)).toBe("I");
  });
  it("knows projects without a chief name by their slug", () => {
    expect(route("@side-thing hi", yoke, all)).toEqual({ kind: "kitchen", project: "P", label: "Concierge" });
    expect(to("@pool-house-imac hi", yoke, all)).toBe("I");
  });
  it("names an unnamed Concierge \"Concierge\", never after its project, and @Concierge means this project's", () => {
    const other: Project = { ...plain, id: "Q", name: "Hooli Labs" };
    expect(mentionables([other])[0]).toEqual({ handle: "Concierge", project: "Q", label: "Concierge" });
    expect(to("@Concierge hi", plain, [other, plain])).toBe("P");
    expect(to("@Concierge hi", other, [other, plain])).toBe("Q");
  });
  it("reads a mention before punctuation", () => {
    expect(to("Ask @AP.", yoke, all)).toBe("I");
    expect(to("@AP, hi", yoke, all)).toBe("I");
    expect(splitMentions("Ask @AP.", mentionables(all))).toEqual([
      { text: "Ask ", mention: false },
      { text: "@AP", mention: true },
      { text: ".", mention: false },
    ]);
  });
  it("sends a leading @grok to the bot, or to setup when none is configured", () => {
    const bots = { aliases: { grok: "cht_x" }, plow_home: null };
    expect(route("@grok what's up", yoke, all, bots)).toEqual({ kind: "bot", alias: "grok", body: "what's up" });
    expect(route("@grok hi", yoke, all)).toEqual({ kind: "setup", alias: "grok" });
    expect(route("@AP hi", yoke, all, bots).kind).toBe("kitchen");
  });
  it("lets a chief of staff's handle win over a bot alias or the grok setup hint", () => {
    const lab: Project = { ...plain, id: "G", name: "Grok Lab" };
    expect(to("@grok-lab hi", yoke, [...all, lab])).toBe("G");
    expect(to("@AD hi", yoke, all, { aliases: { ad: "cht_x" }, plow_home: null })).toBe("Y");
  });
  it("sends a message that starts with a cook's name to that cook, ahead of a bot with the same name", () => {
    const cooks = [{ name: "codex-1", label: "Builder" }, { name: "grok", label: "grok" }];
    const bots = { aliases: { grok: "cht_x" }, plow_home: null };
    expect(route("@codex-1 fix the test", yoke, all, bots, cooks)).toEqual({ kind: "cook", project: "Y", cook: "codex-1", label: "Builder", body: "fix the test" });
    expect(route("@codex-1:\n", yoke, all, bots, cooks)).toMatchObject({ kind: "cook", body: ":" });
    expect(route("  @Codex-1 hi", yoke, all, bots, cooks)).toMatchObject({ kind: "cook", cook: "codex-1" });
    expect(route("@grok hi", yoke, all, bots, cooks)).toMatchObject({ kind: "cook", cook: "grok" });
    expect(route("@codex-1's review", yoke, all, bots, cooks)).toEqual({ kind: "kitchen", project: "Y", label: "AD" });
    // Only mentioned along the way: the Concierge gets it.
    expect(route("ask @codex-1 to fix it", yoke, all, bots, cooks)).toEqual({ kind: "kitchen", project: "Y", label: "AD" });
    // A Concierge's handle still wins.
    expect(to("@AP hi", yoke, all, bots, [{ name: "ap", label: "ap" }])).toBe("I");
    expect(splitMentions("@codex-1 hi", cookMentionables("Y", cooks))[0]).toEqual({ text: "@codex-1", mention: true });
  });
  it("tells something to say from blank, punctuation and invisible text, in any script", () => {
    for (const yes of ["fix it", "привет", "日本語", "👍", "+1", "e\u0301", "٣"]) expect(saysSomething(yes), yes).toBe(true);
    for (const no of ["", " \n", "…?!", "\u200b\u2060", "\u3164\u0000", "\u2800", "\u0301\uFE0F", "\u115F\u1160\uFFA0", "\uE000"]) expect(saysSomething(no), JSON.stringify(no)).toBe(false);
  });
  it("keeps the cook a message went to on its turn", () => {
    const [t] = turns([{ type: "sent", id: "m", at: 1, text: "@codex-1 hi", to: "Y", label: "Builder", cook: "codex-1" }]);
    expect([t.cook, t.label, t.to]).toEqual(["codex-1", "Builder", "Y"]);
    expect(turns([{ type: "sent", id: "m", at: 1, text: "hi", to: "Y", label: "AD" }])[0].cook).toBeUndefined();
  });
  it("ignores unknown mentions and e-mail addresses", () => {
    expect(to("@nobody hi", yoke, all)).toBe("Y");
    expect(to("mail me@AP.com", yoke, all)).toBe("Y");
  });
  it("ends a handle where the letters change script, as Chinese, Japanese and Korean write it", () => {
    expect(to("@AP帮我看看", yoke, all)).toBe("I");
    expect(to("@AP에게 물어봐", yoke, all)).toBe("I");
    expect(to("@APさん、お願いします", yoke, all)).toBe("I");
    expect(leadingMention("@李雷，你好")?.[1]).toBe("李雷");
    expect(to("@AP-у посмотри", yoke, all)).toBe("I");
    expect(to("ask @AP.これ", yoke, all)).toBe("I");
  });
});

describe("routes", () => {
  const cooks = (project: Project) => project.id === "Y"
    ? [{ name: "dragon", label: "Dragon" }]
    : project.id === "I" ? [{ name: "hatch", label: "Hatch" }, { name: "dragon", label: "Remote Dragon" }] : [];

  it("sends to a Concierge and cooks in different kitchens in mention order", () => {
    const text = "@AP are you there? If not, @Dragon, can we ask @hatch?";
    expect(routes(text, yoke, all, undefined, cooks)).toEqual([
      { kind: "kitchen", project: "I", label: "AP" },
      { kind: "cook", project: "Y", cook: "dragon", label: "Dragon", body: text },
      { kind: "cook", project: "I", cook: "hatch", label: "Hatch", body: text },
    ]);
  });

  it("finds a cook named just before other-script text", () => {
    const text = "@dragonさん、お願い";
    expect(routes(text, yoke, all, undefined, cooks)).toEqual([{ kind: "cook", project: "Y", cook: "dragon", label: "Dragon", body: text }]);
  });

  it("finds two cooks inside a message and skips unknown handles", () => {
    const text = "Could @nobody ask @hatch and @dragon?";
    expect(routes(text, yoke, all, undefined, cooks)).toEqual([
      { kind: "cook", project: "I", cook: "hatch", label: "Hatch", body: text },
      { kind: "cook", project: "Y", cook: "dragon", label: "Dragon", body: text },
    ]);
  });

  it("sends once across Concierge aliases and repeated cook handles", () => {
    const text = "@pool-house-imac and @ap, could @Dragon check with @dragon?";
    expect(routes(text, yoke, all, undefined, cooks)).toEqual([
      { kind: "kitchen", project: "I", label: "AP" },
      { kind: "cook", project: "Y", cook: "dragon", label: "Dragon", body: text },
    ]);
  });

  it("sends @all and @all-agents to this project's Concierge and each of its agents, once each", () => {
    const every = [
      { kind: "kitchen", project: "Y", label: "AD" },
      { kind: "cook", project: "Y", cook: "dragon", label: "Dragon", body: "" },
    ];
    for (const text of ["@all-agents pull main", "@all pull main", "@AD, @all and @dragon, pull main"]) {
      expect(routes(text, yoke, all, undefined, cooks), text).toEqual(every.map((t) => (t.kind === "cook" ? { ...t, body: text } : t)));
    }
    // Mention order holds: an agent named first keeps its place, and the group adds the rest.
    expect(routes("@dragon and @all", yoke, all, undefined, cooks).map((t) => ("label" in t ? t.label : t.kind))).toEqual(["Dragon", "AD"]);
    expect(routes("@AP and @all-agents", yoke, all, undefined, cooks).map((t) => ("label" in t ? t.label : t.kind))).toEqual(["AP", "AD", "Dragon"]);
    // @all-people reaches no agent: the message goes to the Concierge.
    expect(routes("@all-people lunch", yoke, all, undefined, cooks)).toEqual([{ kind: "kitchen", project: "Y", label: "AD" }]);
    // A person who answers to all keeps it: @all then reaches no agent, though @all-agents still does.
    expect(routes("@all hi", yoke, all, undefined, cooks, ["all-agents"])).toEqual([{ kind: "kitchen", project: "Y", label: "AD" }]);
    expect(routes("@all-agents hi", yoke, all, undefined, cooks, ["all-agents"]).map((t) => t.kind)).toEqual(["kitchen", "cook"]);
    // An agent named all keeps its name.
    expect(routes("@all hi", yoke, all, undefined, () => [{ name: "all", label: "All" }])).toEqual([{ kind: "cook", project: "Y", cook: "all", label: "All", body: "@all hi" }]);
  });

  it("falls back to the project's Concierge when there is no known mention", () => {
    expect(routes("@nobody mail me@AP.com", yoke, all, undefined, cooks)).toEqual([
      { kind: "kitchen", project: "Y", label: "AD" },
    ]);
  });

  it("only routes authored prose outside code and quoted lines", () => {
    const text = [
      "Will @AD check the transcript?",
      "The command was `tell @dragon to stop`.",
      "> The log says @AP started.",
      "```log",
      "notify @hatch",
      "```",
      "A long inline code span: ``notify @AP and ` @dragon``.",
    ].join("\n");
    expect(routes(text, yoke, all, undefined, cooks)).toEqual([{ kind: "kitchen", project: "Y", label: "AD" }]);
    expect(routes("> @AP replied.\n~~~log\nnotify @hatch", yoke, all, undefined, cooks)).toEqual([
      { kind: "kitchen", project: "Y", label: "AD" },
    ]);
  });

  it("keeps raw handle spelling and word boundaries around code and quotes", () => {
    const text = "touch`readme`@dragon and then @my_agent_x @ph-3";
    const named = (p: Project) => p.id === "Y"
      ? [...cooks(p), { name: "my_agent_x", label: "My agent" }, { name: "ph-3", label: "PH" }]
      : cooks(p);
    expect(routes(text, yoke, all, undefined, named).map((t) => "label" in t ? t.label : null)).toEqual(["My agent", "PH"]);
    expect(routes(">5 tasks: @AP check the count.", yoke, all, undefined, cooks).map((t) => "label" in t ? t.label : null)).toEqual(["AP"]);
  });

  it("keeps a leading Plow alias exclusive and ignores nonleading Plow aliases", () => {
    const bots = { aliases: { grok: "cht_x" }, plow_home: null };
    expect(routes("@grok ask @dragon", yoke, all, bots, cooks)).toEqual([
      { kind: "bot", alias: "grok", body: "ask @dragon" },
    ]);
    const colliding = (p: Project) => p.id === "I" ? [{ name: "grok", label: "Remote Grok" }, ...cooks(p)] : cooks(p);
    expect(routes("@grok ask @dragon", yoke, all, bots, colliding)).toEqual([
      { kind: "bot", alias: "grok", body: "ask @dragon" },
    ]);
    const text = "Ask @dragon about @grok.";
    expect(routes(text, yoke, all, bots, cooks)).toEqual([
      { kind: "cook", project: "Y", cook: "dragon", label: "Dragon", body: text },
    ]);
  });

  it("types a Plow bot as the only target, so no send mixes it with an agent", () => {
    const bots = { aliases: { grok: "cht_x" }, plow_home: null };
    const bot = routes("@grok ask @dragon", yoke, all, bots, cooks);
    expect(isBotRoute(bot)).toBe(true);
    expect(isBotRoute(routes("@grokky hi", yoke, all, bots, cooks))).toBe(true);
    const swarm = routes("@dragon and @AD, look", yoke, all, bots, cooks);
    expect(isBotRoute(swarm)).toBe(false);
    if (isBotRoute(swarm)) expectTypeOf(swarm).toEqualTypeOf<[BotTarget]>();
    else expectTypeOf(swarm).toEqualTypeOf<SwarmTarget[]>();
    const lone: Routes = [{ kind: "bot", alias: "grok", body: "hi" }];
    const pair: Routes = [{ kind: "kitchen", project: "Y", label: "AD" }, { kind: "cook", project: "Y", cook: "dragon", label: "Dragon", body: "hi" }];
    // @ts-expect-error each of these is a route alone, but a bot alongside a Concierge is not
    const mixed: Routes = [{ kind: "bot", alias: "grok", body: "hi" }, { kind: "kitchen", project: "Y", label: "AD" }];
    expect([lone, pair, mixed].map((r) => r.length)).toEqual([1, 2, 2]);
    expect(isBotRoute(routeOf({ kind: "setup", alias: "grokky" }))).toBe(true);
    expect(isBotRoute(routeOf({ kind: "kitchen", project: "Y", label: "AD" }))).toBe(false);
  });
});

describe("an agent's given name", () => {
  const team = [
    { name: "Fern", label: "Fern" },
    { name: "cx-9", label: "Fern Helper" },
    { name: "cx-8", label: "Hazel" },
    { name: "cx-1", label: "Night Owl" },
    { name: "cx-2", label: "night owl" },
    { name: "cx-3", label: "Wren" },
    { name: "wren", label: "wren" },
  ];
  const cooks = (p: Project) => (p.id === "Y" ? team : p.id === "I" ? [{ name: "hazel", label: "hazel" }, { name: "cx-7", label: "Remote One" }] : []);
  const who = (text: string, bots = { aliases: {}, plow_home: null as string | null }) => routes(text, yoke, all, bots, cooks).map((t) => ("cook" in t ? t.cook : t.kind));

  it("gets the message, by its whole name when that has spaces", () => {
    const text = "@Fern Helper can you look?";
    expect(routes(text, yoke, all, undefined, cooks)).toEqual([{ kind: "cook", project: "Y", cook: "cx-9", label: "Fern Helper", body: text }]);
    expect(who("@Hazel can you look?")).toEqual(["cx-8"]);
    expect(who("@Fern can you look?")).toEqual(["Fern"]);
    expect(who("ask @fern  helper, then @Fern.")).toEqual(["cx-9", "Fern"]);
    expect(who("is it @Fern Helper's?")).toEqual(["cx-9"]);
    expect(who("_ask @Fern Helper_")).toEqual(["cx-9"]);
    expect(who("@Fern Helper帮我看看")).toEqual(["cx-9"]);
    // WebKit types a no-break space after a word.
    expect(who("@Fern\u00a0Helper can you look?")).toEqual(["cx-9"]);
    expect(who("ask @Fern\u00a0Helper")).toEqual(["cx-9"]);
    expect(who("@Remote One hi")).toEqual(["cx-7"]);
  });

  it("isn't read from a longer word, another line or code", () => {
    expect(who("@Fern Helpers meet today")).toEqual(["Fern"]);
    expect(who("@Fern Helper-bot is down")).toEqual(["Fern"]);
    expect(who("@Fern\nHelper text is wrong")).toEqual(["Fern"]);
    expect(who("run `@Fern Helper` please")).toEqual(["kitchen"]);
  });

  it("goes to no agent when two share it, and to the one whose own name it is first", () => {
    expect(who("@Night Owl can you look?")).toEqual(["kitchen"]);
    expect(who("@Night Owl and @Fern")).toEqual(["Fern"]);
    expect(who("Night, can you look?")).toEqual(["kitchen"]);
    expect(who("@Wren can you look?")).toEqual(["wren"]);
    const twins = [{ name: "cx-4", label: "Ash" }, { name: "cx-5", label: "Ash" }];
    expect(routes("@Ash look", yoke, all, undefined, () => twins)).toEqual([{ kind: "kitchen", project: "Y", label: "AD" }]);
    expect(routes("Ash, look", yoke, all, undefined, () => twins)).toEqual([{ kind: "kitchen", project: "Y", label: "AD" }]);
    expect(route("@Ash look", yoke, all, undefined, twins)).toEqual({ kind: "kitchen", project: "Y", label: "AD" });
    expect(splitMentions("@Ash look", cookMentionables("Y", twins))).toEqual([{ text: "@Ash look", mention: false }]);
  });

  it("comes before a Plow alias that is only its first word", () => {
    const bots = { aliases: { fern: "cht_x" }, plow_home: null };
    const helper = [{ name: "cx-9", label: "Fern Helper" }];
    expect(routes("@Fern Helper hi", yoke, all, bots, () => helper).map((t) => ("cook" in t ? t.cook : t.kind))).toEqual(["cx-9"]);
    expect(routes("@Fern hi", yoke, all, bots, () => helper).map((t) => t.kind)).toEqual(["bot"]);
    // One two agents share still isn't the alias.
    const pair = [...helper, { name: "cx-6", label: "Fern Helper" }];
    expect(route("@Fern Helper hi", yoke, all, bots, pair)).toEqual({ kind: "kitchen", project: "Y", label: "AD" });
    expect(routes("@Fern Helper hi", yoke, all, bots, () => pair)).toEqual([{ kind: "kitchen", project: "Y", label: "AD" }]);
  });

  it("is read at the start of an invited person's message, which goes without it", () => {
    expect(route("@Fern Helper can you look?", yoke, [yoke], undefined, team)).toEqual({ kind: "cook", project: "Y", cook: "cx-9", label: "Fern Helper", body: "can you look?" });
    expect(route("@Hazel, look", yoke, [yoke], undefined, team)).toMatchObject({ cook: "cx-8", body: ", look" });
    expect(route("@Fern look", yoke, [yoke], undefined, team)).toMatchObject({ cook: "Fern", body: "look" });
    expect(route("@Night Owl look", yoke, [yoke], undefined, team)).toMatchObject({ kind: "kitchen" });
  });

  it("is marked whole, and autocomplete still offers each agent once", () => {
    const known = cookMentionables("Y", team);
    expect(splitMentions("ask @Fern Helper, @Hazel or @Night Owl", known)).toEqual([
      { text: "ask ", mention: false },
      { text: "@Fern Helper", mention: true },
      { text: ", ", mention: false },
      { text: "@Hazel", mention: true },
      { text: " or @Night Owl", mention: false },
    ]);
    expect(completions("", known).map((m) => m.handle)).toEqual(["Fern", "cx-9", "cx-8", "cx-1", "cx-2", "cx-3", "wren"]);
  });
});

describe("mention autocomplete", () => {
  it("finds the @word at the caret", () => {
    expect(mentionAt("hi @A", 5)).toEqual({ start: 3, query: "A" });
    expect(mentionAt("@", 1)).toEqual({ start: 0, query: "" });
    expect(mentionAt("hi there", 8)).toBeNull();
    expect(mentionAt("a@b", 3)).toBeNull();
  });
  it("leaves code and quoted names unmarked and out of legacy routing", () => {
    const text = "Echo ` @AP` and ask @AD.\n> @AP was here.";
    expect(splitMentions(text, mentionables(all)).filter((r) => r.mention).map((r) => r.text)).toEqual(["@AD"]);
    expect(route("> @AP answered.\nSummarise it.", yoke, all)).toEqual({ kind: "kitchen", project: "Y", label: "AD" });
    expect(mentionAt("` @A`", 4)).toBeNull();
  });
  it("completes known handles by prefix", () => {
    expect(completions("a", mentionables(all)).map((m) => m.handle)).toEqual(["AD", "AP"]);
  });
  it("marks known mentions for display", () => {
    expect(splitMentions("@AP is @nobody free?", mentionables(all))).toEqual([
      { text: "@AP", mention: true },
      { text: " is @nobody free?", mention: false },
    ]);
  });
  it("reads handles in any script, accents and vowel signs included", () => {
    const people = [{ handle: "李雷", project: "Y", label: "李雷" }, { handle: "Łukasz", project: "Y", label: "Łukasz Nowak" }, { handle: "प्रिया", project: "Y", label: "प्रिया" }];
    expect(mentionAt("hi @Łu", 6)).toEqual({ start: 3, query: "Łu" });
    expect(mentionAt("@प्रि", 5)).toEqual({ start: 0, query: "प्रि" });
    expect(splitMentions("@李雷 and @łukasz, ask @प्रिया.", people).filter((r) => r.mention).map((r) => r.text)).toEqual(["@李雷", "@łukasz", "@प्रिया"]);
    expect(splitMentions("mail ł@ukasz.pl", people).some((r) => r.mention)).toBe(false);
    expect(splitMentions("@李雷你好 and @Łukaszさん", people).filter((r) => r.mention).map((r) => r.text)).toEqual(["@Łukasz"]);
    expect(splitMentions("спроси @Łukasz-а, ok", people)).toEqual([{ text: "спроси ", mention: false }, { text: "@Łukasz", mention: true }, { text: "-а, ok", mention: false }]);
  });
  it("matches a handle typed with or without its accents", () => {
    const people = [{ handle: "Zoe", project: "Y", label: "Zoë" }, { handle: "Łukasz", project: "Y", label: "Łukasz" }];
    const marked = (text: string) => splitMentions(text, people).filter((r) => r.mention).map((r) => r.text);
    expect(marked("@Zoë, @Zoe\u0308 and @Lukasz")).toEqual(["@Zoë", "@Zoe\u0308", "@Lukasz"]);
    expect(completions("Zoë", people).map((m) => m.label)).toEqual(["Zoë"]);
    expect(completions("lu", people).map((m) => m.label)).toEqual(["Łukasz"]);
    expect(completions("ΟΔΥΣ", [{ handle: "Οδυσσευς", project: "Y", label: "Οδυσσευς" }]).map((m) => m.label)).toEqual(["Οδυσσευς"]);
  });
});

describe("turns", () => {
  describe("reviewer edits", () => {
    const sent: ChatEvent = { type: "sent", id: "A", at: 0, text: "status?", to: "Y", label: "AD" };
    const reply = (file: string, at: number, text: string, is_final = true): ChatEvent => ({ type: "reply", id: "A", at, file, seq: null, is_final, text });

    it("shows a follow-up edit in place of the reply it reviewed, keeping the note and the original", () => {
      const [t] = turns([
        sent,
        reply("A.md", 5, "_Shown before review._\n\nTests pass; merged."),
        reply("review-abc.md", 9, "<!-- yoke:quiet -->\n_Reviewer edit: the merge hasn't happened yet_\n\nTests pass; queued to merge.\n\n<!-- yoke:reviews A.md -->"),
      ]);
      expect(t.replies).toHaveLength(1);
      expect(t.replies[0]).toMatchObject({
        at: 5,
        text: "<!-- yoke:quiet -->\nTests pass; queued to merge.",
        review: { note: "the merge hasn't happened yet", original: "Tests pass; merged." },
      });
    });

    it("replaces the note an edit names, even when a later note was shown before its check came back", () => {
      const [t] = turns([
        sent,
        reply("A.1.md", 2, "_Shown before review._\n\nMerged the fix.", false),
        reply("A.2.md", 3, "_Shown before review._\n\nRunning the tests.", false),
        reply("review-x.md", 9, "_Reviewer edit: nothing is merged_\n\nThe fix is ready to merge.\n\n<!-- yoke:reviews A.1.md -->", false),
      ]);
      expect(t.replies.map((r) => [r.text, r.review?.original])).toEqual([
        ["The fix is ready to merge.", "Merged the fix."],
        ["_Shown before review._\n\nRunning the tests.", undefined],
      ]);
    });

    it("leaves an edit as its own reply when it names no reply, or one that wasn't shown before review", () => {
      const unnamed = turns([sent, reply("A.md", 5, "_Shown before review._\n\nDone."), reply("review-x.md", 9, "_Reviewer edit: wrong_\n\nNot done.")])[0];
      expect(unnamed.replies.map((r) => r.text)).toEqual(["_Shown before review._\n\nDone.", "_Reviewer edit: wrong_\n\nNot done."]);
      const unshown = turns([sent, reply("A.md", 5, "Done."), reply("review-x.md", 9, "_Reviewer edit: wrong_\n\nNot done.\n\n<!-- yoke:reviews A.md -->")])[0];
      expect(unshown.replies.map((r) => r.text)).toEqual(["Done.", "_Reviewer edit: wrong_\n\nNot done.\n\n<!-- yoke:reviews A.md -->"]);
    });

    it("reads an edit published with its original", () => {
      const [t] = turns([sent, reply("A.md", 5, "<!-- yoke:urgent -->\nNot merged yet.\n\n_Reviewer edit: overstated_\n\n**Original reply**\n\nMerged.\n\n_Your checklist couldn't be updated._")]);
      expect(t.replies[0]).toMatchObject({
        text: "<!-- yoke:urgent -->\nNot merged yet.\n\n_Your checklist couldn't be updated._",
        review: { note: "overstated", original: "Merged." },
      });
    });

    it("drops an earlier version's notice that no reviewer came, and keeps the answer it was about", () => {
      const gone = "<!-- yoke:quiet -->\nUnreviewed: its reviewer is unavailable.";
      const shown = turns([
        sent,
        reply("A.md", 5, "_Shown before review._\n\nDone."),
        reply("review-a.md", 6, `${gone}\n\n<!-- yoke:reviews A.md -->`),
        { type: "posted", id: "P1", at: 7, file: "p.md", text: "_Shown before review._\n\nDeployed." },
        { type: "posted", id: "reviewp", at: 8, file: "review-p.md", text: `${gone}\n\nReply check for msg-P1.` },
        { type: "posted", id: "P2", at: 9, file: "q.md", text: "Unreviewed: its reviewer is unavailable. That is the text dana saw." },
      ]);
      expect(shown.flatMap((t) => t.replies.map((r) => stripMarkers(r.text)))).toEqual(["Done.", "Deployed.", "Unreviewed: its reviewer is unavailable. That is the text dana saw."]);
    });

    it("folds an edit of a posted message into that message", () => {
      const out = turns([
        { type: "posted", id: "P1", at: 3, file: "p.md", text: "_Shown before review._\n\nDeployed." },
        { type: "posted", id: "review0123456789abcdefghij", at: 8, file: "review-h.md", text: "_Reviewer edit: preview only_\n\nDeployed a preview.\n\nReply check for msg-P1." },
      ]);
      expect(out).toHaveLength(1);
      expect(out[0].replies[0]).toMatchObject({ text: "Deployed a preview.", review: { note: "preview only", original: "Deployed." } });
    });
  });

  it("keys each reply uniquely within its turn, and keeps a reply's key when a late note sorts in ahead of it", () => {
    const sent: ChatEvent = { type: "sent", id: "A", at: 0, text: "hi", to: "Y", label: "AD" };
    const final: ChatEvent = { type: "reply", id: "A", at: 5, file: "A.md", seq: null, is_final: true, text: "done" };
    // One poll stamps every file it finds with the same time.
    const note: ChatEvent = { type: "reply", id: "A", at: 5, file: "A.1.md", seq: 1, is_final: false, text: "working" };
    const before = turns([sent, final])[0].replies.map((r) => r.key);
    const after = turns([sent, final, note])[0].replies;
    expect(after.map((r) => r.text)).toEqual(["working", "done"]);
    expect(after[1].key).toBe(before[0]);
    expect(new Set(after.map((r) => r.key)).size).toBe(2);
  });

  it("keys two bot lines of the same exchange and millisecond apart", () => {
    const bot = (role: "me" | "bot", text: string): ChatEvent => ({ type: "bot", id: "B", at: 7, alias: "grok", role, from: role === "bot" ? "Grok" : "me", text });
    const keys = turns([bot("me", "ask"), bot("bot", "one"), bot("bot", "two")])[0].replies.map((r) => r.key);
    expect(keys).toHaveLength(2);
    expect(new Set(keys).size).toBe(2);
  });


  it("carries the sent group without mixing one recipient's reply or cancellation into the other", () => {
    const events: ChatEvent[] = [
      { type: "sent", id: "a", group_id: "group", at: 0, text: "@ap @dragon hi", to: "I", label: "AP" },
      { type: "sent", id: "b", group_id: "group", at: 1, text: "@ap @dragon hi", to: "Y", label: "Dragon", cook: "dragon" },
      { type: "reply", id: "b", at: 2, file: "b.md", seq: null, is_final: true, text: "hi back" },
      { type: "cancelled", id: "a", at: 3 },
    ];
    const [ap, dragon] = turns(events);
    expect(ap).toMatchObject({ id: "a", group_id: "group", cancelled: true, answered: false, replies: [] });
    expect(dragon).toMatchObject({ id: "b", group_id: "group", answered: true, replies: [{ text: "hi back" }] });
  });

  it("marks a cancelled message, which no longer waits for an answer", () => {
    const sent: ChatEvent = { type: "sent", id: "A", at: 0, text: "hi", to: "P", label: "AD" };
    const [t] = turns([sent, { type: "cancelled", id: "A", at: 5 }]);
    expect([t.cancelled, t.answered, waitState(t, 1), waitState(t, SLOW_MS)]).toEqual([true, false, "cancelled", "cancelled"]);
    // An answer that came anyway still shows as the answer.
    const [late] = turns([sent, { type: "cancelled", id: "A", at: 5 }, { type: "reply", id: "A", at: 6, file: "A.md", seq: null, is_final: true, text: "ok" }]);
    expect(waitState(late, 7)).toBe("answered");
    // A poll that predates the cancel keeps it.
    const cancel: ChatEvent = { type: "cancelled", id: "A", at: 5 };
    expect(mergePolled([sent], [sent, cancel]).thread).toEqual([sent, cancel]);
  });

  it("drops an answer deleted on the project's server, and keeps the others", () => {
    const answer = (n: string): ChatEvent => ({ type: "reply", id: "a", at: 2, file: `server:${n}`, seq: null, is_final: true, text: n });
    const all: ChatEvent[] = [{ type: "sent", id: "a", at: 1, text: "how?", to: "I", label: "AP" }, answer("gone"), answer("kept"), { type: "cancelled", id: "a/server:gone", at: 4, deleted: true }];
    expect(turns(all).map((t) => t.replies.map((r) => r.text))).toEqual([["kept"]]);
  });

  it("drops a reviewer's edit of a Concierge post with the post, or on its own", () => {
    const post = (id: string, text: string): ChatEvent => ({ type: "posted", id, at: 1, file: `${id}.md`, text });
    const shownFirst = "_Shown before review._\n\nas posted";
    const both = [post("p", shownFirst), post("e", "_Reviewer edit: shorter_\n\nas edited\n\nReply check for msg-p.")];
    const without = (id: string): ChatEvent[] => [...both, { type: "cancelled", id, at: 4, deleted: true }];
    const shown = (events: ChatEvent[]) => turns(events).map((t) => t.replies.map((r) => r.text));
    expect(shown(both)[0][0]).toContain("as edited");
    expect(shown(without("e"))).toEqual([[shownFirst]]);
    expect(shown(without("p"))).toEqual([]);
    expect(both.map(goneFrom(without("p")))).toEqual([true, true]);
    expect(both.map(goneFrom(without("e")))).toEqual([false, true]);
    // The deleted edit isn't drawn as the post it corrected.
    expect(drawnPlaces(without("e")).map((d) => d.edit)).toEqual([false, false, false]);
  });

  it("keeps a message answered whose answer was deleted on the project's server", () => {
    const sent: ChatEvent = { type: "sent", id: "a", at: 1, text: "how?", to: "I", label: "AP" };
    const answer: ChatEvent = { type: "reply", id: "a", at: 2, file: "r1.md", seq: 0, is_final: true, text: "a secret" };
    const all = turns([sent, answer, { type: "cancelled", id: "a/r1.md", at: 9, deleted: true }]);
    expect(all[0].replies).toEqual([]);
    expect(waitState(all[0], 20 * 60_000)).toBe("answered");
    expect(oldestWaiting(all, "I", 20 * 60_000)).toBe(null);
    expect(canDelete(all, HOST, 100)).toBe(false);
    // One that only said it was under way answered nothing.
    const under = turns([sent, { ...answer, is_final: false }, { type: "cancelled", id: "a/r1.md", at: 9, deleted: true }]);
    expect(under[0].answered).toBe(false);
  });

  it("numbers each answer in test-fixtures/answer-places.json as the Mac does", () => {
    const shown = turns(answerPlaces.events as ChatEvent[]).flatMap((t) => t.replies.map((r, n) => [r.key.split("|")[2], `${t.id}#${n}`]));
    expect(Object.fromEntries(shown)).toEqual(answerPlaces.places);
  });

  it("drops a reviewer's edit of an answer with the answer", () => {
    const reply = (file: string, text: string): ChatEvent => ({ type: "reply", id: "a", at: 2, file, seq: 0, is_final: true, text });
    const events: ChatEvent[] = [{ type: "sent", id: "a", at: 1, text: "how?", to: "I", label: "AP" }, reply("r1.md", "_Shown before review._\n\na secret"), reply("r2.md", "_Reviewer edit: shorter_\n\nthe secret\n\n<!-- yoke:reviews r1.md -->"), { type: "cancelled", id: "a/r1.md", at: 9, deleted: true }];
    expect(turns(events).map((t) => t.replies)).toEqual([[]]);
    expect(events.slice(0, 3).map(goneFrom(events))).toEqual([false, true, true]);
  });

  it("drops a message its sender deleted, for everyone, and only that one", () => {
    const events: ChatEvent[] = [
      { type: "sent", id: "a", group_id: "g", at: 0, text: "@ap @dragon hi", to: "I", label: "AP" },
      { type: "sent", id: "b", group_id: "g", at: 1, text: "@ap @dragon hi", to: "Y", label: "Dragon", cook: "dragon" },
      { type: "sent", id: "c", at: 2, text: "keep me", to: "I", label: "AP" },
      { type: "sent", id: "d", at: 3, text: "only cancelled", to: "I", label: "AP" },
      { type: "cancelled", id: "a", at: 4, deleted: true },
      { type: "cancelled", id: "b", at: 4, deleted: true },
      { type: "cancelled", id: "d", at: 4 },
    ];
    expect(turns(events).map((t) => [t.id, !!t.cancelled])).toEqual([["c", false], ["d", true]]);
    // A delete that stopped after one send of a group leaves the message showing, the rest open.
    const partway = events.filter((e) => !(e.type === "cancelled" && e.id === "b"));
    expect(turns(partway).map((t) => [t.id, !!t.cancelled])).toEqual([["a", true], ["b", false], ["c", false], ["d", true]]);
  });

  it("lets the owner delete their own message only while no agent has replied to any send of it", () => {
    const now = 1_000;
    const mine = (id: string, extra: Partial<ChatEvent> = {}): ChatEvent => ({ type: "sent", id, group_id: "g", at: 0, text: "hi", to: "I", label: "AP", ...extra } as ChatEvent);
    const group = (more: ChatEvent[] = []) => turns([mine("a"), mine("b", { cook: "dragon" }), ...more]);
    expect(canDelete(group(), HOST, now)).toBe(true);
    // The front desk's receipt is a note, not an agent's reply.
    const receipt: ChatEvent = { type: "reply", id: "b", at: 1, file: "b.md", seq: null, is_final: false, text: "<!-- yoke:front-desk-receipt -->Passed on." };
    expect(canDelete(group([receipt]), HOST, now)).toBe(true);
    for (const after of [
      { type: "reply", id: "b", at: 1, file: "b.md", seq: 1, is_final: false, text: "On it." },
      { type: "reply", id: "a", at: 1, file: "a.md", seq: null, is_final: true, text: "Done." },
      { type: "cancelled", id: "a", at: 1 },
    ] as ChatEvent[]) expect(canDelete(group([after]), HOST, now)).toBe(false);
    // Someone else's message, an invited person's own, or one past the day isn't theirs to delete here.
    const guest: Author = { role: "guest", id: "g1", name: "Lena" };
    expect(canDelete(group(), guest, now)).toBe(false);
    expect(canDelete(turns([mine("x", { author: guest })]), guest, now)).toBe(false);
    expect(canDelete(group(), HOST, 24 * 60 * 60 * 1000)).toBe(false);
    expect(canDelete([], HOST, now)).toBe(false);
    // A delete that stopped after one send can be finished; once all are deleted there's nothing left.
    expect(canDelete(group([{ type: "cancelled", id: "a", at: 1, deleted: true }]), HOST, now)).toBe(true);
    const both = group([{ type: "cancelled", id: "a", at: 1, deleted: true }]).map((t) => ({ ...t, deleted: true }));
    expect(canDelete(both, HOST, now)).toBe(false);
  });

  it("makes a posted message its own answered turn that isn't the viewer's", () => {
    const events: ChatEvent[] = [
      { type: "sent", id: "A", at: 1, text: "hi", to: "P", label: "AD" },
      { type: "posted", id: "X", at: 2, file: "research.md", text: "Research done." },
      { type: "reply", id: "A", at: 3, file: "A.md", seq: null, is_final: true, text: "hello" },
    ];
    const [a, x] = turns(events);
    expect(a.replies.map((r) => r.text)).toEqual(["hello"]);
    expect(x).toMatchObject({ id: "X", text: "", posted: true, answered: true, replies: [{ text: "Research done.", isFinal: true }] });
    expect(isMine(x, HOST)).toBe(false);
    expect(mergePolled(events, [events[1]]).grew).toBe(true);
    expect(mergePolled(events, events).grew).toBe(false);
  });

  const sent = (id: string, at: number): ChatEvent => ({ type: "sent", id, at, text: "q", to: "Y", label: "AD" });
  const reply = (id: string, at: number, is_final: boolean): ChatEvent => ({
    type: "reply", id, at, file: `${id}${is_final ? "" : `.${at}`}.md`, seq: is_final ? null : at, is_final, text: `r${at}`,
  });

  it("groups replies under their message, progress first", () => {
    const t = turns([sent("A", 1), sent("B", 2), reply("A", 9, true), reply("A", 5, false), reply("B", 6, false)]);
    expect(t.map((x) => [x.id, x.answered, x.replies.map((r) => r.text)])).toEqual([
      ["A", true, ["r5", "r9"]],
      ["B", false, ["r6"]],
    ]);
  });
  it("folds a bot exchange into one answered turn with replies and notes", () => {
    const bot = (role: "me" | "bot" | "note", at: number, text: string): ChatEvent => ({ type: "bot", id: "B", at, alias: "grok", role, from: role === "bot" ? "Grok" : "me", text });
    const [t] = turns([bot("me", 1, "@grok hi"), bot("note", 2, "No reply yet."), bot("bot", 3, "Hey")]);
    expect(t).toMatchObject({ bot: "grok", label: "@grok", answered: true, text: "@grok hi" });
    expect(t.replies.map((r) => [r.text, r.from, r.note])).toEqual([["No reply yet.", "me", true], ["Hey", "Grok", false]]);
  });
  it("reads a message with no author as the host's, and draws \"me\" per viewer", () => {
    const sam: Author = { id: "m1", name: "Sam", role: "guest" };
    const by = (id: string, author: Author): ChatEvent => ({ type: "sent", id, at: 2, text: "q", to: "Y", label: "AD", author });
    const [old, fromSam, fromPat] = turns([sent("A", 1), by("B", sam), by("C", { name: "Pat", role: "host" })]);
    expect(old.author).toEqual(HOST);
    expect([old, fromSam, fromPat].map((t) => isMine(t, HOST))).toEqual([true, false, true]);
    expect([old, fromSam, fromPat].map((t) => isMine(t, sam))).toEqual([false, true, false]);
    expect(isMine(fromSam, { id: "m2", name: "Alex", role: "guest" })).toBe(false);
    // Two guests may share a name; the member id tells them apart.
    expect(isMine(fromSam, { id: "m2", name: "Sam", role: "guest" })).toBe(false);
    expect([old, fromSam, fromPat].map((t) => authorName(t.author))).toEqual(["Owner", "Sam", "Pat"]);
    // Someone invited is an Owner, Collaborator or Viewer, never a "guest", even with no name.
    expect(authorName({ id: "m9", name: " ", role: "guest" })).toBe("Invited person");
    expect([authorPlace(HOST), authorPlace({ id: "m9", name: "Sam", role: "guest" })]).toEqual(["owner", "invited"]);
    const [meGuest] = turns([by("D", { id: "m3", name: "me", role: "guest" })]);
    expect(isMine(meGuest, HOST)).toBe(false);
  });
  it("shows Yoke's notice to an agent as Yoke's, answered from the start and no one's own", () => {
    const yoke: Author = { name: "Yoke", role: "notice" };
    const [notice] = turns([{ type: "sent", id: "N", at: 1, text: "@fern task-1 (Ship it) is done.", to: "Y", label: "fern", cook: "fern", author: yoke }]);
    expect([authorName(notice.author), authorPlace(notice.author), notice.answered, isMine(notice, HOST)]).toEqual(["Yoke", "automatic", true, false]);
  });
  it("shows a reply file recorded twice only once", () => {
    const r = reply("A", 9, true);
    expect(turns([sent("A", 1), r, r])[0].replies).toHaveLength(1);
  });
  it("is slow after ten minutes without an answer", () => {
    const [t] = turns([sent("A", 0)]);
    expect(waitState(t, SLOW_MS - 1)).toBe("working");
    expect(waitState(t, SLOW_MS)).toBe("slow");
  });
  it("formats elapsed time", () => {
    expect(elapsed(45_000)).toBe("45 s");
    expect(elapsed(72_000)).toBe("1 min 12 s");
    expect(elapsed(3_780_000)).toBe("1 h 3 min");
  });
});

describe("splitBeadIds", () => {
  const known = new Set(["yoke-7k2", "yoke-7k2.4"]);
  it("marks whole known ids, longest first, and leaves the rest", () => {
    expect(splitBeadIds("Done: yoke-7k2.4, under yoke-7k2. Not yoke-7k2x or yoke-9.", known)).toEqual([
      { text: "Done: ", bead: false },
      { text: "yoke-7k2.4", bead: true },
      { text: ", under ", bead: false },
      { text: "yoke-7k2", bead: true },
      { text: ". Not yoke-7k2x or yoke-9.", bead: false },
    ]);
  });
  it("leaves text with no known ids alone", () => {
    expect(splitBeadIds("nothing here", known)).toEqual([{ text: "nothing here", bead: false }]);
  });
});

describe("mergePolled", () => {
  const sent = (id: string): ChatEvent => ({ type: "sent", id, at: 1, text: "q", to: "Y", label: "AD" });
  const bot = (role: "me" | "bot", at: number): ChatEvent => ({ type: "bot", id: "B", at, alias: "grok", role, from: "", text: "x" });
  const reply: ChatEvent = { type: "reply", id: "A", at: 2, file: "A.md", seq: null, is_final: true, text: "ok" };

  it("keeps lines shown here that the snapshot lacks", () => {
    const { thread, grew } = mergePolled([sent("A")], [sent("A"), bot("me", 5), bot("bot", 6)]);
    expect(thread).toEqual([sent("A"), bot("me", 5), bot("bot", 6)]);
    expect(grew).toBe(false);
  });
  it("keeps a second same-key line the snapshot lacks", () => {
    const { thread, grew } = mergePolled([bot("bot", 6)], [bot("bot", 6), bot("bot", 6)]);
    expect(thread).toHaveLength(2);
    expect(grew).toBe(false);
  });
  it("grows when the snapshot brings a reply, without duplicating", () => {
    const { thread, grew } = mergePolled([sent("A"), bot("me", 5), reply], [sent("A"), bot("me", 5)]);
    expect(thread).toEqual([sent("A"), bot("me", 5), reply]);
    expect(grew).toBe(true);
  });
});

describe("mayNameBeads", () => {
  it("spots ids with the project's prefix, digits or not", () => {
    const known = ["yoke-7k2", "yoke-7k2.4"];
    expect(mayNameBeads("filed yoke-abc", known)).toBe(true);
    expect(mayNameBeads("a well-known thing", known)).toBe(false);
    expect(mayNameBeads("filed yoke-abc.", known)).toBe(true);
  });
  it("reads a hyphenated run after an id as one token, like the chips do", () => {
    expect(beadIdsIn("filed yoke-abc-style fix", ["yoke-abc"])).toEqual([]);
    expect(mayNameBeads("filed yoke-abc-style fix", ["yoke-abc"])).toBe(true);
  });
  it("skips ids it already knows", () => {
    expect(mayNameBeads("yoke-7k2.4 is in progress under yoke-7k2", ["yoke-7k2", "yoke-7k2.4"])).toBe(false);
  });
  it("with no beads known, wants a digit in the suffix", () => {
    expect(mayNameBeads("see yoke-7k2", [])).toBe(true);
    expect(mayNameBeads("a well-known thing", [])).toBe(false);
    expect(mayNameBeads("on 2026-12-10", [])).toBe(false);
  });
});

describe("queuedBehind", () => {
  const sam: Author = { id: "m1", name: "Sam", role: "guest" };
  const sent = (id: string, at: number, author?: Author, cook?: string): ChatEvent => ({ type: "sent", id, at, text: id, to: "P", label: "AD", author, ...(cook ? { cook } : {}) });
  const done = (id: string): ChatEvent => ({ type: "reply", id, at: 0, file: `${id}.md`, seq: null, is_final: true, text: "ok" });
  const mine = (id: string, at: number, cook?: string) => ({ id, at, to: "P", ...(cook ? { cook } : {}) });
  const MIN = 60 * 1000;

  it("names the earliest unanswered message someone else sent the same agent first", () => {
    const all = turns([sent("a", 1), done("a"), sent("b", 2), sent("c", 3, sam), sent("d", 4)]);
    expect(queuedBehind(all, mine("c", 3), sam, 10)?.id).toBe("b");
  });

  it("is nothing when the way is clear, or what waits is the viewer's own or a day old", () => {
    expect(queuedBehind(turns([sent("a", 1), done("a"), sent("c", 3, sam)]), mine("c", 3), sam, 10)).toBeNull();
    expect(queuedBehind(turns([sent("b", 2, sam), sent("c", 3, sam)]), mine("c", 3), sam, 10)).toBeNull();
    expect(queuedBehind(turns([sent("b", 2)]), { at: 3, to: "P" }, sam, 2 + 24 * 60 * 60 * 1000)).toBeNull();
  });

  it("doesn't blame a message to another agent", () => {
    // DROdio's message waits on the Build agent; Sam's goes to the project's lead.
    const all = turns([sent("b", 2, undefined, "build"), sent("c", 3, sam)]);
    expect(queuedBehind(all, mine("c", 3), sam, 10)).toBeNull();
    // Nor, the other way round, a lead's message for one to an agent.
    expect(queuedBehind(turns([sent("b", 2), sent("c", 3, sam, "build")]), mine("c", 3, "build"), sam, 10)).toBeNull();
  });

  it("doesn't blame a request the lead already handed off", () => {
    const receipt: ChatEvent = { type: "reply", id: "b", at: 2, file: "b.1.md", seq: 1, is_final: false, text: "<!-- yoke:front-desk-receipt -->\nHanded to Build" };
    expect(queuedBehind(turns([sent("b", 2), receipt, sent("c", 3, sam)]), mine("c", 3), sam, 10)).toBeNull();
    // Back with the lead only after Sam's was sent, it is behind Sam's.
    const found: ChatEvent = { type: "reply", id: "b", at: 4, file: "found.md", seq: null, is_final: false, text: "Found it", from: "researcher-1" };
    expect(queuedBehind(turns([sent("b", 2), receipt, sent("c", 3, sam), found]), mine("c", 3), sam, 10)).toBeNull();
    expect(queuedBehind(turns([sent("b", 2), receipt, found, sent("c", 5, sam)]), mine("c", 5), sam, 10)?.id).toBe("b");
    // Its ten minutes count from the findings.
    const late = [sent("b", 2), receipt, { ...found, at: 15 * MIN }, sent("c", 16 * MIN, sam)];
    expect(queuedBehind(turns(late), mine("c", 16 * MIN), sam, 17 * MIN)?.id).toBe("b");
    expect(queuedBehind(turns(late), mine("c", 16 * MIN), sam, 26 * MIN)).toBeNull();
  });

  it("doesn't blame a stale message: one past the 10 minutes the thread calls slow, or one the agent has moved past", () => {
    const now = 30 * MIN;
    expect(queuedBehind(turns([sent("b", 5 * MIN), sent("c", 29 * MIN, sam)]), mine("c", 29 * MIN), sam, now)).toBeNull();
    // The agent answered a later message, so the earlier unanswered one isn't ahead of Sam's.
    expect(queuedBehind(turns([sent("b", 2), sent("x", 3), done("x"), sent("c", 4, sam)]), mine("c", 4), sam, 10)).toBeNull();
  });

  it("doesn't blame a message that needs no answer, as a reaction", () => {
    const all = turns([sent("b", 2), sent("c", 3, sam)]);
    expect(queuedBehind(all, mine("c", 3), sam, 10, (t) => t.id === "b")).toBeNull();
  });

  it("is nothing for a message whose agent isn't known yet, as one still in the outbox", () => {
    expect(queuedBehind(turns([sent("b", 2)]), { at: 9 }, sam, 10)).toBeNull();
  });
});

describe("pickupConfirmed", () => {
  const yoke = (id: string, text = "note"): ChatEvent => ({ type: "agent_chat", id, at: 2, from: { name: "Yoke", project: "p" }, to: { name: "you", project: "p" }, reply_to: "m1", is_final: false, text } as never);
  const reply = (text: string): ChatEvent => ({ type: "reply", id: "m1", at: 2, file: "m1.1.md", seq: 1, is_final: false, text });
  const mine = (file: string): ChatEvent => ({ ...(yoke("a1") as object), from: { name: "AD", project: "p" }, file } as never);

  it("is a progress reply, the agent's own line, or Yoke's pickup note, whichever came last", () => {
    expect(pickupConfirmed([reply("Looking now")], "m1")).toBe(true);
    expect(pickupConfirmed([mine("a1.md")], "m1")).toBe(true);
    expect(pickupConfirmed([yoke("picked-up-m1")], "m1")).toBe(true);
    expect(pickupConfirmed([yoke("picked-up-m1"), yoke("not-picked-up-m1", "<!-- yoke:needs-answer -->\nNot picked up")], "m1")).toBe(false);
    expect(pickupConfirmed([reply("Looking now"), yoke("not-picked-up-m1", "<!-- yoke:needs-answer -->\nNot picked up")], "m1")).toBe(false);
  });

  it("isn't a progress reply the agent has since moved past, by answering a later message to it", () => {
    const sent = (id: string, at: number, cook?: string): ChatEvent => ({ type: "sent", id, at, text: id, to: "p", label: "AD", ...(cook ? { cook } : {}) });
    const done = (id: string): ChatEvent => ({ type: "reply", id, at: 4, file: `${id}.md`, seq: null, is_final: true, text: "ok" });
    expect(pickupConfirmed([sent("m1", 1), reply("Looking now"), sent("m2", 3), done("m2")], "m1")).toBe(false);
    expect(pickupConfirmed([sent("m1", 1), yoke("picked-up-m1"), sent("m2", 3), done("m2")], "m1")).toBe(false);
    // A later message still waiting, or one answered by another agent, says nothing about m1.
    expect(pickupConfirmed([sent("m1", 1), reply("Looking now"), sent("m2", 3)], "m1")).toBe(true);
    expect(pickupConfirmed([sent("m1", 1), reply("Looking now"), sent("m2", 3, "build"), done("m2")], "m1")).toBe(true);
  });

  it("leaves Yoke's note that it cut the ticket short unsure, not confirmed", () => {
    const cut = yoke("cut-short-m1", "<!-- yoke:needs-answer -->\nAD isn't working on your message.");
    expect(pickupConfirmed([reply("Looking now"), cut], "m1")).toBe(false);
    expect(pickupUnsure([reply("Looking now"), cut], "m1")).toBe(true);
    expect(pickupUnsure([cut, reply("Looking now")], "m1")).toBe(false);
    expect(pickupUnsure([yoke("not-picked-up-m1", "<!-- yoke:needs-answer -->\nNot picked up")], "m1")).toBe(false);
    expect(pickupUnsure([], "m1")).toBe(false);
  });

  it("isn't the front desk's handoff receipt, or nothing at all", () => {
    expect(pickupConfirmed([reply("<!-- yoke:front-desk-receipt -->\nHanded to Build")], "m1")).toBe(false);
    expect(pickupConfirmed([], "m1")).toBe(false);
  });
});

describe("answers marked as room conversation", () => {
  const reply = (file: string, text: string, is_final = true): ChatEvent => ({ type: "reply", id: "m", at: 1, file, seq: null, is_final, text });
  const marked = `${ROOM_MARKER}\nSounds like a phone call; ignoring it.`;

  it("hides the marker and leaves other text alone", () => {
    expect(isRoomConversation(marked)).toBe(true);
    expect(stripMarkers(marked)).toBe("Sounds like a phone call; ignoring it.");
    expect(stripMarkers("Done. " + ROOM_MARKER)).toBe("Done. ");
    expect(isRoomConversation("Done.")).toBe(false);
  });

  it("finds final answers to the viewer's own messages that begin with the marker, each once", () => {
    const sent = (id: string, author?: Author): ChatEvent => ({ type: "sent", id, at: 0, text: "x", to: "p", label: "C", ...(author ? { author } : {}) });
    const ans = (id: string, file: string, text: string, is_final = true): ChatEvent => ({ ...reply(file, text, is_final), id } as ChatEvent);
    const guest: Author = { name: "Sam", role: "guest", id: "g1" };
    const b = ans("m", "b.md", marked);
    const events = [sent("m"), b, b, ans("m", "c.1.md", marked, false), ans("m", "d.md", "Fixed it."), sent("g", guest), ans("g", "g.md", marked)];
    expect([...roomConversationKeys(events, HOST)]).toEqual(["reply|m|b.md"]);
    // The guest's own view counts the answer to their message, not the host's.
    expect([...roomConversationKeys(events, guest)]).toEqual(["reply|g|g.md"]);
  });
});

describe("notFiled", () => {
  const ask = "Make the board load faster on big projects";
  const answered = (text: string, ...replies: string[]): ChatEvent[] => [
    { type: "sent", id: "m", at: 1, text, to: "Y", label: "AD" },
    ...replies.map((r, i): ChatEvent => ({ type: "reply", id: "m", at: 2 + i, file: `m.${i}.md`, seq: null, is_final: i === replies.length - 1, text: r })),
  ];
  const check = (events: ChatEvent[], known: string[] = ["yoke-7k2"]) => notFiled(turns(events)[0], known);

  it("flags an answered ask whose replies name no bead", () => {
    expect(check(answered(ask, "Looking into it.", "Done: the board now pages."))).toBe(true);
  });
  it("is satisfied by any reply naming a bead, known or new", () => {
    expect(check(answered(ask, "Filed as yoke-7k2."))).toBe(false);
    expect(check(answered(ask, "On it, yoke-9zz.", "Done."))).toBe(false);
    expect(check(answered(ask, "Filed yoke-abc.1."), [])).toBe(false);
  });
  it("waits for the answer", () => {
    expect(check([answered(ask, "Looking into it.")[0], { type: "reply", id: "m", at: 2, file: "m.1.md", seq: 1, is_final: false, text: "Looking." }])).toBe(false);
  });
  it("skips questions, short messages, bare approvals and room conversation", () => {
    for (const text of ["What is left on the board today?", "fix the build", "Yes, do it please", "ok go ahead with that", "Thanks, that looks great!"]) {
      expect(check(answered(text, "Sure.")), text).toBe(false);
    }
    expect(check(answered(ask, `${ROOM_MARKER}\nNot for me.`))).toBe(false);
  });
  it("skips drag to ask's opening question, which asks for no work", () => {
    const events = answered(OPENING_QUESTION, "That's the Board's filter bar.");
    (events[0] as { context?: string }).context = "[yoke-context]\n- board: filter bar";
    expect(check(events)).toBe(false);
  });
  it("flags a short ask that opens with an approval word", () => {
    for (const text of ["Please add dark mode to settings", "Go fix the board layout bug", "Sure, add an export button too", "Great, now rename the tab to Board", "Perfect. Also make the header sticky", "Yes, but don't touch the sidebar"]) {
      expect(check(answered(text, "Done.")), text).toBe(true);
    }
  });
  it("is satisfied by a bead that cites the message, though no reply names it", () => {
    expect(notFiled(turns(answered(ask, "Done: the board now pages."))[0], ["yoke-7k2"], ["yoke-7k2"])).toBe(false);
  });
  it("skips bot exchanges", () => {
    const t = turns([{ type: "bot", id: "b", at: 1, alias: "grok", role: "me", from: "", text: ask }])[0];
    expect(notFiled(t, [])).toBe(false);
  });
});

describe("beadMentions", () => {
  const me = { kind: "host", id: "h", name: "DROdio", role: "host" };
  const ev = (o: object) => o as never;
  const events = [
    ev({ type: "sent", id: "m1", at: 10, text: "is yoke-7k2 done? not yoke-7k2.4", to: "p", label: "AD", author: me }),
    ev({ type: "reply", id: "m1", at: 20, file: "a", seq: null, is_final: true, text: `${ROOM_MARKER}\nyoke-7k2 shipped.` }),
    ev({ type: "sent", id: "m2", at: 30, text: "and yoke-7k2.4?", to: "p", label: "AD", author: me }),
    ev({ type: "reply", id: "m2", at: 40, file: "b", seq: null, is_final: true, text: "Not yet." }),
    ev({ type: "posted", id: "m3", at: 50, text: `Started yoke-7k2 follow-up. ${"word ".repeat(40)}`, label: "AD" }),
  ];

  it("finds the messages and replies that name the id, whole ids only, newest first", () => {
    const found = beadMentions(turns(events), "yoke-7k2");
    expect(found.map((m) => m.key)).toEqual(["m3#0", "m1#0", "m1"]);
    expect(found[2]).toEqual({ key: "m1", at: 10, text: "is yoke-7k2 done? not yoke-7k2.4" });
    expect(found[1].text).toBe("yoke-7k2 shipped.");
    expect(found[0].text).toBe(`Started yoke-7k2 follow-up. ${"word ".repeat(40)}`);
    expect(beadMentions(turns(events), "yoke-7k2.4").map((m) => m.key)).toEqual(["m2", "m1"]);
    expect(beadMentions(turns(events), "yoke-zzz")).toEqual([]);
  });

  it("finds messages that write the id by kind (task-7k2, epic-7k2) as the chat pills them", () => {
    const typed = [
      ev({ type: "sent", id: "t1", at: 10, text: "what about task-7k2?", to: "p", label: "AD", author: me }),
      ev({ type: "reply", id: "t1", at: 20, file: "a", seq: null, is_final: true, text: "Filed epic-7k2.4 and task-7k2 for this." }),
      ev({ type: "sent", id: "t2", at: 30, text: "unrelated 7k2 talk", to: "p", label: "AD", author: me }),
    ];
    const found = beadMentions(turns(typed), "yoke-7k2");
    expect(found.map((m) => m.key)).toEqual(["t1#0", "t1"]);
    expect(beadMentions(turns(typed), "yoke-7k2.4").map((m) => m.key)).toEqual(["t1#0"]);
  });

  it.each([
    ["in bold", "**Done: yoke-7k2** with `npm test` green", true],
    ["in code", "see `yoke-7k2`", true],
    ["in a heading", "## Plan for yoke-7k2\nShip it.", true],
    ["in a fenced block", "Run:\n```sh\nbd show yoke-7k2\n```", true],
    ["in a quote", "> yoke-7k2 is next", true],
    ["in a table", "| Task |\n| --- |\n| yoke-7k2 |", true],
    ["in a link's words", "see [the PR for yoke-7k2](https://x.y/pull/9) now", true],
    ["at the end of a list item, whatever the next starts with", "- yoke-7k2\n- .4 of the way", true],
    ["after a longer id that starts the same", "yoke-7k2.4 first, then yoke-7k2 itself", true],
    ["only as the start of a longer id", "1. first\n2. then yoke-7k2.4", false],
  ])("counts an id %s", (_, text, named) => {
    const said = turns([ev({ type: "sent", id: "m5", at: 1, text, to: "p", label: "AD", author: me })]);
    expect(beadMentions(said, "yoke-7k2")).toHaveLength(named ? 1 : 0);
  });

  it("counts an id in the words, even in _emphasis_, but not one only in a link's address", () => {
    const said = (text: string) => beadMentions(turns([ev({ type: "sent", id: "m3", at: 1, text, to: "p", label: "AD", author: me })]), "yoke-7k2");
    expect(said("shipped _yoke-7k2_ today")).toHaveLength(1);
    expect(said("merged [the PR](https://x.y/yoke-7k2)")).toEqual([]);
  });

  it("skips status lines", () => {
    const noted = turns(events);
    expect(beadMentions([{ ...noted[1], replies: [{ key: "bot|m2|note|1", at: 1, text: "yoke-7k2.4 working", isFinal: false, note: true }] }], "yoke-7k2.4").map((m) => m.key)).toEqual(["m2"]);
  });
});

describe("messages that wait on the person's answer", () => {
  const sent = (id: string, at: number, author?: Author): ChatEvent => ({ type: "sent", id, at, text: "q", to: "p", label: "Concierge", author });
  const reply = (id: string, at: number, text: string, is_final = true): ChatEvent => ({ type: "reply", id, at, file: `${id}.md`, seq: null, is_final, text });
  const ask = `${NEEDS_ANSWER_MARKER}\nWhich account should I bill?`;

  it("hides the marker, alone or after the room marker", () => {
    expect(needsAnswer(ask)).toBe(true);
    expect(stripMarkers(ask)).toBe("Which account should I bill?");
    expect(stripMarkers(`${ROOM_MARKER}\n${ask}`)).toBe("Which account should I bill?");
    expect(needsAnswer(`${ROOM_MARKER}\n${ask}`)).toBe(true);
    expect(needsAnswer("Done. " + NEEDS_ANSWER_MARKER)).toBe(false);
  });

  it("strips every internal marker after a paused review notice or between words", () => {
    const text = `_Unreviewed: reply review is paused._\n\nBody\n${ROOM_MARKER}\ntext\n<!-- yoke:agent-chat -->\n${NEEDS_ANSWER_MARKER}`;
    expect(needsAnswer(text)).toBe(true);
    expect(isRoomConversation(text)).toBe(true);
    expect(stripMarkers(text)).toBe("Body\n\ntext\n\n");
    expect(needsAnswer("```html\n" + NEEDS_ANSWER_MARKER + "\n```")).toBe(false);
    expect(stripMarkers("Body\n<!-- yoke:agent-chat\nKeep this message.")).toBe("Body\n<!-- yoke:agent-chat\nKeep this message.");
    for (const example of ["`" + NEEDS_ANSWER_MARKER + "`", "~~~\n" + NEEDS_ANSWER_MARKER + "\n~~~", "```\n" + NEEDS_ANSWER_MARKER, "`example` " + NEEDS_ANSWER_MARKER]) expect(needsAnswer(example)).toBe(false);
    expect(needsAnswer("```\nexample\n```\n" + NEEDS_ANSWER_MARKER)).toBe(true);
  });

  it("names which agent each waiting question came from: the cook asked, else the Concierge", () => {
    const toCook: ChatEvent = { type: "sent", id: "c", at: 1, text: "q", to: "p", label: "app", cook: "app" };
    const posted: ChatEvent = { type: "posted", id: "o1", at: 5, file: "o1.md", text: ask };
    const bot: ChatEvent = { type: "bot", id: "b", at: 6, alias: "grok", role: "bot", from: "Grok", text: ask };
    expect([...askers([toCook, sent("m", 2), reply("c", 3, ask), bot], HOST, new Set())]).toEqual(["app"]);
    expect([...askers([sent("m", 1), reply("m", 2, ask)], HOST, new Set())]).toEqual([CONCIERGE]);
    expect([...askers([toCook, posted], HOST, new Set())]).toEqual([CONCIERGE]);
    // Answered by writing again, or never marked: no one waits.
    expect(askers([toCook, reply("c", 3, ask), sent("n", 4)], HOST, new Set()).size).toBe(0);
    expect(askers([toCook, reply("c", 3, "Done.")], HOST, new Set()).size).toBe(0);
    // An answer whose message isn't in the thread: not guessed at.
    expect(askers([reply("gone", 3, ask)], HOST, new Set()).size).toBe(0);
  });

  it("lists each agent's waiting questions oldest first", () => {
    const toCook: ChatEvent = { type: "sent", id: "c", at: 1, text: "q", to: "p", label: "app", cook: "app" };
    const posted = (id: string, at: number): ChatEvent => ({ type: "posted", id, at, file: `${id}.md`, text: ask });
    const by = asksByAsker([toCook, posted("o1", 2), reply("c", 3, ask), posted("o2", 4)], HOST, new Set());
    expect(by.get(CONCIERGE)!.map((e) => e.id)).toEqual(["o1", "o2"]);
    expect(by.get("app")!.map((e) => e.id)).toEqual(["c"]);
  });

  describe("once the message that answered is deleted", () => {
    const question: ChatEvent = { type: "posted", id: "Q", at: 1, file: "q.md", text: ask };
    const line: ChatEvent = { type: "agent_chat", id: "L", at: 1, from: { name: "eng1", project: "p" }, to: { name: "you", project: "p" }, text: ask, file: "l.md", is_final: true };
    const answer = (id: string, cook?: string): ChatEvent => ({ type: "sent", id, group_id: "g", at: 2, text: "The usual one.", to: "p", label: cook ?? "Concierge", ...(cook ? { cook } : {}) });
    const dropped = (id: string): ChatEvent => ({ type: "cancelled", id, at: 3, deleted: true });
    const ids = (events: ChatEvent[], viewer: Author = HOST) => waitingAsks(events, viewer, new Set(["eng1"])).map((e) => e.id);

    it("asks again, and stays settled by an answer that stays", () => {
      expect(ids([question, answer("a")])).toEqual([]);
      expect(ids([question, answer("a"), dropped("a")])).toEqual(["Q"]);
      expect(ids([question, answer("a"), { ...answer("b"), group_id: "h", at: 2.5 } as ChatEvent, dropped("a")])).toEqual([]);
      // Stopping the work on it isn't taking it back.
      expect(ids([question, answer("a"), { type: "cancelled", id: "a", at: 3 }])).toEqual([]);
    });

    it("asks again after a message to several agents only once every send of it is deleted", () => {
      const both = [question, line, answer("a"), answer("b", "eng1")];
      expect(ids(both)).toEqual([]);
      expect(ids([...both, dropped("a")])).toEqual([]);
      expect(ids([...both, dropped("a"), dropped("b")])).toEqual(["L", "Q"]);
    });

    it("asks an invited person again by their own message, not the owner's", () => {
      const sam: Author = { role: "guest", id: "u_sam", name: "Sam" };
      const theirs = { ...answer("s"), group_id: "s", author: sam } as ChatEvent;
      expect(ids([question, theirs, answer("a"), dropped("a")], sam)).toEqual([]);
      expect(ids([question, theirs, answer("a"), dropped("s")], sam)).toEqual(["Q"]);
    });

    it("doesn't ask about a pause again: the agents went on at the host's word", () => {
      const paused: ChatEvent = { type: "posted", id: "y1", at: 1, file: "agent-thread-paused-0a1b2c3d4e5f6071.md", text: `${NEEDS_ANSWER_MARKER}\n**Agents paused, waiting for you.**` };
      const events = [paused, answer("a"), dropped("a")];
      expect([ids(events), agentsPaused(events)]).toEqual([[], false]);
    });
  });

  it("tells Yoke's own note that the agents' thread is paused from a question the Concierge asked", () => {
    const paused: ChatEvent = { type: "posted", id: "y1", at: 1, file: "agent-thread-paused-0a1b2c3d4e5f6071.md", text: `${NEEDS_ANSWER_MARKER}\n**Agents paused, waiting for you.**` };
    const asked: ChatEvent = { type: "posted", id: "o1", at: 2, file: "o1.md", text: ask };
    expect(askers([paused], HOST, new Set()).size).toBe(0);
    expect([...askers([paused, asked], HOST, new Set())]).toEqual([CONCIERGE]);
    // Nor is it one of the questions the Concierge's row counts.
    expect(asksByAsker([paused, asked], HOST, new Set()).get(CONCIERGE)!.map((e) => e.id)).toEqual(["o1"]);
    // A post the Concierge gave a like name is still its question.
    const named: ChatEvent = { ...asked, file: "agent-thread-paused-question.md" };
    expect([[...askers([named], HOST, new Set())], agentsPaused([named])]).toEqual([[CONCIERGE], false]);
    // The note still waits on the person in the chat, and only their own word clears it.
    const settled: ChatEvent = { type: "posted", id: "o2", at: 3, file: "o2.md", text: "Done.\n<!-- yoke:resolved msg-y1 -->" };
    expect(waitingOnYou([paused, settled], HOST, new Set())).toBe(1);
    // The agents go on once the host writes, by the rule the backend releases their posts by.
    const box: ChatEvent = { type: "agent_chat", id: "h1", at: 4, from: { name: "Ana", project: "p", person: true }, to: { name: "AD", project: "p" }, text: "@AD go on" };
    const steer: ChatEvent = { type: "steered", id: "s1", at: 4, text: "go on", to: "p", label: "app", cook: "app", entered: true };
    const toBot: ChatEvent = { type: "bot", id: "b1", at: 4, alias: "grok", role: "me", from: "", text: "go on" };
    const toPerson = { ...sent("d", 4), text: "@Dana look at this", unwatched: true } as ChatEvent;
    for (const e of [sent("n", 4), box, steer, toBot, toPerson]) expect([e.type, agentsPaused([paused, e])]).toEqual([e.type, false]);
    // Not by a guest, an agent, a bot, Yoke's own setup message or its handoff to Plow for the Concierge.
    const guest: Author = { id: "g", name: "Guest", role: "guest" };
    const still: ChatEvent[] = [settled, sent("g", 4, guest), { ...steer, author: guest }, { ...toBot, author: guest }, { ...toBot, role: "bot" }, { ...box, from: { name: "AD", project: "p" } }, { ...sent("u", 4), unwatched: true } as ChatEvent, { ...toBot, id: "plow-outbox-1.md" }];
    for (const e of still) expect([e.id, agentsPaused([paused, e])]).toEqual([e.id, true]);
    expect([agentsPaused([asked]), agentsPaused([paused, sent("n", 4), { ...paused, id: "y2", at: 5 }])]).toEqual([false, true]);
  });

  it("keeps the agents' pause note, and the Concierge's question, open through Yoke's own setup message and its handoff to Plow", () => {
    const paused: ChatEvent = { type: "posted", id: "y1", at: 1, file: "agent-thread-paused-0a1b2c3d4e5f6071.md", text: `${NEEDS_ANSWER_MARKER}\n**Agents paused, waiting for you.**` };
    const asked: ChatEvent = { type: "posted", id: "o1", at: 2, file: "o1.md", text: ask };
    // Turning Keep improving on or off, sent as the host's but unwatched.
    const setup: ChatEvent = { type: "sent", id: "u1", at: 3, text: "Keep improving is on.", to: "p", label: "sous", cook: "sous", unwatched: true };
    // The Concierge's request to a Plow chat, which Yoke records as the host's line to that bot.
    const handoff: ChatEvent = { type: "bot", id: "plow-outbox-1.md", at: 3, alias: "ops", role: "me", from: "Concierge", text: "@ops restart the runner", author: { name: "Concierge", role: "host" } };
    for (const e of [setup, handoff]) {
      expect([e.id, waitingAsks([paused, e], HOST, new Set()).map((a) => a.id), agentsPaused([paused, e])]).toEqual([e.id, ["y1"], true]);
      expect([e.id, waitingOnYou([paused, asked, e], HOST, new Set())]).toEqual([e.id, 2]);
    }
    // The host's own word closes both.
    expect(waitingOnYou([paused, asked, setup, sent("n", 4)], HOST, new Set())).toBe(0);
  });

  it("shows an invited person the agents' pause note until the host writes, not until they do", () => {
    const paused: ChatEvent = { type: "posted", id: "y1", at: 1, file: "agent-thread-paused-0a1b2c3d4e5f6071.md", text: `${NEEDS_ANSWER_MARKER}\n**Agents paused, waiting for you.**` };
    const asked: ChatEvent = { type: "posted", id: "o1", at: 2, file: "o1.md", text: ask };
    const guest: Author = { id: "g", name: "Guest", role: "guest" };
    const ids = (thread: ChatEvent[]) => waitingAsks(thread, guest, new Set()).map((e) => e.id);
    expect(ids([paused, asked])).toEqual(["o1", "y1"]);
    // The guest's own message answers the Concierge's question to them, but doesn't let the agents go on.
    expect(ids([paused, asked, sent("g1", 3, guest)])).toEqual(["y1"]);
    // The host's message lets them go on, and leaves the question to the guest open.
    expect(ids([paused, asked, sent("h1", 3)])).toEqual(["o1"]);
    // Nor does Yoke's own setup message under the host's name.
    expect(ids([paused, { ...sent("u1", 3), unwatched: true } as ChatEvent])).toEqual(["y1"]);
  });

  it("reads a thread once for every agent asked about it, until the thread, viewer or roster changes", () => {
    // Each agent pill in the chat asks about the same thread; a long one is thousands of events.
    let reads = 0;
    const track = (events: ChatEvent[]) => new Proxy(events, { get: (t, k, r) => (typeof k === "string" && /^\d+$/.test(k) && reads++, Reflect.get(t, k, r)) });
    const toCook: ChatEvent = { type: "sent", id: "c", at: 1, text: "q", to: "p", label: "app", cook: "app" };
    const thread = track([toCook, reply("c", 2, ask)]);
    expect([...askers(thread, HOST, new Set(["app"]))]).toEqual(["app"]);
    const first = reads;
    expect(first).toBeGreaterThan(0);
    for (let i = 0; i < 5; i++) expect([...askers(thread, HOST, new Set(["app"]))]).toEqual(["app"]);
    expect(reads).toBe(first);
    // A changed thread (polls set a new array), viewer or roster is read again.
    const answered = track([toCook, reply("c", 2, ask), sent("n", 3)]);
    expect(askers(answered, HOST, new Set(["app"])).size).toBe(0);
    const guest: Author = { id: "g", name: "Guest", role: "guest" };
    expect([...askers(answered, guest, new Set(["app"]))]).toEqual(["app"]);
    const before = reads;
    expect([...askers(thread, HOST, new Set())]).toEqual(["app"]);
    expect(reads).toBeGreaterThan(before);
    // Grown in place, it is read again too.
    thread.push(sent("n", 3));
    expect(askers(thread, HOST, new Set()).size).toBe(0);
  });

  it("counts marked answers, posts and bot replies newer than the viewer's last message", () => {
    const posted: ChatEvent = { type: "posted", id: "o1", at: 5, file: "o1.md", text: ask };
    const bot: ChatEvent = { type: "bot", id: "b", at: 6, alias: "grok", role: "bot", from: "Grok", text: ask };
    expect(waitingOnYou([sent("m", 1), reply("m", 2, ask), posted, bot], HOST, new Set())).toBe(3);
    // A progress note or an unmarked answer doesn't wait on anyone.
    expect(waitingOnYou([sent("m", 1), reply("m", 2, ask, false), reply("m", 3, "Done.")], HOST, new Set())).toBe(0);
    // Writing in the thread again answers what came before.
    expect(waitingOnYou([sent("m", 1), reply("m", 2, ask), sent("n", 3)], HOST, new Set())).toBe(0);
    // Thread order decides, whatever the clocks say.
    expect(waitingOnYou([sent("m", 9), reply("m", 2, ask)], HOST, new Set())).toBe(1);
    expect(waitingOnYou([reply("m", 9, ask), sent("n", 2)], HOST, new Set())).toBe(0);
    // Asking a bot counts as writing; a guest asking one doesn't.
    const meBot = (author?: Author): ChatEvent => ({ type: "bot", id: "x", at: 4, alias: "grok", role: "me", from: "me", text: "@grok hm", author });
    expect(waitingOnYou([reply("m", 2, ask), meBot()], HOST, new Set())).toBe(0);
    expect(waitingOnYou([reply("m", 2, ask), meBot({ id: "u1", name: "Sam", role: "guest" })], HOST, new Set())).toBe(1);
    // A guest's message isn't the host's answer.
    expect(waitingOnYou([sent("m", 1), reply("m", 2, ask), sent("g", 3, { id: "u1", name: "Sam", role: "guest" })], HOST, new Set())).toBe(1);
  });

  it("names the message that settled a question on the question itself", () => {
    const post = (id: string, at: number, text: string): ChatEvent => ({ type: "posted", id, at, file: `${id}.md`, text });
    const done = (id: string) => `<!-- yoke:resolved msg-${id} -->\nWithdrawn: I sorted it myself.`;
    expect(settledAsks([post("o1", 1, ask), post("o2", 2, done("o1"))])).toEqual(new Map([["posted|o1", "o2"]]));
    // Only a later word from the agent that asked settles it, and only a question.
    expect(settledAsks([post("o0", 0, done("o1")), post("o1", 1, ask)]).size).toBe(0);
    expect(settledAsks([post("o1", 1, `${ask}\n<!-- yoke:resolved msg-o1 -->`)]).size).toBe(0);
    expect(settledAsks([post("o1", 1, "Merged."), post("o2", 2, done("o1"))]).size).toBe(0);
    expect(settledAsks([post("o1", 1, ask), post("o2", 2, "`<!-- yoke:resolved msg-o1 -->`")]).size).toBe(0);
    const toApp: ChatEvent = { type: "sent", id: "c", at: 1, text: "q", to: "p", label: "app", cook: "app" };
    expect(settledAsks([toApp, sent("m", 2), reply("c", 3, ask), reply("m", 4, done("c"))]).size).toBe(0);
    // A reply that settles it is named as the reply drawn, not its turn's message.
    expect(settledAsks([sent("m", 1), sent("n", 2), reply("m", 3, ask), reply("n", 4, done("m"))])).toEqual(new Map([["reply|m|m.md", "n#0"]]));
    expect(settledAsks([sent("m", 1), sent("n", 2), reply("m", 3, ask), reply("n", 4, "Looking.", false), { type: "reply", id: "n", at: 5, file: "n.2.md", seq: null, is_final: true, text: done("m") }])).toEqual(new Map([["reply|m|m.md", "n#1"]]));
    expect(settledAsks([post("o1", 1, ask), post("o2", 2, done("o1")), post("o3", 3, done("o1"))])).toEqual(new Map([["posted|o1", "o2"]]));
    // A later question in the same turn isn't settled by a marker that named the earlier one.
    const second: ChatEvent = { type: "reply", id: "m", at: 4, file: "m.2.md", seq: null, is_final: true, text: ask };
    expect(settledAsks([sent("m", 1), reply("m", 2, ask), post("o2", 3, done("m")), second])).toEqual(new Map([["reply|m|m.md", "o2"]]));
    // A later reply to the same message doesn't name its own message as what settled it.
    expect(settledAsks([sent("m", 1), reply("m", 2, ask), reply("m", 3, done("m"))]).size).toBe(0);
    // In agent chat, a later line from the same agent to the same recipient settles it; another
    // recipient's, a progress line's or an activity's doesn't.
    const line = (id: string, at: number, text: string, to = "you", extra: Partial<Extract<ChatEvent, { type: "agent_chat" }>> = {}): ChatEvent => ({ type: "agent_chat", id, at, from: { name: "AD", project: "p" }, to: { name: to, project: "p" }, text, ...extra });
    expect(settledAsks([line("a1", 1, ask), line("a2", 2, done("a1"))])).toEqual(new Map([["agent_chat|a1", "a2"]]));
    expect(settledAsks([line("a1", 1, ask), line("a2", 2, done("a1"), "AP")]).size).toBe(0);
    expect(settledAsks([line("a1", 1, ask), line("a2", 2, done("a1"), "you", { is_final: false })]).size).toBe(0);
    // It stays settled after the person writes again, unlike the waiting count.
    expect(settledAsks([post("o1", 1, ask), sent("x", 2), post("o2", 3, done("o1"))])).toEqual(new Map([["posted|o1", "o2"]]));
  });

  it("reads a reviewer's edit as the message it corrects", () => {
    const post = (id: string, at: number, text: string): ChatEvent => ({ type: "posted", id, at, file: `${id}.md`, text });
    const shown = "_Shown before review._\n\nNoted.";
    // An edit post that settles a question is drawn as the post it corrects, so that one is named.
    const withdrawn = "_Reviewer edit: tightened_\n\n<!-- yoke:resolved msg-q -->\nWithdrawn: sorted.\n\nReply check for msg-o1.";
    expect(settledAsks([post("q", 1, ask), post("o1", 2, shown), post("e1", 3, withdrawn)])).toEqual(new Map([["posted|q", "o1"]]));
    // With nothing to correct, the edit stands as a post of its own.
    expect(settledAsks([post("q", 1, ask), post("e1", 3, withdrawn)])).toEqual(new Map([["posted|q", "e1"]]));
    // An edit that makes a reply a question is keyed as that reply, which is what the chat draws.
    const edit = (text: string): ChatEvent => ({ type: "reply", id: "m", at: 3, file: "m.2.md", seq: null, is_final: true, text });
    const asked = edit(`${NEEDS_ANSWER_MARKER}\n_Reviewer edit: asks first_\n\nWhich account?\n\n<!-- yoke:reviews m.md -->`);
    const done = `<!-- yoke:resolved msg-m -->\nWithdrawn: billed the team.`;
    expect(settledAsks([sent("m", 1), reply("m", 2, "_Shown before review._\n\nBilling it."), asked, post("o2", 4, done)])).toEqual(new Map([["reply|m|m.md", "o2"]]));
    // An edit that takes the question out leaves nothing to mark settled.
    const plain = edit("_Reviewer edit: no question_\n\nBilled the team.\n\n<!-- yoke:reviews m.md -->");
    expect(settledAsks([sent("m", 1), reply("m", 2, `${NEEDS_ANSWER_MARKER}\n_Shown before review._\n\nWhich account should I bill?`), plain, post("o2", 4, done)]).size).toBe(0);
    // An edit rewords the reply that settled it but keeps the settle: the agent's mark decides.
    const reworded: ChatEvent = { type: "reply", id: "n", at: 5, file: "n.2.md", seq: null, is_final: true, text: "_Reviewer edit: tone_\n\nWithdrawn: billed the team.\n\n<!-- yoke:reviews n.md -->" };
    const kept = [sent("m", 1), sent("n", 2), reply("m", 3, ask), reply("n", 4, `_Shown before review._\n\n${done}`), reworded];
    expect(settledAsks(kept)).toEqual(new Map([["reply|m|m.md", "n#0"]]));
    expect(waitingAsks(kept, HOST, new Set())).toEqual([]);
    // An edit that makes a post a question, settled later: it no longer waits on anyone either.
    const edited = [post("t", 1, "_Shown before review._\n\nDeploying now."), post("e", 2, `${NEEDS_ANSWER_MARKER}\n_Reviewer edit: asks first_\n\nProd or staging?\n\nReply check for msg-t.`), post("r", 3, "<!-- yoke:resolved msg-t -->\nWent with staging.")];
    expect(settledAsks(edited)).toEqual(new Map([["posted|t", "r"]]));
    expect(waitingAsks(edited, HOST, new Set())).toEqual([]);
  });

  it("counts a reviewer's edit as the one message the chat draws, asking as the edit reads", () => {
    const post = (id: string, at: number, text: string): ChatEvent => ({ type: "posted", id, at, file: `${id}.md`, text });
    const followUp = (text: string): ChatEvent => ({ type: "reply", id: "m", at: 3, file: "m.2.md", seq: null, is_final: true, text });
    const shownAsk = reply("m", 2, `${NEEDS_ANSWER_MARKER}\n_Shown before review._\n\nWhich account should I bill?`);
    const waiting = (events: ChatEvent[]) => waitingAsks(events, HOST, new Set()).map((e) => [eventKey(e), "text" in e ? e.text : ""]);
    // A question whose follow-up still asks is one question, read as reworded.
    const stillAsks = followUp(`${NEEDS_ANSWER_MARKER}\n_Reviewer edit: names the plan_\n\nWhich plan should I bill?\n\n<!-- yoke:reviews m.md -->`);
    expect(waiting([sent("m", 1), shownAsk, stillAsks])).toEqual([["reply|m|m.md", `${NEEDS_ANSWER_MARKER}\nWhich plan should I bill?`]]);
    // A follow-up that takes the question out leaves nothing waiting.
    const answered = followUp("_Reviewer edit: no question_\n\nBilled the team.\n\n<!-- yoke:reviews m.md -->");
    expect(waiting([sent("m", 1), shownAsk, answered])).toEqual([]);
    // A posted correction that asks waits as the post it corrects, the row the chat draws.
    const deploying = post("t", 1, "_Shown before review._\n\nDeploying now.");
    const correction = post("e", 2, `${NEEDS_ANSWER_MARKER}\n_Reviewer edit: asks first_\n\nProd or staging?\n\nReply check for msg-t.`);
    expect(waiting([deploying, correction])).toEqual([["posted|t", `${NEEDS_ANSWER_MARKER}\nProd or staging?`]]);
    // Its agent's resolve mark may name the correction's own id.
    expect(waiting([deploying, correction, post("r", 3, "<!-- yoke:resolved msg-e -->\nWent with staging.")])).toEqual([]);
    // A resolve mark before the correction that made it a question settles it, as settledAsks reads it.
    const early = [deploying, post("r", 2, "<!-- yoke:resolved msg-t -->\nWent with staging."), { ...correction, at: 3 }];
    expect(settledAsks(early)).toEqual(new Map([["posted|t", "r"]]));
    expect(waiting(early)).toEqual([]);
    // A correction that asks after the person wrote still waits: they haven't answered it.
    expect(waiting([deploying, { type: "sent", id: "x", at: 2, text: "thanks", to: "p", label: "Concierge" }, { ...correction, at: 3 }])).toEqual([["posted|t", `${NEEDS_ANSWER_MARKER}\nProd or staging?`]]);
    // So does a follow-up that asks after the person wrote, until they write again.
    const wrote = { type: "sent", id: "x", at: 2.5, text: "ok", to: "p", label: "Concierge" } as ChatEvent;
    expect(waiting([sent("m", 1), shownAsk, wrote, stillAsks])).toEqual([["reply|m|m.md", `${NEEDS_ANSWER_MARKER}\nWhich plan should I bill?`]]);
    expect(waiting([sent("m", 1), shownAsk, wrote, stillAsks, { ...wrote, id: "y", at: 4 }])).toEqual([]);
    // A follow-up recorded ahead of the reply it corrects still waits as that reply.
    expect(waiting([sent("m", 1), { ...stillAsks, at: 2 }, { ...shownAsk, at: 3 }])).toEqual([["reply|m|m.md", `${NEEDS_ANSWER_MARKER}\nWhich plan should I bill?`]]);
    // A second copy of that follow-up doesn't take the reply's place.
    expect(waitingAsksAt([sent("m", 1), { ...stillAsks, at: 2 }, { ...stillAsks, at: 2.5 }, { ...shownAsk, at: 3 }], HOST, new Set()).map((w) => w.at)).toEqual([3]);
  });

  it("marks a question in the second of two bot lines sent the same moment", () => {
    const bot = (id: string, role: "me" | "bot", text: string, at = 2): ChatEvent => ({ type: "bot", id, at, alias: "grok", role, from: role === "me" ? "me" : "Grok", text });
    const events = [bot("b", "me", "hi", 1), bot("b", "bot", "first"), bot("b", "bot", ask), bot("c", "me", "next", 3), bot("c", "bot", "<!-- yoke:resolved msg-b -->\nSorted.", 4)];
    expect(settledAsks(events)).toEqual(new Map([["bot|b|bot|2#1", "c#0"]]));
  });

  it("drops a question only once the agent that asked it marks it resolved", () => {
    const post = (id: string, at: number, text: string): ChatEvent => ({ type: "posted", id, at, file: `${id}.md`, text });
    const done = (id: string) => `<!-- yoke:resolved msg-${id} -->\nSorted it myself.`;
    // A routine post doesn't close the Concierge's earlier question; its resolved marker does.
    expect(waitingOnYou([post("o1", 1, ask), post("o2", 2, "Merged it; nothing needed.")], HOST, new Set())).toBe(1);
    expect(waitingOnYou([post("o1", 1, ask), post("o2", 2, done("o1"))], HOST, new Set())).toBe(0);
    // It closes only the question it names, and only when written before the question is reread.
    expect(waitingOnYou([post("o1", 1, ask), post("o2", 2, ask), post("o3", 3, done("o1"))], HOST, new Set())).toBe(1);
    expect(waitingOnYou([post("o0", 0, done("o1")), post("o1", 1, ask)], HOST, new Set())).toBe(1);
    expect(waitingOnYou([post("o1", 1, `${ask}\n<!-- yoke:resolved msg-o1 -->`)], HOST, new Set())).toBe(1);
    // One message can settle several; a quiet one can too; a marker quoted in code or prose can't.
    const both = `<!-- yoke:quiet -->\n<!-- yoke:resolved msg-o1 -->\n<!-- yoke:resolved msg-o2 -->`;
    expect(waitingOnYou([post("o1", 1, ask), post("o2", 2, ask), post("o3", 3, both)], HOST, new Set())).toBe(0);
    for (const quoted of ["`<!-- yoke:resolved msg-o1 -->`", "```\n<!-- yoke:resolved msg-o1 -->\n```", "Add <!-- yoke:resolved msg-o1 --> to close it."]) {
      expect(waitingOnYou([post("o1", 1, ask), post("o2", 2, quoted)], HOST, new Set())).toBe(1);
    }
    // An answer's agent marks its own question; another agent's marker doesn't answer for it.
    expect(waitingOnYou([sent("m", 1), sent("n", 2), reply("m", 3, ask), reply("n", 4, done("m"))], HOST, new Set())).toBe(0);
    const toApp: ChatEvent = { type: "sent", id: "c", at: 1, text: "q", to: "p", label: "app", cook: "app" };
    expect(waitingOnYou([toApp, sent("m", 2), reply("c", 3, ask), reply("m", 4, done("c"))], HOST, new Set())).toBe(1);
    const agent = (id: string, from: string, at: number, text: string): Extract<ChatEvent, { type: "agent_chat" }> => ({ type: "agent_chat", id, at, from: { name: from, project: "p" }, to: { name: "you", project: "p" }, text });
    expect(waitingOnYou([agent("a1", "AD", 1, ask), agent("a2", "AD", 2, done("a1"))], HOST, new Set(["AD"]))).toBe(0);
    expect(waitingOnYou([agent("a1", "AD", 1, ask), agent("a2", "AP", 2, done("a1"))], HOST, new Set(["AD", "AP"]))).toBe(1);
    // A bot marks its own; Yoke's notes and progress notes are no one's word.
    const bot = (id: string, at: number, text: string): ChatEvent => ({ type: "bot", id, at, alias: "grok", role: "bot", from: "Grok", text });
    expect(waitingOnYou([bot("b1", 1, ask), bot("b2", 2, done("b1"))], HOST, new Set())).toBe(0);
    expect(waitingOnYou([sent("m", 1), reply("m", 2, ask), reply("m", 3, done("m"), false)], HOST, new Set())).toBe(1);
    const yoke = (id: string, at: number, text: string): ChatEvent => ({ ...agent(id, "Yoke", at, text), to: { name: "AD", project: "p" } });
    expect(waitingOnYou([yoke("y1", 1, ask), yoke("y2", 2, done("y1"))], HOST, new Set())).toBe(1);
  });

  it("counts the host's post into the agents' thread, and a steer, as the host writing", () => {
    const paused: ChatEvent = { type: "posted", id: "p1", at: 1, file: "p1.md", text: ask };
    const box: ChatEvent = { type: "agent_chat", id: "h1", at: 2, from: { name: "Ana", project: "p", person: true }, to: { name: "AD", project: "p" }, text: "@AD go on" };
    const steer: ChatEvent = { type: "steered", id: "s1", at: 2, text: "go on", to: "p", label: "app", cook: "app", entered: true };
    expect(waitingOnYou([paused], HOST, new Set())).toBe(1);
    expect(waitingOnYou([paused, box], HOST, new Set())).toBe(0);
    expect(waitingOnYou([paused, steer], HOST, new Set())).toBe(0);
    // An agent's line in the thread isn't the host's word.
    expect(waitingOnYou([paused, { ...box, from: { name: "AD", project: "p" } }], HOST, new Set())).toBe(1);
  });
});

describe("takePolled", () => {
  const post = (id: string): ChatEvent => ({ type: "posted", id, at: 1, file: `${id}.md`, text: id });
  it("extends the held copy with what followed its cursor", () => {
    const held = { cursor: 10, events: [post("a")] };
    const r = takePolled(held, held, { events: [post("b")], errors: [], cursor: 20, full: false });
    expect(r.copy?.map((e) => e.id)).toEqual(["a", "b"]);
    expect(r.held).toEqual({ cursor: 20, events: r.copy });
    expect(takePolled(held, held, { events: [], errors: [], cursor: 10, full: false })).toEqual({ copy: null, held });
  });
  it("drops an answer to a cursor a newer poll already moved on", () => {
    const old = { cursor: 10, events: [post("a")] };
    const now = { cursor: 20, events: [post("a"), post("b")] };
    expect(takePolled(now, old, { events: [post("b")], errors: [], cursor: 20, full: false })).toEqual({ copy: null, held: now });
  });
  it("takes a whole thread as the copy, held only with a cursor", () => {
    const held = { cursor: 10, events: [post("a")] };
    expect(takePolled(held, held, { events: [post("x")], errors: [], cursor: 5, full: true })).toEqual({ copy: [post("x")], held: { cursor: 5, events: [post("x")] } });
    // A guest's room has no cursor to give.
    expect(takePolled(held, held, { events: [post("x")], errors: [], cursor: null, full: true }).held).toBeUndefined();
  });
});

it("lists the scripts a name keeps together as the app's Rust does", () => {
  const ui = /const SCRIPTS = \[([^\]]+)\]/.exec(readFileSync("src/thread.ts", "utf8"))![1].match(/\w+/g)!;
  const rust = /let scripts = "([^"]+)"/.exec(readFileSync("src-tauri/src/chat/agent.rs", "utf8"))![1].match(/\w+/g)!;
  expect(ui).toContain("Latin");
  expect([...rust].sort()).toEqual([...ui].sort());
});

describe("oldestWaiting", () => {
  const sent = (id: string, at: number, more: Partial<Extract<ChatEvent, { type: "sent" }>> = {}): ChatEvent => ({ type: "sent", id, at, text: id, to: "Y", label: "AD", ...more }) as ChatEvent;
  const now = 50 * 60_000;
  it("is how long the oldest unanswered message to the Concierge has waited", () => {
    const events: ChatEvent[] = [
      sent("answered", 0), { type: "reply", id: "answered", at: 1, file: "answered.md", text: "Done", is_final: true } as ChatEvent,
      sent("cancelled", 1000), { type: "cancelled", id: "cancelled", at: 2000 } as ChatEvent,
      sent("to-an-agent", 2000, { cook: "eng1" }),
      sent("notice", 3000, { author: { name: "", role: "notice" } }),
      sent("other-project", 4000, { to: "I" }),
      sent("oldest", 5 * 60_000),
      sent("newer", 40 * 60_000),
    ];
    expect(oldestWaiting(turns(events), "Y", now)).toBe(45 * 60_000);
  });
  it("doesn't count a message a researcher is on, until its findings leave the lead to answer", () => {
    const note = (file: string, more: object) => ({ type: "reply", id: "asked", at: 1, file, seq: null, is_final: false, ...more }) as ChatEvent;
    const passed = [sent("asked", 0), note("asked.1.md", { text: "<!-- yoke:front-desk-receipt -->@researcher-1 is on it." })];
    expect(oldestWaiting(turns(passed), "Y", now)).toBeNull();
    const found = [...passed, note("found.md", { text: "A test timed out.", from: "researcher-1" })];
    expect(oldestWaiting(turns(found), "Y", now)).toBe(now);
    // The lead's own ten minutes start with the findings.
    const late = [...passed, note("found.md", { text: "A test timed out.", from: "researcher-1", at: now - 1 })];
    expect(waitState(turns(late)[0]!, now)).toBe("working");
    expect(waitState(turns(late)[0]!, now + 10 * 60_000)).toBe("slow");
  });
  it("is null when nothing waits, and leaves out a message left a day ago", () => {
    expect(oldestWaiting([], "Y", now)).toBeNull();
    expect(oldestWaiting(turns([sent("old", 0)]), "Y", 25 * 3600_000)).toBeNull();
    // Asked for again by a person since, it waits once more, as long as it has.
    const again = { type: "asked_again", id: "old", at: 24.5 * 3600_000, resent: false, ticket: "t1" } as ChatEvent;
    expect(oldestWaiting(turns([sent("old", 0), again]), "Y", 25 * 3600_000)).toBe(25 * 3600_000);
  });
});

describe("retriesRanOut", () => {
  const MIN = 60_000;
  const sent: ChatEvent = { type: "sent", id: "m1", at: 0, text: "Ship it", to: "p", label: "AD" };
  const retry = (n: number, at: number): ChatEvent => ({ type: "asked_again", id: "m1", at, resent: false, retry: n, author: { role: "notice", name: "Yoke" } as Author });
  const turn = (...events: ChatEvent[]) => turns([sent, ...events])[0];

  it("is there only once all 13 tries went and 10 minutes passed after the last with no answer", () => {
    expect(retriesRanOut(turn(retry(13, 100 * MIN)), 110 * MIN - 1)).toBeNull();
    expect(retriesRanOut(turn(retry(13, 100 * MIN)), 110 * MIN)).toMatchObject({ tries: 13 });
    expect(retriesRanOut(turn(retry(12, 100 * MIN)), 200 * MIN)).toBeNull();
  });

  it("is there a day after the message, however few of the tries it tells of went", () => {
    expect(retriesRanOut(turn(retry(5, 5 * MIN)), 24 * 60 * MIN - 1)).toBeNull();
    expect(retriesRanOut(turn(retry(5, 5 * MIN)), 24 * 60 * MIN)).toMatchObject({ tries: 5 });
  });

  it("goes once the message is answered or cancelled, or a person asks again", () => {
    const answer: ChatEvent = { type: "reply", id: "m1", at: 120 * MIN, file: "r.md", seq: null, is_final: true, text: "Done" };
    const ends: ChatEvent[] = [answer, { type: "cancelled", id: "m1", at: 120 * MIN }, { type: "asked_again", id: "m1", at: 120 * MIN, resent: false }];
    for (const end of ends) expect(retriesRanOut(turn(retry(13, 100 * MIN), end), 200 * MIN)).toBeNull();
  });
});

describe("how far sending a message has got", () => {
  const sent: ChatEvent = { type: "sent", id: "m1", at: 1, text: "Hi", to: "p", label: "Desk", cook: "desk" };
  const step = (state: "saved" | "sending" | "queued", extra: object = {}): ChatEvent => ({ type: "delivery", id: "m1", at: 2, attempt: 1, state, ...extra });

  it("draws one message, still waiting, whatever step it is at", () => {
    const [t, ...more] = turns([sent, step("saved"), step("sending"), step("queued", { ticket: "t1" })]);
    expect(more).toEqual([]);
    expect(t).toMatchObject({ id: "m1", text: "Hi", label: "Desk", cook: "desk", answered: false });
  });
  it("waits on the lead when the agent it was for had left", () => {
    const [t] = turns([sent, step("queued", { ticket: "t1", lead: "AD" })]);
    expect(t.label).toBe("AD");
    expect(t.cook).toBeUndefined();
  });
  it("waits on nobody once it couldn't be sent, until its words go again", () => {
    const refused: ChatEvent = { type: "delivery", id: "m1", at: 2, attempt: 1, state: "refused" };
    const lead: ChatEvent = { type: "sent", id: "m1", at: 1, text: "Hi", to: "p", label: "AD" };
    const waits = (events: ChatEvent[]) => oldestWaiting(turns(events), "p", 11);
    expect(waits([lead, step("saved")])).toBe(10);
    expect(waits([lead, step("saved"), refused])).toBeNull();
    expect(waits([lead, step("saved"), refused, step("queued", { attempt: 2, ticket: "t1" })])).toBe(10);
  });
  it("tells steps saved in the same millisecond apart", () => {
    expect(eventKey(step("saved"))).not.toBe(eventKey(step("sending")));
  });
});

describe("Yoke's notes that a message didn't get through", () => {
  const ask = NEEDS_ANSWER_MARKER;
  const here = new Set(["fern", "basil", "sage"]);
  const yoke = { name: "Yoke", project: "p" };
  const you = { name: "you", project: "p", person: true };
  const ana: Author = { id: "g1", name: "Ana", role: "guest" };
  const sent = (id: string, cook: string, extra: object = {}): ChatEvent => ({ type: "sent", id, at: 1, text: "Check the build", to: "p", label: cook, cook, ...extra });
  const reply = (id: string, is_final = true, extra: object = {}): ChatEvent => ({ type: "reply", id, at: 9, file: `${id}.${is_final}.md`, seq: null, is_final, text: "The tests pass.", ...extra });
  const request = (id: string, to: string, extra: object = {}): ChatEvent => ({ type: "agent_chat", id, at: 1, from: { name: "AD", project: "p" }, to: { name: to, project: "p" }, text: `@${to} check the build`, file: `${id}.md`, is_final: false, ...extra });
  const line = (id: string, from: string, extra: object = {}): ChatEvent => ({ type: "agent_chat", id, at: 9, from: { name: from, project: "p" }, to: { name: "AD", project: "p" }, text: "The relay is up.", file: `${id}.md`, is_final: false, ...extra });
  const yokes = (kind: string, about: string, text: string): ChatEvent => ({ type: "agent_chat", id: `${kind}-${about}`, at: 5, from: yoke, to: you, reply_to: about, is_final: kind === "not-delivered", text });
  const idle = (about: string) => yokes("not-picked-up", about, `${ask}\nNot picked up: it is paused.`);
  const lost = (about: string) => yokes("not-delivered", about, `${ask}\nAgent message was not delivered.`);
  const cut = (about: string) => yokes("cut-short", about, `${ask}\nIt isn't working on your message.`);
  const waiting = (...events: ChatEvent[]) => waitingOnYou(events, HOST, here);

  it("keeps a message nobody took up waiting until its agent gives a later final reply", () => {
    const other = sent("m0", "fern");
    expect(waiting(other, sent("m1", "fern"), idle("m1"))).toBe(1);
    expect(waiting(other, sent("m1", "fern"), idle("m1"), reply("m0"))).toBe(0);
    expect(waiting(request("r0", "fern"), sent("m1", "fern"), idle("m1"), line("a1", "fern", { reply_to: "r0", is_final: true }))).toBe(0);
    expect(waiting(sent("m1", "fern"), idle("m1"), yokes("picked-up", "m1", "fern has now picked it up."))).toBe(0);
    // Said before the note, not final, or said by someone else.
    expect(waiting(other, sent("m1", "fern"), reply("m0"), idle("m1"))).toBe(1);
    expect(waiting(other, sent("m1", "fern"), idle("m1"), reply("m0", false))).toBe(1);
    expect(waiting(other, sent("m1", "fern"), idle("m1"), line("a1", "fern"))).toBe(1);
    expect(waiting(request("r0", "fern"), sent("m1", "fern"), idle("m1"), line("a1", "fern", { reply_to: "r0" }))).toBe(1);
    expect(waiting(sent("m0", "basil"), sent("m1", "fern"), idle("m1"), reply("m0"))).toBe(1);
    expect(waiting(sent("m0", "fern", { to: "q" }), sent("m1", "fern"), idle("m1"), reply("m0"))).toBe(1);
    expect(waiting(other, sent("m1", "fern"), idle("m1"), reply("m0", true, { from: "helper" }))).toBe(1);
    // The same reply file again, or a reviewer's edit of an earlier reply, isn't a later reply.
    expect(waiting(other, sent("m1", "fern"), reply("m0"), idle("m1"), reply("m0"))).toBe(1);
    const shown = reply("m0", true, { text: "_Shown before review._\n\nThe tests pass." });
    const edit = reply("m0", true, { file: "edit.md", text: "_Reviewer edit: shorter_\n\nTests pass.\n\n<!-- yoke:reviews m0.true.md -->" });
    expect(waiting(other, sent("m1", "fern"), shown, idle("m1"), edit)).toBe(1);
    // Nor is an earlier version's notice that no reviewer came.
    const gone = reply("m0", true, { file: "gone.md", text: "<!-- yoke:quiet -->\nUnreviewed: its reviewer is unavailable.\n\n<!-- yoke:reviews m0.true.md -->" });
    expect(waiting(other, sent("m1", "fern"), shown, idle("m1"), gone)).toBe(1);
  });

  it("keeps a message whose ticket was cut short waiting after its agent answers another", () => {
    expect(waiting(sent("m0", "fern"), sent("m1", "fern"), cut("m1"), reply("m0"))).toBe(1);
  });

  it("keeps an undelivered message waiting until its agent posts again or a later one is delivered", () => {
    const failed = [request("r1", "fern"), lost("r1")];
    expect(waiting(...failed)).toBe(1);
    expect(waiting(...failed, line("a1", "fern"))).toBe(0);
    expect(waiting(sent("m0", "fern"), ...failed, reply("m0", false))).toBe(0);
    for (const word of ["picked-up", "not-picked-up", "cut-short"]) {
      expect(waiting(...failed, sent("m2", "fern", { author: ana }), yokes(word, "m2", "About your message."))).toBe(0);
      // Word of a message sent before the failed one, or to another agent, is no later delivery.
      expect(waiting(sent("m2", "fern"), ...failed, yokes(word, "m2", "About your message."))).toBe(1);
      expect(waiting(...failed, sent("m2", "basil", { author: ana }), yokes(word, "m2", "About your message."))).toBe(1);
    }
    // Another send with no word yet, or one that failed too, shows no delivery.
    expect(waiting(...failed, request("r2", "fern"))).toBe(1);
    expect(waiting(...failed, request("r2", "fern"), lost("r2"))).toBe(2);
    // Neither another agent's line, one by its namesake elsewhere, the swarm's record of it, a
    // front desk receipt, nor what it said before.
    expect(waiting(...failed, line("a1", "basil"))).toBe(1);
    expect(waiting(...failed, line("a1", "fern", { from: { name: "fern", project: "q" } }))).toBe(1);
    expect(waiting(...failed, line("a1", "fern", { activity: "report" }))).toBe(1);
    expect(waiting(sent("m0", "fern"), ...failed, reply("m0", false, { text: "<!-- yoke:front-desk-receipt -->Passed on." }))).toBe(1);
    expect(waiting(line("a0", "fern"), ...failed)).toBe(1);
  });

  it("counts one message to many agents once, naming every agent that still needs checking", () => {
    const all = ["fern", "basil", "sage"].map((cook, i) => sent(`m${i}`, cook, { group_id: "g" }));
    const notes = [idle("m0"), idle("m1"), idle("m2")];
    const texts = (...events: ChatEvent[]) => waitingAsks(events, HOST, here).map((e) => ("text" in e ? e.text : ""));
    expect(waiting(...all, ...notes)).toBe(1);
    expect(texts(...all, ...notes)).toEqual([`${ask}\n3 agents need checking: fern, basil, sage. Not picked up: it is paused.`]);
    // One agent's answer clears its own note only.
    expect(texts(...all, ...notes, reply("m2"))).toEqual([`${ask}\n2 agents need checking: fern, basil. Not picked up: it is paused.`]);
    expect(texts(...all, ...notes, reply("m2"), reply("m0"))).toEqual([`${ask}\nNot picked up: it is paused.`]);
    expect(waiting(...all, ...notes, reply("m0"), reply("m1"), reply("m2"))).toBe(0);
    // Separate messages count apart.
    expect(waiting(sent("m0", "fern"), sent("m1", "basil"), idle("m0"), idle("m1"))).toBe(2);
    expect(waiting(...all, sent("n0", "fern", { group_id: "h" }), ...notes, idle("n0"))).toBe(2);
    const posts = [request("r0", "fern", { thread: "t" }), request("r1", "basil", { thread: "t" })];
    expect(waiting(...posts, lost("r0"), lost("r1"))).toBe(1);
  });
});

describe("Yoke's note that a request wasn't delivered or picked up", () => {
  const note = (to: { name: string; project: string; person?: boolean }): ChatEvent => ({
    type: "agent_chat", id: "not-delivered-r1", at: 2, from: { name: "Yoke", project: "p" }, to, reply_to: "r1", is_final: true,
    text: `${NEEDS_ANSWER_MARKER}\nAgent message was not delivered. Check AP's live screen before submitting a new request. It was not resent automatically.`,
  });
  it.each(["not-picked-up", "cut-short"])("a %s note waits on the person about their own message only", (kind) => {
    const pickup = (to: { name: string; project: string; person?: boolean }) => ({ ...note(to), id: `${kind}-r1`, is_final: false, text: `${NEEDS_ANSWER_MARKER}\nNot picked up: AP is busy.` }) as ChatEvent;
    expect(waitingAsks([pickup({ name: "sous", project: "p" })], HOST, new Set(["sous"]))).toEqual([]);
    for (const to of [{ name: "you", project: "p" }, { name: "DROdio", project: "p", person: true }]) expect(waitingAsks([pickup(to)], HOST, new Set())).toHaveLength(1);
  });
  it("waits on no one when an agent sent the request, even saved marked before the upgrade", () => {
    expect(waitingAsks([note({ name: "Dragon", project: "p" })], HOST, new Set(["Dragon"]))).toEqual([]);
  });
  it("still waits on the person when the person sent it", () => {
    expect(waitingAsks([note({ name: "DROdio", project: "p", person: true })], HOST, new Set()).map((e) => e.id)).toEqual(["not-delivered-r1"]);
  });
});

describe("an earlier version's notice that no reviewer came, after the viewer answered", () => {
  const gone = "<!-- yoke:quiet -->\nUnreviewed: its reviewer is unavailable.";
  const question = `${NEEDS_ANSWER_MARKER}\n_Shown before review._\n\nMerge it?`;
  const mine = (id: string, at: number): ChatEvent => ({ type: "sent", id, at, text: "go", to: "p", label: "AD" });
  it.each<[string, ChatEvent[]]>([
    ["a reply", [
      mine("m", 1),
      { type: "reply", id: "m", at: 2, file: "m.md", seq: null, is_final: true, text: question },
      mine("yes", 3),
      { type: "reply", id: "m", at: 4, file: "review-h.md", seq: null, is_final: true, text: `${gone}\n\n<!-- yoke:reviews m.md -->` },
    ]],
    ["a post", [
      { type: "posted", id: "P", at: 2, file: "p.md", text: question },
      mine("yes", 3),
      { type: "posted", id: "reviewh", at: 4, file: "review-h.md", text: `${gone}\n\nReply check for msg-P.` },
    ]],
  ])("doesn't ask %s's question again", (_, events) => {
    expect(waitingAsks(events, HOST, new Set())).toEqual([]);
    // Without the answer it still waits, once.
    expect(waitingAsks(events.filter((e) => e.id !== "yes"), HOST, new Set())).toHaveLength(1);
  });
});
