import { describe, expect, it } from "vitest";
import { discussionMessage, discussionOf, discussionSignature, sendingLines, withComments } from "./epicDiscussionLogic";
import { parseMarkdown } from "./markdown";
import { cookMentionables, HOST, turns, type ChatEvent } from "./thread";
import type { AgentChat } from "./agentChatLogic";

const sent = (id: string, at: number, text: string, extra: object = {}): ChatEvent => ({ type: "sent", id, at, text, to: "Y", label: "AD", author: HOST, ...extra });
const reply = (id: string, at: number, text: string, is_final = true): ChatEvent => ({ type: "reply", id, at, file: `${id}-${at}.md`, seq: null, is_final, text });

describe("discussionOf", () => {
  it("is every turn about the epic, oldest first, each with its final replies, and nothing else", () => {
    const thread = turns([
      sent("01A", 1, "re: yoke-ep1 what should we ship first?"),
      reply("01A", 2, "working on it", false),
      reply("01A", 3, "The board, then the panel."),
      sent("01B", 4, "unrelated question"),
      reply("01B", 5, "unrelated answer"),
      sent("01C", 6, "@otter anything for epic-ep1 today?", { cook: "otter", label: "Otter" }),
      reply("01C", 7, "Filed two tasks."),
    ]);
    expect(discussionOf(thread, "yoke-ep1").map((l) => [l.key, l.who, l.reply, l.text])).toEqual([
      ["01A", "Owner", false, "what should we ship first?"],
      ["01A#1", "AD", true, "The board, then the panel."],
      ["01C", "Owner", false, "@otter anything for epic-ep1 today?"],
      ["01C#0", "Otter", true, "Filed two tasks."],
    ]);
  });

  it("leaves out an answer that only marks its message as room conversation", () => {
    const thread = turns([sent("01A", 1, "so epic-ep1 is the one I mean"), reply("01A", 2, "<!-- yoke:room-conversation -->")]);
    expect(discussionOf(thread, "yoke-ep1").map((l) => l.key)).toEqual(["01A"]);
  });

  it("takes in agents' lines to each other that name the epic, by time between whole turns", () => {
    const thread = turns([sent("01A", 1, "re: yoke-ep1 first"), reply("01A", 5, "late answer"), sent("01B", 6, "re: yoke-ep1 second")]);
    const agent = (id: string, at: number, text: string): AgentChat => ({ type: "agent_chat", id, at, from: { name: "otter", project: "P" }, to: { name: "ash", project: "P" }, text });
    const lines = discussionOf(thread, "yoke-ep1", [agent("a3", 7, "epic-ep1 is done"), agent("a1", 2, "unrelated"), agent("a2", 3, "@ash epic-ep1 needs a test plan")]);
    expect(lines.map((l) => [l.key, l.who, l.agent ?? false, l.text])).toEqual([
      ["01A", "Owner", false, "first"],
      // A late reply stays under its message; the agent line comes before the next turn.
      ["01A#0", "AD", false, "late answer"],
      ["agent_chat|a2", "otter", true, "@ash epic-ep1 needs a test plan"],
      ["01B", "Owner", false, "second"],
      ["agent_chat|a3", "otter", true, "epic-ep1 is done"],
    ]);
    // A child task's id isn't its epic's; a child id is named by its display alias.
    const child = [agent("c1", 1, "task-ep1.2 is blocked"), agent("c2", 2, "yoke-ep12 is unrelated")];
    expect(discussionOf([], "yoke-ep1", child)).toEqual([]);
    expect(discussionOf([], "yoke-ep1.2", child).map((l) => l.key)).toEqual(["agent_chat|c1"]);
    // With no turn about the epic, its agent lines are the whole discussion.
    expect(discussionOf([], "yoke-ep1", [agent("a2", 3, "epic-ep1 needs a test plan")]).map((l) => l.key)).toEqual(["agent_chat|a2"]);
  });

  it("keeps a late reply under its own message, not under one sent after it", () => {
    const thread = turns([sent("01A", 1, "re: yoke-ep1 first"), sent("01B", 2, "re: yoke-ep1 second"), reply("01A", 3, "answer to first")]);
    expect(discussionOf(thread, "yoke-ep1").map((l) => l.key)).toEqual(["01A", "01A#0", "01B"]);
  });

  it("takes in a turn whose reply names the epic, and leaves out other epics", () => {
    const thread = turns([sent("01A", 1, "what's next?"), reply("01A", 2, "epic-ep1 is next."), sent("01B", 3, "re: yoke-ep2 hi")]);
    expect(discussionOf(thread, "yoke-ep1").map((l) => l.key)).toEqual(["01A", "01A#0"]);
    // Only this epic's own "re:" is dropped, after a leading agent too.
    const posts = turns([sent("01D", 1, "@otter re: epic-ep1 split it"), sent("01E", 2, "re: yoke-ep1.2 and epic-ep1"), sent("01F", 3, "re: yoke-ep1 old form")]);
    expect(discussionOf(posts, "yoke-ep1").map((l) => l.text)).toEqual(["@otter split it", "re: yoke-ep1.2 and epic-ep1", "old form"]);
  });

  it("drops a task's own \"re: task-…\" the way it drops an epic's", () => {
    const posts = turns([sent("01A", 1, "re: task-7k2 is this done?"), sent("01B", 2, "@otter re: task-7k2 check it")]);
    expect(discussionOf(posts, "yoke-7k2").map((l) => l.text)).toEqual(["is this done?", "@otter check it"]);
  });

  it("shows a message to several agents once, with each one's answer", () => {
    const to = (cook: string) => ({ cook, label: cook, group_id: "g1" });
    const thread = turns([sent("01A", 1, "@otter @ash re: yoke-ep1 thoughts?", to("otter")), sent("01B", 1, "@otter @ash re: yoke-ep1 thoughts?", to("ash")), reply("01B", 2, "Ship it."), reply("01A", 3, "Wait.")]);
    expect(discussionOf(thread, "yoke-ep1").map((l) => [l.key, l.who, l.sends])).toEqual([
      ["01A", "Owner", ["01A", "01B"]],
      ["01A#0", "otter", undefined],
      ["01B#0", "ash", undefined],
    ]);
  });

  it("shows an agent's reply without the STATUS: DONE line it ends with", () => {
    const thread = turns([sent("01A", 1, "re: yoke-ep1 fix the total"), reply("01A", 2, "The total shows.\n\nSTATUS: DONE")]);
    expect(discussionOf(thread, "yoke-ep1").map((l) => l.text)).toEqual(["fix the total", "The total shows."]);
  });

  it("changes its signature when a line is added or reworded", () => {
    const one = discussionOf(turns([sent("01A", 1, "re: yoke-ep1 a")]), "yoke-ep1");
    const two = discussionOf(turns([sent("01A", 1, "re: yoke-ep1 a"), reply("01A", 2, "b")]), "yoke-ep1");
    expect(discussionSignature(one)).not.toBe(discussionSignature(two));
  });
});

