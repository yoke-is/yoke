import { describe, expect, it } from "vitest";
import { encodeReply } from "./replyLogic";
import { turns, type ChatEvent } from "./thread";
import { answersAbove, groupTurns, privateIds, repliesLabel, summarize, threadRows, threadsIn } from "./threadLogic";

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

  it("is there while an agent only says how it goes, and not under a message nobody answered", () => {
    expect(line(sent("a", 1), said("a", 2, false))).toMatchObject({ count: 0, progress: true });
    expect(line(sent("a", 1))).toBeNull();
    expect(line({ type: "posted", id: "a", at: 1, file: "a.md", text: "Backup done" })).toBeNull();
    expect([0, 1, 2].map(repliesLabel)).toEqual(["See progress", "1 reply", "2 replies"]);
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
