import { expect, it } from "vitest";
import { personMentions } from "./peopleMentionLogic";
import { encodeReply } from "./replyLogic";
import { turns, type ChatEvent } from "./thread";
import { pageOf, threadsOf } from "./threadLogic";

const host = { name: "", role: "host" as const };
const sam = { role: "guest" as const, id: "m1", name: "Sam" };
const bo = { role: "guest" as const, id: "m2", name: "Bo" };
const sent = (id: string, at: number, over: object = {}) => ({ type: "sent", id, at, text: id, to: "p", label: "AD", ...over });
const said = (id: string, at: number, text = "ok", final = true) => ({ type: "reply", id, at, file: `${id}-${at}.md`, seq: null, is_final: final, text });
const of = (id: string) => ({ context: encodeReply({ id, source: `message|${id}`, from: "AD", text: "words" }) });
const view = { channels: [{ id: "general", name: "General", at: 0 }, { id: "c-launch", name: "launch", at: 1 }], placed: { b: "c-launch", b2: "c-launch" } };
const list = (viewer: Parameters<typeof threadsOf>[2], me: string[], ...events: object[]) => threadsOf(turns(events as ChatEvent[]), view, viewer, me);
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

it("lists a thread that names you only by your whole name with a space, and not one that names someone else so", () => {
  const people = personMentions("p", [{ name: "Ana Lee", self: true }, { name: "Ana Ortiz" }], []);
  const others = (id: string, at: number, text: string) => sent(id, at, { author: bo, text });
  const events = [others("a", 1, "@Ana Lee look"), said("a", 2), others("b", 3, "@Ana Ortiz look"), said("b", 4), others("c", 5, "hi"), said("c", 6, "That is for @Ana Lee.")];
  const listed = threadsOf(turns(events as ChatEvent[]), view, host, ["Ana-Lee"], people).map((t) => t.root.id);
  expect(listed).toEqual(["c", "a"]);
});

it("says who wrote the newest reply and what, and when someone else last did", () => {
  const [t] = list(host, [], sent("a", 1), said("a", 2, "From the agent"), sent("a2", 3, { text: "Thanks", ...of("a") }));
  expect(t.sum.newest).toMatchObject({ text: "Thanks", own: true });
  expect([t.sum.last, t.sum.lastOther]).toEqual([3, 2]);
});

it("shows what waits on the person however far down the list it is", () => {
  expect(pageOf([1, 2, 3, 4, 5], 2, (n) => n === 4)).toEqual([1, 2, 4]);
});
