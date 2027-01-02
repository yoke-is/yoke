import { expect, it } from "vitest";
import { inboxOf } from "./inboxLogic";
import { waitingAsks, noteOutcome, noteRecipient, notStarted, type ChatEvent } from "./thread";
import { askTitle, waitCard } from "./yokeNoteCard";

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
  // What Yoke types to an agent paused for an edit isn't the person writing to it.
  const steered = (id: string) => noteOutcome([sent("m1", 2, "basil"), n, { ...(sent(id, 7, "basil") as object), type: "steered", entered: true } as ChatEvent, reply("m1", true)], n, HOST as never);
  expect([steered("edit-pause-1"), steered("s1")]).toEqual([{ kind: "answered", key: "m1#0" }, null]);
  // Writing to someone else meanwhile changes nothing.
  expect(after(sent("m2", 7, "basil"), reply("m1", true))).toEqual({ kind: "answered", key: "m1#0" });
  // Nor does writing to the agent it moved to, as the note waits on.
  const moved = note(`${MARK}\nNot picked up: basil-2 is busy and hasn't started on your message “Fix it”. Check basil-2's live screen.`);
  const log = [sent("m1", 2, "basil"), moved, sent("m2", 7, "basil-2"), reply("m1", true)];
  expect(noteOutcome(log, moved, HOST as never)).toEqual({ kind: "answered", key: "m1#0" });
  expect(noteOutcome([...log, sent("m3", 11, "basil")], moved, HOST as never)).toBeNull();
  // What the person did themselves needs no word.
  expect(after({ type: "cancelled", id: "m1", at: 8 } as ChatEvent)).toBeNull();
  expect(after(reply("m1", true), sent("m2", 10))).toBeNull();
});

it("names whom the message went to, and the lead by role", () => {
  expect(noteRecipient([sent("m1", 1), note()], note())).toEqual({ label: "Dragon" });
  expect(noteRecipient([sent("m1", 1, "basil"), note()], note())).toEqual({ label: "Dragon", cook: "basil" });
  expect(noteRecipient([note()], note())).toBeNull();
  // Its work moved to another agent, which the note names.
  for (const says of ["is busy and hasn't started on your message “Fix it”. Check basil-2's live screen.", "is paused on a usage limit, so it isn't working on your message “Fix it”.", "has left the swarm, so it isn't working on your message “Fix it”. Send it to another agent."])
    expect(noteRecipient([sent("m1", 1, "basil")], note(`${MARK}\nNot picked up: basil-2 ${says}`))).toEqual({ label: "basil-2", cook: "basil-2" });
  // A ticket cut short is told without "Not picked up".
  expect(noteRecipient([sent("m1", 1, "basil")], note(`${MARK}\nbasil-2 is paused on a usage limit, so it isn't working on your message “Fix it”.`, "cut-short-m1"))?.cook).toBe("basil-2");
});

it("reads no agent's name out of one note for several agents", () => {
  const limited = (cook: string) => `${MARK}\nNot picked up: ${cook} is paused on a usage limit, so it isn't working on your message “Fix it”.`;
  const to = (id: string, cook: string) => ({ ...sent(id, 1, cook), label: cook, group_id: "g" }) as ChatEvent;
  const about = (id: string, cook: string) => ({ ...note(limited(cook), `not-picked-up-${id}`), reply_to: id }) as ChatEvent;
  const events = [to("m1", "AP"), to("m2", "basil"), about("m1", "AP"), about("m2", "basil")];
  const [ask, ...rest] = waitingAsks(events, HOST as never, new Set(["AP", "basil"]));
  expect(rest).toEqual([]);
  expect("text" in ask && ask.text).toContain("2 agents need checking: AP, basil. Not picked up: basil is paused on a usage limit");
  expect(noteRecipient(events, ask)).toEqual({ label: "basil", cook: "basil" });
});

it("never gives the app as the one who asks in the Inbox", () => {
  const events = [sent("m1", 2), note()];
  const [item] = inboxOf([{ id: P, name: "Site", reachable: new Set<string>() }] as never, new Map([[P, events]]), HOST as never, [], {}).answer;
  expect(item.who).toBe("Dragon");
  expect(askTitle(item)).toBe("Dragon hasn't started yet");
  expect(waitCard(item)).toMatchObject({ needs: "You can wait, or look at Dragon's live screen to see what it's doing.", approve: false });
  const paused = { ...item, text: BUSY.replace("is busy and hasn't started on", "is paused, so it isn't working on") };
  expect(askTitle(paused)).toBe("Message to Dragon");
  expect(waitCard(paused)).toBeNull();
  expect(askTitle({ ...paused, key: "q1" })).toBe("Dragon asks");
});
