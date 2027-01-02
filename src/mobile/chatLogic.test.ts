import { describe, expect, it } from "vitest";
import { afterCommand, chatLines, lineOf, newPending, pendingLine, stillPending } from "./chatLogic";

const sent = (id: string, text: string, at: number, over = {}) => ({ type: "sent", id, at, text, to: "p1", label: "yoke", author: { name: "Sam", role: "host" }, ...over });
const reply = (id: string, text: string, at: number, over = {}) => ({ type: "reply", id, at, file: `${id}.1.md`, seq: 1, is_final: true, text, ...over });
const shown = (events: unknown[]) => chatLines(events).map((l) => [l.who, l.text]);

it("marks the person's own message Received while its answer is to come", () => {
  const sent = { type: "sent", id: "m1", at: 1_000, text: "Why is it slow?", to: "p", label: "Dragon", author: { name: "Sam", role: "host" } };
  const front = { type: "reply", id: "m1", at: 1_100, file: "front-m1", seq: null, is_final: false, text: "Passing it on." };
  const marks = (events: object[], now = 2_000) => chatLines(events, now).map((l) => [l.text, !!l.received]);
  expect(marks([sent, front])).toEqual([["Why is it slow?", true], ["Passing it on.", false]]);
  expect(marks([sent, front, { ...front, at: 1_200, file: "m1.md", is_final: true, text: "The badge." }])[0]).toEqual(["Why is it slow?", false]);
  // To several agents, it waits until each has answered.
  const both = [{ ...sent, group_id: "g1", cook: "a" }, { ...sent, id: "m2", group_id: "g1", cook: "b" }];
  const says = (id: string) => ({ type: "reply", id, at: 1_300, file: `${id}.md`, seq: null, is_final: true, text: "Done." });
  for (const [first, last] of [["m1", "m2"], ["m2", "m1"]]) {
    expect(marks([...both, says(first)])[0]).toEqual(["Why is it slow?", true]);
    expect(marks([...both, says(first), says(last)])[0]).toEqual(["Why is it slow?", false]);
  }
  expect(marks([{ ...sent, author: { id: "g", name: "Ann", role: "guest" } }])).toEqual([["Why is it slow?", false]]);
});

describe("a project's chat lines", () => {
  it("shows who said what, in time order", () => {
    expect(
      shown([
        sent("m1", "Ship it?", 1),
        sent("m2", "Me too", 2, { author: { id: "u2", name: "Ann", role: "guest" } }),
        reply("m1", "Shipped.", 3),
        { type: "posted", id: "o1", at: 4, file: "a.md", text: "Main is green." },
        sent("m3", "Status?", 5, { cook: "eng1", label: "eng1" }),
        reply("m3", "Testing.", 6),
      ]),
    ).toEqual([["You", "Ship it?"], ["Ann", "Me too"], ["Concierge", "Shipped."], ["Concierge", "Main is green."], ["You", "Status?"], ["eng1", "Testing."]]);
  });

  it("shows an event the Mac sent twice once, and a message to several agents once with each answer", () => {
    const a = sent("m1", "All of you: status", 1, { cook: "eng1", label: "eng1", group_id: "g" });
    const b = sent("m2", "All of you: status", 1, { cook: "eng2", label: "eng2", group_id: "g" });
    expect(shown([a, b, a, reply("m1", "Fine", 2), reply("m2", "Busy", 3), reply("m1", "Fine", 2)])).toEqual([["You", "All of you: status"], ["eng1", "Fine"], ["eng2", "Busy"]]);
  });

  it("keeps answers whose question is older than what the Mac sent, once each and under no one's name", () => {
    const posts = Array.from({ length: 28 }, (_, i) => ({ type: "posted", id: `o${i}`, at: 10 + i, file: `${i}.md`, text: `Post ${i}` }));
    const events = [reply("m1", "Halfway.", 9, { is_final: false, file: "m1.0.md" }), ...posts, reply("m1", "Done.", 50)];
    expect(shown([...events, events[29]])).toEqual([["Agent", "Halfway."], ...posts.map((p) => ["Concierge", p.text]), ["Agent", "Done."]]);
    expect(shown([{ type: "bot", id: "b1", at: 1, alias: "pal", role: "bot", from: "Pal", text: "Hello" }])).toEqual([["Pal", "Hello"]]);
    // Its question is in the list, only later: the Mac sent its latest again.
    expect(shown([reply("m2", "Fine.", 2), sent("m2", "All well?", 1)])).toEqual([["You", "All well?"], ["Concierge", "Fine."]]);
  });

  it("hides Yoke's marks, room chatter and deleted messages, and marks a cancelled one", () => {
    const lines = chatLines([
      sent("m1", "One", 1),
      reply("m1", "<!-- yoke:needs-answer -->\nWhich one?", 2),
      sent("m2", "Two", 3),
      reply("m2", "<!-- yoke:room-conversation -->", 4),
      sent("m3", "Three", 5),
      { type: "cancelled", id: "m3", at: 6 },
      sent("m4", "Four", 7),
      { type: "cancelled", id: "m4", at: 8, deleted: true },
    ]);
    expect(lines.map((l) => l.text)).toEqual(["One", "Which one?", "Two", "Three"]);
    expect(lines[3].cancelled).toBe(true);
  });
});

