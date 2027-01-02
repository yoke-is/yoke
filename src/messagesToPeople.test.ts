import { describe, expect, it } from "vitest";
import written from "../test-fixtures/written-mentions.json";
import { authoredMentions, HOST, NEEDS_ANSWER_MARKER, oldestWaiting, queuedBehind, turns, waitingAsks, yokeSentAsHost, type Author, type ChatEvent } from "./thread";

describe("messages to people", () => {
  const dana = (more = {}) => turns([{ type: "sent", id: "m1", at: 0, text: "@Dana hi", to: "Y", label: "AD", unwatched: true, ...more }])[0];
  const guest: Author = { id: "g", name: "Lee", role: "guest" };
  it("are the host's own, unlike the setup message Yoke sends in their name", () => {
    const sent = (text: string, more = {}) => ({ type: "sent", id: "m1", at: 0, text, to: "Y", label: "AD", unwatched: true, ...more }) as ChatEvent;
    expect(yokeSentAsHost(sent("@Dana hi"))).toBe(false);
    expect(yokeSentAsHost(sent("Keep improving is on."))).toBe(true);
  });

  it("answer what waited on the host, as any message they write does and Yoke's setup message doesn't", () => {
    const ask: ChatEvent = { type: "posted", id: "q", at: 0, file: "q.md", text: `Ship it?\n${NEEDS_ANSWER_MARKER}` };
    const waiting = (text: string, more = {}) =>
      waitingAsks([ask, { type: "sent", id: "m1", at: 1, text, to: "Y", label: "AD", unwatched: true, ...more }], HOST, new Set()).map((e) => e.id);
    expect(waiting("@Dana hi")).toEqual([]);
    expect(waiting("Keep improving is on.")).toEqual(["q"]);
    expect(waiting("@Dana hi", { author: guest })).toEqual(["q"]);
  });

  it("are the ones Yoke saves unwatched that a person wrote", () => {
    expect(dana().toPeople).toBe(true);
    expect(dana({ author: guest }).toPeople).toBe(true);
    expect(dana({ unwatched: undefined }).toPeople).toBeUndefined();
    expect(dana({ text: "Keep improving is on." }).toPeople).toBeUndefined();
    expect(dana({ author: { id: "", name: "Yoke", role: "notice" } }).toPeople).toBeUndefined();
  });
  it("were given to no agent when they name no recipient", () => {
    expect(dana({ author: guest, label: "" })).toMatchObject({ toPeople: true, noAgent: true });
    expect(dana({ author: guest }).noAgent).toBeUndefined();
    expect(dana({ author: guest, label: "", cook: "otter" }).noAgent).toBeUndefined();
  });
  it("are told by the mentions the backend reads in the same words", () => {
    for (const { text, mentions } of written) expect([text, authoredMentions(text)]).toEqual([text, mentions]);
  });
  it("aren't in the Concierge's queue, and put nobody else's message behind them", () => {
    expect(oldestWaiting([dana()], "Y", 5000)).toBeNull();
    expect(oldestWaiting([dana({ unwatched: undefined })], "Y", 5000)).toBe(5000);
    const mine = { id: "m2", at: 10, to: "Y" };
    expect(queuedBehind([dana()], mine, guest, 20)).toBeNull();
    expect(queuedBehind([dana({ unwatched: undefined })], mine, guest, 20)?.id).toBe("m1");
  });
});
