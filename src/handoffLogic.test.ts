import { describe, expect, it } from "vitest";
import { followed, handoffWords, isLate, isReceived, type HandoffLine } from "./handoffLogic";
import { pickupConfirmed, turns, type ChatEvent } from "./thread";

const words = (line: Partial<HandoffLine>, active: string | null = null) =>
  handoffWords({ id: "m1", stage: "sent", to: "researcher-1", ask: false, ...line }, "Dragon", "Researcher 1", active, () => "6:41 PM");

describe("the line under a message the front line took", () => {
  it("says each stage in its own words", () => {
    expect(words({ stage: "replying" })).toBe("Dragon is replying");
    expect(words({ stage: "saved" })).toBe("Waiting to go to Researcher 1");
    expect(words({ stage: "held", words: "This waits until Yoke can check who may ask here." })).toBe("This waits until Yoke can check who may ask here");
    expect(words({ stage: "sent" })).toBe("Sent to Researcher 1 · not picked up yet");
    expect(words({ stage: "unconfirmed" })).toBe("May not have reached Researcher 1");
    expect(words({ stage: "picked_up", at: 5 })).toBe("With Researcher 1 · picked up 6:41 PM");
    expect(words({ stage: "picked_up" })).toBe("With Researcher 1");
    expect(words({ stage: "unanswered" })).toBe("Researcher 1 had it and didn't answer");
  });

  it("says that the agent it waits on is blocked, whatever that agent was doing", () => {
    const blocked = (line: Partial<HandoffLine>) => handoffWords({ id: "m1", stage: "sent", to: "researcher-1", ask: false, ...line }, "Dragon", "Researcher 1", "t2", () => "6:41 PM", true);
    for (const stage of ["sent", "picked_up"] as const) expect(blocked({ stage, at: 5 })).toBe("Waiting for Researcher 1, who is blocked");
    for (const over of [{}, { lead_ticket: "t2" }, { ask: true }]) expect(blocked({ stage: "findings_in", ...over })).toBe("Findings are in, waiting for Dragon, who is blocked");
    // Nothing of an agent's is waited for.
    expect(blocked({ stage: "replying" })).toBe("Dragon is replying");
    expect(blocked({ stage: "saved" })).toBe("Waiting to go to Researcher 1");
    expect(blocked({ stage: "unanswered" })).toBe("Researcher 1 had it and didn't answer");
  });

  it("claims no more than Yoke knows of who had it", () => {
    // Its ticket holds the words, so nothing tells Yoke of the pickup.
    expect(words({ stage: "sent", unseen: true })).toBe("Sent to Researcher 1");
    expect(words({ stage: "unanswered", to: undefined })).toBe("It was picked up, but no answer came");
  });

  it("says the lead is finishing only while it is on the ticket that asks it to", () => {
    const found = { stage: "findings_in", lead_ticket: "t2" } as const;
    expect(words(found)).toBe("Findings are in, waiting for Dragon");
    expect(words(found, "t1")).toBe("Findings are in, waiting for Dragon");
    expect(words(found, "t2")).toBe("Dragon is finishing the answer");
    expect(words({ stage: "findings_in" }, null)).toBe("Findings are in, waiting for Dragon");
    expect(words({ ...found, ask: true })).toBe("Findings are in, but Dragon hasn't answered");
  });
});

