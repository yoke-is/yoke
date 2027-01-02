import { expect, it } from "vitest";
import { decisionIn, updatesIn, waitingOnOthers } from "./catchUpLogic";
import { ONLY_GENERAL } from "./channelsLogic";
import { encodeReply } from "./replyLogic";
import { turns, type ChatEvent } from "./thread";
import { threadsOf } from "./threadLogic";

const host = { role: "host" as const, name: "Dana" };
const kim = { role: "guest" as const, id: "m9", name: "Kim" };
const sent = (id: string, at: number, over: object = {}) => ({ type: "sent", id, at, text: id, to: "p", label: "AD", ...over });
const answer = (id: string, at: number, text: string) => ({ type: "reply", id, at, file: `${id}-${at}.md`, seq: null, is_final: true, text });
const posted = (id: string, at: number, text: string, answers?: string) => ({ type: "posted", id, at, file: `${id}.md`, text, ...(answers && { answers }) });
const under = (id: string) => ({ context: encodeReply({ id, source: `message|${id}`, from: "AD", text: "words" }) });

const listed = (events: object[], asked: string[] = []) => {
  const all = turns(events as ChatEvent[]);
  return updatesIn(all, threadsOf(all, ONLY_GENERAL, host, [], "p", () => []), host, new Set(asked)).map((u) => [u.key, u.decision ? "decision" : u.thread ? "thread" : "post"]);
};

it("lists only the viewer's own messages that wait for an agent", () => {
  const all = turns([
    sent("old", 1), sent("answered", 2), answer("answered", 3, "Done."), sent("kims", 4, { author: kim }),
    sent("cancelled", 5), { type: "cancelled", id: "cancelled", at: 6 }, sent("people", 7, { unwatched: true, text: "@Dana Look at this" }), sent("new", 8), posted("post", 9, "Hello"),
  ] as never);
  expect(waitingOnOthers(all, host).map((t) => t.id)).toEqual(["new", "old"]);
});

it("lists a thread once, by the newest message someone else wrote in it", () => {
  expect(listed([
    sent("a", 1), answer("a", 2, "First."), sent("b", 3, { ...under("a"), author: kim }), sent("c", 4, under("a")),
    sent("theirs", 5, { author: kim }), answer("theirs", 6, "Not the viewer's thread."),
  ])).toEqual([["b", "thread"]]);
});

it("goes by the newest answer that shows, not one that only marks its message as room conversation", () => {
  expect(listed([
    sent("a", 1), answer("a", 2, "First."), sent("b", 3, under("a")), answer("b", 4, "<!-- yoke:room-conversation -->"),
  ])).toEqual([["a#0", "thread"]]);
});

it("lists what the Concierge posted on its own, once, but not a quiet line or an answer in another's thread", () => {
  expect(listed([
    posted("news", 1, "The site is live."), posted("hush", 2, "<!-- yoke:quiet -->\nRoutine."),
    sent("theirs", 3, { author: kim }), posted("reply", 4, "For Kim.", "theirs"),
    posted("root", 5, "Pick a logo."), sent("mine", 6, under("root")), answer("mine", 7, "Taken."),
  ])).toEqual([["mine#0", "thread"], ["news#0", "post"]]);
});

it("marks as a decision only the Concierge's own words for one", () => {
  expect(decisionIn("<!-- yoke:arci -->\n**Unblocked task-ab1.2: I decided to keep the blue logo.**\nWhy: contrast.")).toBe("Unblocked task-ab1.2: I decided to keep the blue logo.");
  expect(decisionIn("We decided to keep the blue logo.")).toBeNull();
  expect(listed([sent("kims", 1, { author: kim }), answer("kims", 2, "Unblocked task-ab1: I decided to ship."), answer("kims", 3, "Shipped.")])).toEqual([["kims#0", "decision"]]);
});

it("leaves out the message that waits on the viewer", () => {
  expect(listed([posted("q", 1, "Shall I go on?"), posted("news", 2, "Live.")], ["q#0"])).toEqual([["news#0", "post"]]);
});

it("doesn't wait for an answer to a thumb on a picture", () => {
  const up = { ...sent("up", 2, { text: "\u{1F44D}" }), context: encodeReply({ id: "shot", source: "image|shot", from: "AD", text: "words", image: 1 }) };
  expect(waitingOnOthers(turns([sent("a", 1), up] as never), host).map((t) => t.id)).toEqual(["a"]);
});

it("still waits for an answer to a message handed to a researcher", () => {
  const receipt = { ...answer("a", 2, "<!-- yoke:front-desk-receipt -->\nSage is looking into it."), is_final: false };
  const all = turns([sent("a", 1), receipt] as never);
  expect(all[0].handedOff).toBe(true);
  expect(waitingOnOthers(all, host).map((t) => t.id)).toEqual(["a"]);
});
