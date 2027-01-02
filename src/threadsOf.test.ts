import { expect, it } from "vitest";
import { encodeReply } from "./replyLogic";
import { turns, type ChatEvent } from "./thread";
import { mentionsFirst, pageOf, threadsOf } from "./threadLogic";

const host = { name: "", role: "host" as const };
const sam = { role: "guest" as const, id: "m1", name: "Sam" };
const bo = { role: "guest" as const, id: "m2", name: "Bo" };
const sent = (id: string, at: number, over: object = {}) => ({ type: "sent", id, at, text: id, to: "p", label: "AD", ...over });
const said = (id: string, at: number, text = "ok", final = true) => ({ type: "reply", id, at, file: `${id}-${at}.md`, seq: null, is_final: final, text });
const of = (id: string) => ({ context: encodeReply({ id, source: `message|${id}`, from: "AD", text: "words" }) });
const view = { channels: [{ id: "general", name: "General", at: 0 }, { id: "c-launch", name: "launch", at: 1 }], placed: { b: "c-launch", b2: "c-launch" } };
const list = (viewer: Parameters<typeof threadsOf>[2], me: string[], ...events: object[]) => threadsOf(turns(events as ChatEvent[]), view, viewer, me, "p", () => []);
const rows = (...a: Parameters<typeof list>) => list(...a).map((t) => [t.root.id, t.channel]);

it("lists threads you started or replied to in every channel, the newest reply first", () => {
  const events = [
    sent("a", 1), sent("b", 2, { author: sam }), sent("b2", 3, { ...of("b") }), said("a", 4),
    // Others' own thread, a message nobody answered, and one an agent has only started on.
    sent("c", 5, { author: sam }), sent("c2", 6, { author: bo, ...of("c") }), sent("d", 7), sent("e", 8), said("e", 9, "on it", false),
  ];
  expect(rows(host, [], ...events)).toEqual([["a", "general"], ["b", "c-launch"]]);
  expect(rows(host, [], ...events, sent("a2", 10, { author: sam, ...of("a") }))[0]).toEqual(["a", "general"]);
  expect(rows(sam, [], ...events)).toEqual([["c", "general"], ["b", "c-launch"]]);
});

it("lists others' threads that mention you, in a message or an answer, but not in progress on one", () => {
  const others = (id: string, at: number, text: string) => sent(id, at, { author: bo, text });
  expect(rows(sam, ["Sam"], others("a", 1, "@Sam look"), said("a", 2), others("c", 3, "hi"), said("c", 4, "ask @Sam"), others("d", 5, "hi"), said("d", 6, "asking @Sam", false), said("d", 7, "done"), others("e", 8, "hi"), said("e", 9)))
    .toEqual([["c", "general"], ["a", "general"]]);
});

it("puts threads where someone else mentioned you first, the newest mention first, then the rest by newest reply", () => {
  const by = (id: string, at: number, text = id, over: object = {}) => sent(id, at, { author: bo, text, ...over });
  const all = list(sam, ["Sam"],
    by("old", 1, "@Sam look"), said("old", 20), by("new", 2), said("new", 10, "ask @Sam"),
    // Their own words name them, and a mention still being written isn't one yet.
    sent("own", 3, { author: sam, text: "@Sam: remember" }), said("own", 30), sent("busy", 4, { author: sam }), said("busy", 5, "for @Sam", false), said("busy", 25));
  expect(all.map((t) => [t.root.id, t.named])).toEqual([["own", 0], ["busy", 0], ["old", 1], ["new", 10]]);
  expect(mentionsFirst(all).map((t) => t.root.id)).toEqual(["new", "old", "own", "busy"]);
});

it("says who wrote the newest reply and what, and when someone else last did", () => {
  const [t] = list(host, [], sent("a", 1), said("a", 2, "From the agent"), sent("a2", 3, { text: "Thanks", ...of("a") }));
  expect(t.sum.newest).toMatchObject({ text: "Thanks", own: true });
  expect([t.sum.last, t.sum.lastOther]).toEqual([3, 2]);
});

it("counts what an agent posts in a thread as the Concierge's, once, and lists a thread by one that mentions you", () => {
  const post = (id: string, at: number, answers: string, text: string) => ({ type: "posted", id, at, file: `${id}.md`, text, answers });
  const [t] = list(host, [], sent("a", 1), said("a", 2), post("f", 3, "a", "It is live."));
  expect([t.sum.count, t.sum.who.length, t.sum.last, t.sum.lastOther]).toEqual([2, 1, 3, 3]);
  expect(t.sum.newest).toMatchObject({ text: "It is live.", own: false, by: { turn: { id: "f" } } });
  const others = sent("c", 1, { author: bo });
  expect(rows(sam, ["Sam"], others, post("f", 3, "c", "It is live."))).toEqual([]);
  expect(rows(sam, ["Sam"], others, post("f", 3, "c", "@Sam it is live."))).toEqual([["c", "general"]]);
});

it("lists a thread the viewer follows once it has a reply, and nothing for one that isn't there", () => {
  const others = [sent("c", 1, { author: bo }), said("c", 2), sent("d", 3, { author: bo }), sent("e", 4, { author: bo }), said("e", 5)];
  const followed = (viewer: typeof sam, me: string[], ids: string[], events: object[]) => threadsOf(turns(events as ChatEvent[]), view, viewer, me, "p", () => [], new Set(ids)).map((t) => [t.root.id, t.named]);
  expect(followed(sam, ["Sam"], ["c", "d", "gone"], others)).toEqual([["c", 0]]);
  expect(followed(sam, ["Sam"], ["d"], [...others, said("d", 6)])).toEqual([["d", 0]]);
  // Its first message deleted, what answered it doesn't bring it back.
  expect(followed(sam, ["Sam"], ["c"], [sent("c2", 6, { author: bo, ...of("c") }), said("c2", 7)])).toEqual([]);
  // Following adds nothing to a thread that is theirs anyway, and takes nothing from it.
  const named = [sent("f", 1, { author: bo, text: "@Sam look" }), said("f", 2)];
  expect(followed(sam, ["Sam"], ["f"], named)).toEqual(followed(sam, ["Sam"], [], named));
});

it("shows what waits on the person however far down the list it is", () => {
  expect(pageOf([1, 2, 3, 4, 5], 2, (n) => n === 4)).toEqual([1, 2, 4]);
});