describe("sendingLines", () => {
  it("shows a card's messages on their way as the thread will, and tells them from ones that have gone", () => {
    const waiting = [
      { id: "01A", at: 5, text: "@otter re: task-7k2 is this done?" },
      { id: "01B", at: 6, text: "re: task-9zz another card" },
    ];
    const lines = sendingLines(waiting, "yoke-7k2", { name: "Ana", role: "host" });
    expect(lines).toEqual([{ key: "01A", turn: "01A", who: "Ana", at: 5, text: "@otter is this done?", reply: false, mine: true, sending: true }]);
    // Same id and words once it has gone, so only the mark tells a redraw is due.
    expect(discussionSignature(lines)).not.toBe(discussionSignature([{ ...lines[0], sending: undefined }]));
  });
});

describe("withComments", () => {
  it("places each comment by time before the next whole line, never between a message and its replies", () => {
    const thread = turns([sent("01A", 10, "re: yoke-ep1 first"), reply("01A", 40, "late answer"), sent("01B", 50, "re: yoke-ep1 second")]);
    const at = (ms: number) => new Date(ms).toISOString();
    const lines = withComments(discussionOf(thread, "yoke-ep1"), [
      { author: "Owner", text: "after the second", created_at: at(60) },
      { author: "", text: "before anything", created_at: at(5) },
      { author: "otter", text: "while the answer was pending", created_at: at(20) },
      { author: "Owner", text: "just posted", created_at: null },
    ]);
    expect(lines.map((l) => [l.key, l.who, l.comment ?? false])).toEqual([
      ["comment|1", "someone", true],
      ["01A", "Owner", false],
      ["01A#0", "AD", false],
      ["comment|2", "otter", true],
      ["01B", "Owner", false],
      ["comment|0", "Owner", true],
      ["comment|3", "Owner", true],
    ]);
  });

  it("is the comments alone, oldest first, when the chat has nothing about the card", () => {
    const at = (ms: number) => new Date(ms).toISOString();
    expect(withComments([], [{ author: "a", text: "two", created_at: at(2) }, { author: "b", text: "one", created_at: at(1) }]).map((l) => l.text)).toEqual(["one", "two"]);
  });
});

