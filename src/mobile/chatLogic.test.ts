import { describe, expect, it } from "vitest";
import { afterCommand, chatLines, newPending, nextChange, pendingLine, stillPending } from "./chatLogic";

const sent = (id: string, text: string, at: number, over = {}) => ({ type: "sent", id, at, text, to: "p1", label: "yoke", author: { name: "Sam", role: "host" }, ...over });
const reply = (id: string, text: string, at: number, over = {}) => ({ type: "reply", id, at, file: `${id}.1.md`, seq: 1, is_final: true, text, ...over });
const shown = (events: unknown[]) => chatLines(events, 0).map((l) => [l.who, l.text]);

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
    ], 0);
    expect(lines.map((l) => l.text)).toEqual(["One", "Which one?", "Two", "Three"]);
    expect(lines[3].cancelled).toBe(true);
  });
});

describe("a message that may not have arrived", () => {
  const MIN = 60_000;
  const note = (id: string, name: string) => ({ type: "posted", id: `n-${id}`, at: 2, file: `send-unconfirmed-${id}.md`, text: `Yoke couldn't confirm that ${name} got this message.` });
  const unsure = (name: string) => `Yoke couldn't confirm that ${name} got this message. It may have arrived: check before sending it again.`;
  const said = (events: unknown[], now: number) => chatLines(events, now).map((l) => [l.who, l.text, l.unconfirmed]);

  it("says so under the message, never as a post, and after 10 minutes that no answer came", () => {
    const events = [sent("m1", "Ship it", 0), note("m1", "Concierge"), sent("m2", "Status?", 1)];
    expect(said(events, 10 * MIN - 1)).toEqual([["You", "Ship it", [unsure("Concierge")]], ["You", "Status?", undefined]]);
    expect(said(events, 10 * MIN)[0][2]).toEqual([`No answer from Concierge after 10 minutes. ${unsure("Concierge")}`]);
  });

  it("stops once it is answered, cancelled or asked again", () => {
    const events = [sent("m1", "Ship it", 0), note("m1", "Concierge")];
    for (const after of [reply("m1", "On it.", 3, { is_final: false }), { type: "cancelled", id: "m1", at: 3 }, { type: "asked_again", id: "m1", at: 3, resent: true }]) {
      expect(said([...events, after], 20 * MIN)[0]).toEqual(["You", "Ship it", undefined]);
    }
  });

  it("names each agent of a message to several that it may not have reached", () => {
    const to = (id: string, name: string) => sent(id, "All: status", 0, { cook: name, label: name, group_id: "g" });
    const events = [to("m1", "eng1"), to("m2", "eng2"), to("m3", "eng3"), note("m2", "eng2"), note("m3", "eng3")];
    expect(said(events, MIN)).toEqual([["You", "All: status", [unsure("eng2"), unsure("eng3")]]]);
  });

  it("counts each agent's 10 minutes from when its own copy was sent", () => {
    const to = (id: string, name: string, at: number) => sent(id, "All: status", at, { cook: name, label: name, group_id: "g" });
    const events = [to("m1", "eng1", 0), to("m2", "eng2", MIN), note("m1", "eng1"), note("m2", "eng2")];
    expect(nextChange(chatLines(events, 0))).toBe(10 * MIN);
    expect(said(events, 10 * MIN)[0][2]).toEqual([`No answer from eng1 after 10 minutes. ${unsure("eng1")}`, unsure("eng2")]);
    expect(nextChange(chatLines(events, 10 * MIN))).toBe(11 * MIN);
    expect(nextChange(chatLines(events, 11 * MIN))).toBeNull();
  });

  it("changes with time only while one still waits for its 10 minutes", () => {
    const events = [sent("m1", "Ship it", 5), note("m1", "Concierge"), sent("m2", "Status?", 9)];
    expect(nextChange(chatLines(events, MIN))).toBe(10 * MIN + 5);
    expect(nextChange(chatLines(events, 11 * MIN))).toBeNull();
    expect(nextChange(chatLines([sent("m2", "Status?", 9)], MIN))).toBeNull();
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
