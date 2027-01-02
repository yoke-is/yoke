import { describe, expect, it } from "vitest";
import { encodeReply } from "./replyLogic";
import { turns, type ChatEvent } from "./thread";
import { answersAbove, firstWords, groupTurns, nameFromAnswers, privateIds, repliesLabel, summarize, threadRows, threadsIn } from "./threadLogic";

const sam = { role: "guest" as const, id: "m1", name: "Sam" };
const sent = (id: string, at: number, over: object = {}) => ({ type: "sent", id, at, text: id, to: "p", label: "AD", ...over });
const said = (id: string, at: number, final = true) => ({ type: "reply", id, at, file: `${id}-${at}.md`, seq: null, is_final: final, text: "ok" });
const posted = (id: string, at: number, answers?: string) => ({ type: "posted", id, at, file: `${id}.md`, text: "Done", ...(answers && { answers }) });
const of = (id: string) => ({ context: encodeReply({ id, source: `message|${id}`, from: "AD", text: "words" }) });

function threads(...events: object[]) {
  const { groups, firstId } = groupTurns(turns(events as ChatEvent[]));
  return { groups, ...threadsIn(groups, firstId) };
}
const under = (t: ReturnType<typeof threads>) => Object.fromEntries([...t.under].map(([root, groups]) => [root, groups.map(([first]) => first.id)]));

describe("what a reply's quote would repeat", () => {
  const above = (events: object[], id: string, key: string) => {
    const t = threads(...events);
    const rows = threadRows([t.groups[0], ...(t.under.get(t.groups[0][0].id) ?? [])]);
    const first = t.groups.find(([x]) => x.id === id)![0];
    return answersAbove(rows, key, first.author, first);
  };

  it("is the message right above, or the answer there", () => {
    const events = [sent("a", 1), said("a", 2), sent("b", 3, { author: sam, ...of("a") }), sent("c", 4, of("b"))];
    expect(above(events, "b", "a#0")).toBe(true);
    expect(above(events, "c", "b")).toBe(true);
  });

  it("isn't an older message with someone else's words or an answer since", () => {
    const events = [sent("a", 1), said("a", 2), sent("b", 3, { author: sam, ...of("a") }), sent("c", 4, of("a")), said("c", 5), sent("d", 6, of("a"))];
    expect(above(events, "b", "a")).toBe(false);
    expect(above(events, "c", "a#0")).toBe(false);
    expect(above(events, "d", "a#0")).toBe(false);
  });

  it("looks past the writer's own messages and past progress", () => {
    const events = [sent("a", 1), said("a", 2), sent("b", 3, of("a")), said("b", 4, false), sent("c", 5, of("a"))];
    expect(above(events, "c", "a#0")).toBe(true);
    expect(above(events, "c", "a")).toBe(false);
  });

  it("knows a message sent to several agents by any copy, and keeps the first message first", () => {
    const events = [sent("a", 9, { group_id: "g", cook: "x" }), sent("b", 9, { group_id: "g", cook: "y" }), sent("c", 10, { author: sam, ...of("b") })];
    expect(above(events, "c", "b")).toBe(true);
    const late = [sent("a", 9), said("a", 2), sent("c", 10, { author: sam, ...of("a") })];
    expect(above(late, "c", "a#0")).toBe(true);
  });

  it("counts what an agent posts in the thread where it is listed", () => {
    const events = [sent("a", 1), said("a", 2), posted("f", 3, "a"), sent("b", 4, of("f"))];
    expect(above(events, "b", "f#0")).toBe(true);
    expect(above(events, "b", "a#0")).toBe(false);
  });

  it("lists the front line's reply with the first message, and elsewhere as a message of its own", () => {
    const front = (id: string, at: number) => ({ type: "reply", id, at, file: `front-${id}`, seq: null, is_final: false, text: "Passing it on." });
    const first = [sent("a", 1), said("a", 2), front("a", 3), sent("b", 4, of("a"))];
    // Progress comes before the answer in the anchors, so the answer is a#1.
    expect(above(first, "b", "a#1")).toBe(true);
    const later = [sent("a", 1), said("a", 2), sent("b", 3, of("a")), front("b", 4), sent("c", 5, of("a"))];
    expect(above(later, "c", "b#0")).toBe(true);
    expect(above(later, "c", "a#0")).toBe(false);
  });

  it("passes over a reply that shows nothing", () => {
    const events = [sent("a", 1), said("a", 2), sent("b", 3, of("a")), { ...said("b", 4), text: "<!-- yoke:room-conversation -->" }, sent("c", 5, of("a"))];
    expect(above(events, "c", "a#0")).toBe(true);
  });
});