describe("a message on its way", () => {
  const start = () => ({ ...newPending(1, "p1", "hi", [sent("old", "hi", 1)]), id: "c1", state: "queued" as const });
  const took = () => ({ ...start(), state: "delivered" as const });

  it("follows the core forward only, and keeps why the Mac refused it", () => {
    const p = afterCommand(start(), { state: "sent" });
    expect(p.state).toBe("sent");
    expect(afterCommand(p, { state: "queued" })).toBe(p);
    expect(pendingLine(afterCommand(p, null), "imac")).toContain("lost track of it");
    expect(afterCommand(p, { state: "acked", ack: { status: "done" } }).state).toBe("delivered");
    const no = afterCommand(p, { state: "acked", ack: { status: "refused", error: "No such project on this Mac." } });
    expect(pendingLine(no, "imac")).toBe("Not sent. No such project on this Mac.");
    expect(pendingLine(start(), "imac")).toBe("Waiting to reach imac");
  });

  it("goes once the thread has it, not for the same words said earlier", () => {
    const p = took();
    expect(stillPending([p], "p1", [sent("old", "hi", 1)])).toEqual([p]);
    expect(stillPending([p], "p2", [sent("new", "hi", 2)])).toEqual([p]);
    expect(stillPending([p], "p1", [sent("old", "hi", 1), sent("new", "hi", 2)])).toEqual([]);
  });

  it("stays until the Mac took it, so a refusal shows even when the same words were typed there", () => {
    const events = [sent("new", "hi", 2)];
    let p = afterCommand(start(), { state: "sent" });
    expect(stillPending([start()], "p1", events)).toHaveLength(1);
    expect(stillPending([p], "p1", events)).toEqual([p]);
    p = afterCommand(p, { state: "acked", ack: { status: "failed", error: "No agent is running." } });
    expect(stillPending([p], "p1", events)).toEqual([p]);
  });

  it("the same words sent twice take one message each", () => {
    const [a, b] = [took(), { ...took(), n: 2, id: "c2" }];
    const left = stillPending([a, b], "p1", [sent("new", "hi", 2)]);
    expect(left.map((p) => p.n)).toEqual([b.n]);
    expect(stillPending(left, "p1", [sent("new", "hi", 2)])).toHaveLength(1);
    expect(stillPending(left, "p1", [sent("new", "hi", 2), sent("next", "hi", 3)])).toEqual([]);
  });

  it("goes for one whose key the Mac hid, not for other words", () => {
    const p = { ...took(), text: "key sk-1" };
    expect(stillPending([p], "p1", [sent("new", "Something else", 2)])).toEqual([p]);
    expect(stillPending([p], "p1", [sent("new", "key [REDACTED SECRET]", 2)])).toEqual([]);
  });
});

describe("the line a message link opens", () => {
  const events = [sent("m1", "Ship it?", 1), reply("m1", "On it.", 2), sent("m2", "And the docs?", 3), reply("m1", "Shipped.", 4, { file: "m1.2.md", seq: 2 }), { type: "posted", id: "o1", at: 5, file: "a.md", text: "Merge it?" }];
  const text = (id: string, from: unknown[] = events) => chatLines(from).find((l) => l.key === lineOf(from, id))?.text;

  it("is the message's newest answer, the message when nothing answered it, or a post", () => {
    expect(text("m1")).toBe("Shipped.");
    expect(text("m2")).toBe("And the docs?");
    expect(text("o1")).toBe("Merge it?");
    // Its question is older than what the Mac sent.
    expect(text("m1", events.slice(1))).toBe("Shipped.");
  });

  it("is none for a message this phone doesn't have", () => {
    expect(lineOf(events, "m9")).toBeNull();
    expect(lineOf([], "m1")).toBeNull();
  });
});

it("shows an edited message by its new words, wherever the edit comes after it", () => {
  const edit = { type: "edited", id: "m1", at: 9, text: "Ship Tuesday" };
  expect(shown([sent("m1", "Ship Monday", 1), reply("m1", "OK.", 2), edit])).toEqual([["You", "Ship Tuesday"], ["Concierge", "OK."]]);
  // The message itself is older than what the Mac sent.
  expect(shown([reply("m1", "OK.", 2), edit])).toEqual([["Agent", "OK."]]);
});