describe("discussionMessage", () => {
  const reach = (...names: string[]) => names.map((handle) => ({ handle, project: "H", label: handle }));

  it("names a task as a task", () => {
    expect(discussionMessage("yoke-7k2", "done yet?", [], false).message).toBe("re: task-7k2 done yet?");
  });

  it("sends words that name no agent to the agent that has the card", () => {
    const cooks = [{ name: "otter" }, { name: "ash" }];
    expect(discussionMessage("yoke-7k2", "done yet?", cooks, false, "Otter")).toEqual({ message: "@otter re: task-7k2 done yet?", recipient: "@otter re: task-7k2 done yet?" });
    // Naming an agent first still picks it; a holder who isn't one of the project's agents adds nothing.
    expect(discussionMessage("yoke-7k2", "@ash done yet?", cooks, false, "otter").message).toBe("@ash re: task-7k2 done yet?");
    expect(discussionMessage("yoke-7k2", "done yet?", cooks, false, "Dana").message).toBe("re: task-7k2 done yet?");
    expect(discussionMessage("yoke-7k2", "done yet?", cooks, false, null).message).toBe("re: task-7k2 done yet?");
    // Words opening with a person's name are for them: the holder isn't put ahead of it.
    expect(discussionMessage("yoke-7k2", "@Dana can you check?", cooks, false, "otter").message).toBe("re: task-7k2 @Dana can you check?");
    // Any opening @name goes as written, as it would in the chat, even one that names nobody.
    expect(discussionMessage("yoke-7k2", "@otterr check?", cooks, false, "otter").message).toBe("re: task-7k2 @otterr check?");
    // An epic's holder gets it the same way.
    expect(discussionMessage("yoke-ep1", "what's left?", cooks, true, "ash").message).toBe("@ash re: epic-ep1 what's left?");
  });

  it("names an agent written by its given name by its own, so the message still opens with it", () => {
    const cooks = [{ name: "Fern", label: "Fern" }, { name: "cx-9", label: "Fern Helper" }];
    expect(discussionMessage("yoke-7k2", "@Fern Helper, done yet?", cooks, false, "Fern")).toEqual({ message: "@cx-9, re: task-7k2 done yet?", recipient: "@Fern Helper, done yet?" });
    expect(discussionMessage("yoke-7k2", "@Fern done yet?", cooks, false).message).toBe("@Fern re: task-7k2 done yet?");
  });

  it("keeps the agent the words name, whatever longer name its own would start", () => {
    const cooks = [{ name: "ranker", label: "Hazel" }, { name: "tests", label: "ranker Helper" }];
    expect(discussionMessage("yoke-7k2", "@Hazel Helper status?", cooks, false)).toEqual({ message: "@ranker re: task-7k2 Helper status?", recipient: "@Hazel Helper status?" });
    // The card's holder, put ahead of words that would go on with its name.
    expect(discussionMessage("yoke-7k2", "Helper status?", cooks, false, "ranker")).toEqual({ message: "@ranker re: task-7k2 Helper status?", recipient: "@ranker re: task-7k2 Helper status?" });
    // An agent of another project whose name starts with one here's.
    const elsewhere = [{ handle: "ranker Lead", project: "I", label: "ranker Lead", given: true as const }];
    expect(discussionMessage("yoke-7k2", "@ranker Lead status?", cooks, false, null, elsewhere)).toEqual({ message: "re: task-7k2 @ranker Lead status?", recipient: "@ranker Lead status?" });
  });

  it("leaves the holder out when the words name another agent further in", () => {
    const team = [{ name: "otter" }, { name: "Dragon" }];
    expect(discussionMessage("yoke-7k2", "Could @dragon look?", team, false, "otter", reach("otter", "Dragon"))).toEqual({ message: "re: task-7k2 Could @dragon look?", recipient: "Could @dragon look?" });
    // A name in code asks no one, and one the message doesn't reach leaves it with the holder.
    expect(discussionMessage("yoke-7k2", "What is `@Dragon`?", team, false, "otter", reach("Dragon")).message).toBe("@otter re: task-7k2 What is `@Dragon`?");
    expect(discussionMessage("yoke-7k2", "Tell @Dana too", team, false, "otter", reach("Dragon")).message).toBe("@otter re: task-7k2 Tell @Dana too");
  });

  it("puts the agent an invited person names ahead of their words, which go to the one agent they start with", () => {
    const team = [{ name: "otter" }, { name: "Dragon" }];
    const guest = (words: string) => discussionMessage("yoke-7k2", words, team, false, "otter", reach("AD", "otter", "Dragon"), true).message;
    expect(guest("Could @dragon look?")).toBe("@Dragon re: task-7k2 Could @dragon look?");
    expect(guest("@Dana could @Dragon look?")).toBe("@Dragon re: task-7k2 @Dana could @Dragon look?");
    // Already in front, or the first of two: that one alone.
    expect(guest("@Dragon look with @otter")).toBe("@Dragon re: task-7k2 look with @otter");
    expect(guest("Could @Dragon and @otter look?")).toBe("@Dragon re: task-7k2 Could @Dragon and @otter look?");
    // The Concierge is reached by name anywhere; no name leaves it with the holder.
    expect(guest("Could @AD look?")).toBe("re: task-7k2 Could @AD look?");
    expect(guest("Could you look?")).toBe("@otter re: task-7k2 Could you look?");
  });

  it("reads the name an agent was given wherever it stands in the words", () => {
    const team = [{ name: "otter" }, { name: "Fern" }, { name: "cx-9", label: "Fern Helper" }, { name: "cx-4", label: "Sage" }, { name: "cx-5", label: "Sage" }];
    const known = cookMentionables("H", team.map((c) => ({ label: c.name, ...c })));
    const post = (words: string, guest = false) => discussionMessage("yoke-7k2", words, team, false, "otter", known, guest).message;
    expect(post("Could @Fern Helper look?")).toBe("re: task-7k2 Could @Fern Helper look?");
    // An invited person's goes to that agent alone, not the one its name starts with.
    expect(post("Could @Fern Helper look?", true)).toBe("@cx-9 re: task-7k2 Could @Fern Helper look?");
    expect(post("@Fern Helper look with @otter", true)).toBe("@cx-9 re: task-7k2 look with @otter");
    // A name two agents share asks neither of them, nor the holder in their place.
    expect(post("Could @Sage look?")).toBe("re: task-7k2 Could @Sage look?");
    expect(post("Could @Sage look?", true)).toBe("re: task-7k2 Could @Sage look?");
    // Beside one that names an agent, it is passed over.
    expect(post("Could @Sage and @otter look?", true)).toBe("@otter re: task-7k2 Could @Sage and @otter look?");
  });

  const cooks = [{ name: "otter" }];
  it("puts the epic ahead of the words, after a leading agent so it still gets it", () => {
    expect(discussionMessage("yoke-ep1", " what next? ", cooks)).toEqual({ message: "re: epic-ep1 what next?", recipient: "what next?" });
    expect(discussionMessage("yoke-ep1", "@otter can you split this?", cooks)).toEqual({ message: "@otter re: epic-ep1 can you split this?", recipient: "@otter can you split this?" });
    expect(discussionMessage("yoke-ep1", "@nobody hi", cooks).message).toBe("re: epic-ep1 @nobody hi");
    // A bare agent's name goes as written, for the chat to ask for words.
    expect(discussionMessage("yoke-ep1", "@otter ", cooks)).toEqual({ message: "@otter", recipient: "@otter" });
  });
  it("leaves out the status line an agent's report ends with, and says one that is nothing else in words", () => {
    const said = (text: string) => discussionOf([], "yoke-ep1", [{ type: "agent_chat", id: "r", at: 1, from: { project: "p", name: "otter" }, to: { project: "p", name: "sous" }, text: `epic-ep1 ${text}` } as AgentChat])[0].text;
    expect(said("is up for review.\n\nSTATUS: DONE")).toBe("epic-ep1 is up for review.");
    expect(said("waits on the key.\n\n**STATUS: BLOCKED**")).toBe("epic-ep1 waits on the key.");
    expect(said("prints `STATUS: DONE` when it ends.")).toBe("epic-ep1 prints `STATUS: DONE` when it ends.");
    expect(said("ends like this:\n```\nSTATUS: DONE\n```")).toBe("epic-ep1 ends like this:\n```\nSTATUS: DONE\n```");
    expect(withComments([], [{ author: "otter", text: "STATUS: DONE_WITH_CONCERNS", created_at: "2026-12-27T00:00:00Z" }]).map((l) => l.text)).toEqual(["Done, with concerns."]);
  });
  it("starts a quote, list or code fence on its own line, so the chat and the discussion draw it", () => {
    expect(discussionMessage("yoke-ep1", "> quoted\nyes", cooks)).toEqual({ message: "re: epic-ep1\n> quoted\nyes", recipient: "> quoted\nyes" });
    expect(discussionMessage("yoke-ep1", "@otter > quoted", cooks).message).toBe("@otter re: epic-ep1\n> quoted");
    expect(discussionMessage("yoke-ep1", "- one", cooks).message).toBe("re: epic-ep1\n- one");
    expect(discussionMessage("yoke-ep1", "2. two", cooks).message).toBe("re: epic-ep1\n2. two");
    expect(discussionMessage("yoke-ep1", "```\ncode\n```", cooks).message).toBe("re: epic-ep1\n```\ncode\n```");
    expect(discussionMessage("yoke-ep1", ">= 5 of them", cooks).message).toBe("re: epic-ep1 >= 5 of them");
    const quote = { kind: "quote", blocks: [{ kind: "p", inline: [{ kind: "text", text: "quoted" }] }] };
    const posted = ["> quoted", "@otter > quoted"].map((words, n) => sent(`01${n}`, n, discussionMessage("yoke-ep1", words, cooks).message));
    expect(posted.map((e) => parseMarkdown((e as { text: string }).text)[1])).toEqual([quote, quote]);
    // The discussion drops the "re:" and keeps the quote at the start of its line.
    expect(discussionOf(turns(posted), "yoke-ep1").map((l) => l.text)).toEqual(["> quoted", "@otter\n> quoted"]);
    // A task's discussion does the same under its own "re: task-…".
    const asked = discussionMessage("yoke-7k2", "> quoted", cooks, false).message;
    expect(asked).toBe("re: task-7k2\n> quoted");
    expect(discussionOf(turns([sent("020", 2, asked)]), "yoke-7k2").map((l) => l.text)).toEqual(["> quoted"]);
  });
});