describe("threads", () => {
  it("puts a reply to a reply in the first message's thread", () => {
    const t = threads(sent("a", 1), sent("b", 2, of("a")), sent("c", 3, of("b")), sent("d", 4));
    expect(under(t)).toEqual({ a: ["b", "c"] });
    expect([t.top("c"), t.top("d"), t.goesTo(of("c").context), t.goesTo(undefined)]).toEqual(["a", "d", "a", null]);
  });

  it("leaves in the channel a message whose quoted one isn't there", () => {
    const t = threads(sent("b", 2, of("gone")));
    expect(under(t)).toEqual({});
    expect(t.goesTo(of("gone").context)).toBeNull();
  });

  it("never loses messages that quote each other or themselves", () => {
    const t = threads(sent("a", 1, of("b")), sent("b", 2, of("a")), sent("c", 3, of("c")));
    const tops = t.groups.filter(([first]) => t.top(first.id) === first.id).map(([first]) => first.id);
    expect([...tops, ...Object.values(under(t)).flat()].sort()).toEqual(["a", "b", "c"]);
  });

  it("answers any copy of a message sent to several agents in one thread", () => {
    const t = threads(sent("a", 1, { group_id: "g", cook: "x" }), sent("b", 1, { group_id: "g", cook: "y" }), sent("c", 2, of("b")));
    expect(under(t)).toEqual({ a: ["c"] });
  });

  it("puts what people answered Yoke's note that a message may not have arrived in that message's thread", () => {
    const note = (id: string, about: string) => ({ type: "posted", id, at: 2, file: `send-unconfirmed-${about}.md`, text: "Yoke couldn't confirm that AD got this message." });
    const t = threads(sent("a", 1), note("n", "a"), sent("b", 3, of("n")), sent("c", 4, of("b")));
    expect(under(t)).toEqual({ a: ["b", "c"] });
    // Sent to several agents, the message is drawn once, as its first send.
    const both = threads(sent("x", 1, { group_id: "g", cook: "x" }), sent("y", 1, { group_id: "g", cook: "y" }), note("n", "y"), sent("z", 3, of("n")));
    expect(under(both)).toEqual({ x: ["z"] });
  });

  it("puts what an agent posts in the thread of the message it answers", () => {
    const t = threads(sent("a", 1), sent("b", 2, of("a")), posted("p", 3, "b"), posted("q", 4, "p"), posted("r", 5), posted("s", 6, "gone"));
    expect(under(t)).toEqual({ a: ["b", "p", "q"] });
    expect(["r", "s"].map(t.top)).toEqual(["r", "s"]);
  });

  it("puts a post under an invited person's message even when their Mac's clock is ahead", () => {
    expect(under(threads(sent("a", 9, { author: sam }), posted("p", 3, "a")))).toEqual({ a: ["p"] });
  });

  it("puts nothing under Help", () => {
    const help = { type: "bot", id: "h", at: 1, alias: "help", role: "me", from: "", text: "How?" };
    expect(under(threads(help, posted("p", 2, "h")))).toEqual({});
  });

  it("keeps a post that answers a private message private", () => {
    const events = [sent("a", 1), sent("i", 2, { text: "<!-- yoke:imessage {} -->\nHi" }), posted("p", 3, "i"), posted("q", 4, "p"), posted("r", 5, "a")];
    expect([...privateIds(events as ChatEvent[])]).toEqual(["i", "p", "q"]);
  });
});

