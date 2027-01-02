import { expect, it } from "vitest";
import { askTitle, waitCard } from "./inboxCardLogic";
import { inboxOf } from "./inboxLogic";
import { noteOutcome, noteRecipient, notStarted, type ChatEvent } from "./thread";

const P = "p";
const HOST = { name: null, role: "host" } as const;
const MARK = "<!-- yoke:needs-answer -->";
// As pickup.rs writes it.
const BUSY = `${MARK}\nNot picked up: Dragon is busy and hasn't started on your message “Fix the login page”. Check Dragon's live screen.`;
const sent = (id: string, at: number, cook?: string): ChatEvent => ({ type: "sent", id, at, to: P, label: "Dragon", text: "Fix the login page", ...(cook ? { cook } : {}) }) as ChatEvent;
const note = (text = BUSY, id = "not-picked-up-m1"): ChatEvent => ({ type: "agent_chat", id, at: 5, from: { name: "Yoke", project: P }, to: { name: "you", project: P }, reply_to: "m1", is_final: false, text }) as ChatEvent;
const reply = (id: string, final: boolean, at = 9): ChatEvent => ({ type: "reply", id, at, file: `${id}-${at}.md`, seq: null, is_final: final, text: "On it." }) as ChatEvent;

it("reads only Yoke's own note that an agent is busy as one to wait on", () => {
  expect(notStarted("not-picked-up-m1", BUSY)).toEqual({ agent: "Dragon", message: "your message “Fix the login page”", look: "Dragon's live screen" });
  expect(notStarted("not-picked-up-m1", BUSY.replace("live screen", "session"))?.look).toBe("Dragon's session");
  // The same words from an agent, and Yoke's other notes, still ask.
  expect(notStarted("m9", BUSY)).toBeNull();
  for (const why of ["is paused, so it isn't working on", "has left the swarm, so it isn't working on", "isn't working on"])
    expect(notStarted("not-picked-up-m1", BUSY.replace("is busy and hasn't started on", why))).toBeNull();
  expect(notStarted("not-picked-up-m1", BUSY.replace("Not picked up:", "2 agents need checking: AP, Dragon. Not picked up:"))).toBeNull();
});

it("says what came of the message once its note ends", () => {
  const n = note();
  const after = (...later: ChatEvent[]) => noteOutcome([sent("m0", 1), sent("m1", 2), n, ...later], n, HOST as never);
  expect(after()).toBeNull();
  expect(after(reply("m1", true))).toEqual({ kind: "answered", key: "m1#0" });
  expect(after(reply("m1", false, 8), reply("m1", true))).toEqual({ kind: "answered", key: "m1#1" });
  expect(after(reply("m1", false))).toEqual({ kind: "started" });
  expect(after({ ...(note("Dragon picked it up.", "picked-up-m1") as object), at: 8 } as ChatEvent)).toEqual({ kind: "started" });
  expect(after(reply("m0", true))).toEqual({ kind: "finished_other" });
  // What the person did themselves needs no word.
  expect(after({ type: "cancelled", id: "m1", at: 8 } as ChatEvent)).toBeNull();
  expect(after(reply("m1", true), sent("m2", 10))).toBeNull();
});

it("names whom the message went to, and the lead by role", () => {
  expect(noteRecipient([sent("m1", 1), note()], note())).toEqual({ label: "Dragon" });
  expect(noteRecipient([sent("m1", 1, "basil"), note()], note())).toEqual({ label: "Dragon", cook: "basil" });
  expect(noteRecipient([note()], note())).toBeNull();
});

it("never gives the app as the one who asks in the Inbox", () => {
  const events = [sent("m1", 2), note()];
  const [item] = inboxOf([{ id: P, name: "Site", reachable: new Set<string>() }] as never, new Map([[P, events]]), HOST as never, [], {}).answer;
  expect(item.who).toBe("Dragon");
  expect(askTitle(item)).toBe("Dragon hasn't started yet");
  expect(waitCard(item)).toMatchObject({ needs: "Nothing right now. You can wait, or look at Dragon's live screen to see what it's doing.", approve: false });
  const paused = { ...item, text: BUSY.replace("is busy and hasn't started on", "is paused, so it isn't working on") };
  expect(askTitle(paused)).toBe("Your message to Dragon");
  expect(waitCard(paused)).toBeNull();
  expect(askTitle({ ...paused, key: "q1" })).toBe("Dragon asks");
});
