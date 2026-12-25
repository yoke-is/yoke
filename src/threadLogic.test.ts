import { describe, expect, it } from "vitest";
import { encodeReply } from "./replyLogic";
import { turns, type ChatEvent } from "./thread";
import { groupTurns, repliesLabel, summarize, threadsIn } from "./threadLogic";

const sam = { role: "guest" as const, id: "m1", name: "Sam" };
const sent = (id: string, at: number, over: object = {}) => ({ type: "sent", id, at, text: id, to: "p", label: "AD", ...over });
const said = (id: string, at: number, final = true) => ({ type: "reply", id, at, file: `${id}-${at}.md`, seq: null, is_final: final, text: "ok" });
const of = (id: string) => ({ context: encodeReply({ id, source: `message|${id}`, from: "AD", text: "words" }) });

function threads(...events: object[]) {
  const { groups, firstId } = groupTurns(turns(events as ChatEvent[]));
  return { groups, ...threadsIn(groups, firstId) };
}
const under = (t: ReturnType<typeof threads>) => Object.fromEntries([...t.under].map(([root, groups]) => [root, groups.map(([first]) => first.id)]));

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
});

describe("a thread's line", () => {
  const line = (...events: object[]) => {
    const t = threads(...events);
    return summarize(t.groups[0], t.under.get(t.groups[0][0].id) ?? [], (x) => x.author.role === "host", (x) => (x.cook ? ["Concierge"] : ["Concierge", x.label]));
  };

  it("counts people's replies and agents' answers, and names each writer once in the order they joined", () => {
    const sum = line(sent("a", 1), said("a", 2, false), said("a", 3), sent("b", 4, { ...of("a"), author: sam }), said("b", 5), sent("c", 6, of("b")))!;
    expect(sum.count).toBe(4);
    expect(sum.who.map((w) => ("person" in w ? w.person.name || w.person.role : "agent"))).toEqual(["agent", "Sam", expect.any(String)]);
    expect([sum.last, sum.lastOther]).toEqual([6, 5]);
  });

  it("counts a lead once, whether or not its answer is signed, and an agent beside it", () => {
    const writers = (...events: object[]) => {
      const t = threads(...events);
      return summarize(t.groups[0], t.under.get("a") ?? [], () => false, () => ["Concierge", "Yoke"])!.who.map((w) => ("agent" in w ? w.agent : "person"));
    };
    const lead = { label: "Yoke" };
    expect(writers(sent("a", 1, lead), { ...said("a", 2), from: "Concierge" }, said("a", 3), { ...said("a", 4), from: "Yoke" })).toEqual(["Concierge"]);
    expect(writers(sent("a", 1, lead), said("a", 2), { ...said("a", 3), from: "otter" })).toEqual(["", "otter"]);
    // The lead answered for the agent it was sent to; an agent named like the project is no lead.
    expect(writers(sent("a", 1, { cook: "Yoke", label: "Yoke" }), said("a", 2), { ...said("a", 3), from: "Concierge" })).toEqual(["Yoke", "Concierge"]);
  });

  it("is there while an agent only says how it goes, and not under a message nobody answered", () => {
    expect(line(sent("a", 1), said("a", 2, false))).toMatchObject({ count: 0, progress: true });
    expect(line(sent("a", 1))).toBeNull();
    expect(line({ type: "posted", id: "a", at: 1, file: "a.md", text: "Backup done" })).toBeNull();
    expect([0, 1, 2].map(repliesLabel)).toEqual(["See progress", "1 reply", "2 replies"]);
  });
});