describe("a thread's name", () => {
  const named = (id: string, at: number, text: string, over: object = {}) => ({ ...said(id, at), text, ...over });
  const mark = (name: string) => `Done.\n\n<!-- yoke:thread-name ${name} -->`;
  const name = (...events: object[]) => nameFromAnswers(events as ChatEvent[], threads(...events), "a", false);
  const invited = (...events: object[]) => nameFromAnswers(events as ChatEvent[], threads(...events), "a", true);

  it("is the one its newest answer gives", () => {
    const first = [sent("a", 1), named("a", 2, "No name here."), sent("b", 3, of("a")), named("b", 4, mark("Checkout crash"))];
    expect(name(...first)).toBe("Checkout crash");
    expect(name(...first, sent("c", 5, of("b")), named("c", 6, mark("Card payments")))).toBe("Card payments");
    expect(name(...first, sent("c", 5, of("b")), named("c", 6, "Done, with no name."))).toBe("Checkout crash");
  });

  it("is replaced for an invited person only by one the host's Mac checked", () => {
    const first = [sent("a", 1), named("a", 2, mark("Checkout crash")), sent("b", 3, of("a"))];
    const checked = (words: string) => `${mark(words)}\n<!-- yoke:thread-name-checked -->`;
    expect(invited(...first, named("b", 4, mark("Card payments")))).toBe("Checkout crash");
    expect(invited(...first, named("b", 4, checked("Card payments")))).toBe("Card payments");
    expect(invited(...first, named("b", 4, checked("Card payments")), named("b", 5, mark("Old cards")))).toBe("Card payments");
  });

  it("comes only from a finished answer in that thread", () => {
    expect(name(sent("a", 1), named("a", 2, mark("Still working"), { is_final: false }))).toBe("");
    expect(name(sent("a", 1), sent("z", 2), named("z", 3, mark("Another thread")))).toBe("");
  });

  it("never comes from an answer only the host may see", () => {
    const secret = sent("i", 3, { ...of("a"), text: "<!-- yoke:imessage quoted -->\nPrivate words" });
    expect(name(sent("a", 1), secret, named("i", 4, mark("Private plan")))).toBe("");
    expect(name(sent("a", 1), secret, named("i", 4, mark("Private plan")), named("a", 5, mark("Launch date")))).toBe("");
    // Nor from a later one, which sums up the private words too.
    expect(name(sent("a", 1), named("a", 2, mark("Launch date")), secret, sent("b", 5, of("a")), named("b", 6, mark("Private plan")))).toBe("Launch date");
    // One in another thread changes nothing here.
    expect(name(sent("a", 1), { ...secret, context: undefined }, named("a", 4, mark("Launch date")))).toBe("Launch date");
    // Nor from one to a reply to Yoke's note about such a message, which hangs in this thread too.
    const note = { type: "posted", id: "n", at: 4, file: "send-unconfirmed-i.md", text: "Yoke couldn't confirm that AD got this message." };
    expect(name(sent("a", 1), secret, note, sent("b", 5, of("n")), named("b", 6, mark("Private plan")))).toBe("");
  });

  it("never comes from an answer that was deleted, nor from one to a deleted message", () => {
    const first = [sent("a", 1), named("a", 2, mark("Old plan")), sent("b", 3, of("a")), named("b", 4, mark("New plan"))];
    const deleted = (id: string) => ({ type: "cancelled", id, at: 9, deleted: true });
    expect(name(...first)).toBe("New plan");
    expect(name(...first, deleted("b"))).toBe("Old plan");
    expect(name(...first, deleted("a/a-2.md"), deleted("b"))).toBe("");
  });

  it("never comes from an answer after a private message that was deleted since", () => {
    const secret = sent("i", 3, { ...of("a"), text: "<!-- yoke:imessage quoted -->\nPrivate words" });
    const gone = (id: string) => ({ type: "cancelled", id, at: 9, deleted: true });
    const first = [sent("a", 1), named("a", 2, mark("Launch date")), secret];
    const later = [sent("b", 5, of("a")), named("b", 6, mark("Private plan"))];
    const drawn = (root: string, ...events: object[]) => nameFromAnswers(events as ChatEvent[], threads(...events), root, false);
    expect(drawn("a", ...first, ...later, gone("i"))).toBe("Launch date");
    // Nor through a deleted message between, which leaves the later ones a thread of their own.
    expect(drawn("c", ...first, ...later, sent("c", 7, of("b")), named("c", 8, mark("Private plan")), gone("i"), gone("b"))).toBe("");
    expect(drawn("z", ...first, sent("z", 5), named("z", 6, mark("Another thread")), gone("i"))).toBe("Another thread");
    // Nor after one sent to several agents and quoted by another copy than the first, or one that answers Yoke's note.
    const copies = [sent("a", 1, { group_id: "g", cook: "x" }), sent("a2", 1, { group_id: "g", cook: "y" }), named("a", 2, mark("Launch date"))];
    expect(drawn("a", ...copies, { ...secret, ...of("a2") }, ...later, gone("i"))).toBe("Launch date");
    const note = { type: "posted", id: "n", at: 2, file: "send-unconfirmed-a.md", text: "Yoke couldn't confirm that AD got this message." };
    expect(drawn("a", ...first.slice(0, 2), note, { ...secret, ...of("n") }, ...later, gone("i"))).toBe("Launch date");
  });

  it("isn't read from code, which only shows how the mark is written", () => {
    expect(name(sent("a", 1), named("a", 2, "```\n<!-- yoke:thread-name Example -->\n```"))).toBe("");
    expect(name(sent("a", 1), named("a", 2, "~~~\n<!-- yoke:thread-name Never closed -->"))).toBe("");
    expect(name(sent("a", 1), named("a", 2, mark("After code").replace("Done.", "```sh\nls\n```")))).toBe("After code");
    expect(name(sent("a", 1), named("a", 2, mark("Fences").replace("Done.", "Wrap it in ``` or ~~~.")))).toBe("Fences");
  });

  it("is one plain line, cut after a whole word when it is long", () => {
    expect(name(sent("a", 1), named("a", 2, mark("  **Card**   `payments`\u202e ")))).toBe("Card payments");
    const sentence = "The checkout page crashes for people who pay with an old card, and the fix goes out today";
    expect(name(sent("a", 1), named("a", 2, mark(sentence)))).toBe(sentence);
    expect(name(sent("a", 1), named("a", 2, mark(`${sentence} once the last two tests on the payment form have passed`)))).toBe(`${sentence} once the last two tests on the payment form have…`);
    expect([...name(sent("a", 1), named("a", 2, mark("x".repeat(200))))]).toHaveLength(140);
  });

  it("is the first words of the first message until there is one", () => {
    expect(firstWords("\n**Ship** the page?\nIt is ready.")).toBe("Ship the page?");
    expect(firstWords("")).toBe("Thread");
  });
});