describe("a message no one has answered", () => {
  const MIN = 60_000;
  const sent = { type: "sent", id: "m1", at: 0, text: "Why?", to: "p", label: "Dragon" };
  const late = (h: Partial<HandoffLine>, now: number, ...events: object[]) =>
    isLate(turns([sent, ...events] as ChatEvent[])[0], { id: "m1", stage: "picked_up", to: "researcher-1", ask: false, ...h }, now);

  it("is late 10 minutes after its agent was given it, or after the last ask since", () => {
    expect(late({ since: 60 * MIN }, 70 * MIN - 1)).toBe(false);
    expect(late({ since: 60 * MIN }, 70 * MIN)).toBe(true);
    const asked = { type: "asked_again", id: "m1", at: 65 * MIN, resent: false };
    expect(late({ since: 60 * MIN }, 74 * MIN, asked)).toBe(false);
    expect(late({ since: 60 * MIN }, 75 * MIN, asked)).toBe(true);
    // No agent has it.
    expect(late({}, 90 * MIN)).toBe(false);
    expect(late({ stage: "saved", since: 0 }, 90 * MIN)).toBe(false);
  });

  it("goes by the agent the lead gave it on to, not by when the lead took it", () => {
    const line: HandoffLine = { id: "m1", stage: "picked_up", to: "sous", at: 5, since: 5, ask: true, given: { to: "researcher-2", since: 60 * MIN, moved: true } };
    const now = followed({ handedOff: true }, line);
    expect([now.to, now.since, now.ask]).toEqual(["researcher-2", 60 * MIN, false]);
    // The lead's pickup isn't that agent's.
    expect(handoffWords(now, "Dragon", "Researcher 2", null, () => "6:41 PM")).toBe("With Researcher 2");
    expect(followed({ handedOff: false }, line)).toEqual({ id: "m1", stage: "picked_up", to: "sous", at: 5, since: 5, ask: true });
  });
});

describe("Received", () => {
  const sent: ChatEvent = { type: "sent", id: "m1", at: 1_000, text: "Why?", to: "p", label: "Dragon" };
  const shows = (extra: object[] = [], now = 2_000, over: object = {}, server = false) =>
    isReceived(turns([{ ...sent, ...over }, ...extra] as ChatEvent[])[0], now, server);
  const delivery = (state: string) => ({ type: "delivery", id: "m1", at: 1_001, attempt: 1, state });

  it("shows from the moment the message is saved until it is answered", () => {
    expect(shows()).toBe(true);
    expect(shows([delivery("saved")])).toBe(true);
    expect(shows([{ type: "reply", id: "m1", at: 1_500, file: "front-m1", seq: null, is_final: false, text: "Passing it on." }])).toBe(true);
    expect(shows([{ type: "reply", id: "m1", at: 1_500, file: "m1.md", seq: null, is_final: true, text: "Done." }])).toBe(false);
  });

  it("isn't said of one that never went, was cancelled, or is a day old", () => {
    expect(shows([delivery("refused")])).toBe(false);
    expect(shows([{ type: "cancelled", id: "m1", at: 1_500 }])).toBe(false);
    expect(shows([], 1_000 + 24 * 3600_000)).toBe(false);
  });

  it("isn't said of what waits for no answer", () => {
    expect(isReceived({ ...turns([sent])[0], steered: true } as never, 2_000)).toBe(false);
    expect(isReceived({ ...turns([sent])[0], toPeople: true }, 2_000)).toBe(false);
    expect(isReceived({ ...turns([sent])[0], bot: true } as never, 2_000)).toBe(false);
    expect(isReceived({ ...turns([sent])[0], posted: true } as never, 2_000)).toBe(false);
    expect(isReceived({ ...turns([sent])[0], interrupted: true } as never, 2_000)).toBe(false);
  });

  it("on the project server, only of a message to an agent", () => {
    expect(shows([], 2_000, {}, true)).toBe(false);
    expect(shows([], 2_000, { cook: "app" }, true)).toBe(true);
  });
});

it("doesn't take the front line's first word for the lead having picked the message up", () => {
  const events = (file: string): ChatEvent[] => [
    { type: "sent", id: "m1", at: 1, text: "Why?", to: "p", label: "Dragon" },
    { type: "reply", id: "m1", at: 2, file, seq: null, is_final: false, text: "Passing it on." },
  ];
  expect(pickupConfirmed(events("front-m1"), "m1")).toBe(false);
  expect(pickupConfirmed(events("m1.1.md"), "m1")).toBe(true);
});