describe("a thread's line", () => {
  const line = (...events: object[]) => {
    const t = threads(...events);
    return summarize(t.groups[0], t.under.get(t.groups[0][0].id) ?? [], (x) => x.author.role === "host", "p");
  };

  it("counts people's replies and agents' answers, and names each writer once in the order they joined", () => {
    const sum = line(sent("a", 1), said("a", 2, false), said("a", 3), sent("b", 4, { ...of("a"), author: sam }), said("b", 5), sent("c", 6, of("b")))!;
    expect(sum.count).toBe(4);
    expect(sum.who.map((w) => ("person" in w ? w.person.name || w.person.role : "agent"))).toEqual(["agent", "Sam", expect.any(String)]);
    expect([sum.last, sum.lastOther]).toEqual([6, 5]);
  });

  it("counts a post as the Concierge's reply, in its last reply time too", () => {
    const sum = line(sent("a", 1), said("a", 2), posted("p", 7, "a"))!;
    expect([sum.count, sum.last, sum.lastOther]).toEqual([2, 7, 7]);
    expect(sum.who, "the Concierge once, though it answered and posted").toHaveLength(1);
    expect("agent" in sum.who[0]).toBe(true);
    expect(line(posted("p", 1), posted("q", 3, "p"))).toMatchObject({ count: 1, last: 3 });
  });

  it("leaves out an answer that only marks its message as room conversation", () => {
    const room = (id: string, at: number, text = "<!-- yoke:room-conversation -->", final = true) => ({ ...said(id, at, final), text });
    expect(line(sent("a", 1), room("a", 2))).toBeNull();
    expect(line(sent("a", 1), room("a", 2, "<!-- yoke:quiet -->\n<!-- yoke:room-conversation -->\n"))).toBeNull();
    expect(line(sent("a", 1), room("a", 2, undefined, false))).toBeNull();
    const sum = line(sent("a", 1), sent("b", 3, { ...of("a"), author: sam }), room("b", 9))!;
    expect([sum.count, sum.who.length, sum.last, sum.lastOther, sum.newest!.text]).toEqual([1, 1, 3, 3, "b"]);
    // With words of its own there is something to read.
    expect(line(sent("a", 1), room("a", 2, "<!-- yoke:room-conversation -->\nI left that one."))).toMatchObject({ count: 1, lastOther: 2 });
  });

  it("is there while an agent only says how it goes, and not under a message nobody answered", () => {
    expect(line(sent("a", 1), said("a", 2, false))).toMatchObject({ count: 0, progress: true });
    expect(line(sent("a", 1))).toBeNull();
    expect(line({ type: "posted", id: "a", at: 1, file: "a.md", text: "Backup done" })).toBeNull();
    expect([0, 1, 2].map(repliesLabel)).toEqual(["See progress", "1 reply", "2 replies"]);
  });

  it("leaves out the front line's reply to the first message, which shows in the channel", () => {
    const front = (id: string, at: number, is_final: boolean) => ({ type: "reply", id, at, file: `front-${id}`, seq: null, is_final, text: "Passing it on." });
    expect(line(sent("a", 1), front("a", 2, false))).toBeNull();
    expect(line(sent("a", 1), front("a", 2, true), said("a", 3))).toMatchObject({ count: 1, last: 3 });
    // A reply in the thread has its own there.
    expect(line(sent("a", 1), said("a", 2), sent("b", 3, of("a")), front("b", 4, true))).toMatchObject({ count: 3, last: 4 });
  });
});

describe("what no secret link holds", () => {
  it("takes in Yoke's note about a private message, and what quotes the note", () => {
    const note = (id: string, about: string) => ({ type: "posted", id, at: 4, file: `send-unconfirmed-${about}.md`, text: "Yoke couldn't confirm that AD got this message." });
    const events = [
      sent("i", 1, { text: '<!-- yoke:imessage {"chat":"c","message":"m"} Private. -->\nBook the clinic' }), sent("q", 2, of("i")), sent("m", 3),
      note("ni", "i"), note("nq", "q"), note("nm", "m"), sent("about", 5, of("nq")), sent("other", 6, of("nm")),
    ] as ChatEvent[];
    expect([...privateIds(events)].sort()).toEqual(["about", "i", "ni", "nq", "q"]);
  });
});
