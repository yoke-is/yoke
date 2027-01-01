import { describe, expect, it } from "vitest";
import { hostOnlyIds, imessageOrigin, repeatsHostOnly, withoutImessageMark } from "./imessageLogic";
import { cardLines } from "./cardChatLogic";
import { imageReactions } from "./imageFeedbackLogic";
import { encodeReply } from "./replyLogic";
import { turns, type ChatEvent } from "./thread";

const MARK = '<!-- yoke:imessage {"chat":"c","message":"m"} Private. -->\n';
const QUOTED = "<!-- yoke:imessage quoted Private. -->\n";
const sent = (id: string, text: string, context?: string): ChatEvent => ({ type: "sent", id, at: 1, text, to: "p", label: "AD", ...(context ? { context } : {}) });
const reply = (id: string, text: string): ChatEvent => ({ type: "reply", id, at: 2, file: `${id}.md`, seq: null, is_final: true, text });
const line = (id: string, about: string): ChatEvent => ({ type: "agent_chat", id, at: 3, from: { name: "AD", project: "p" }, to: { name: "you", project: "p" }, text: "Shall I pay it?", reply_to: about });

describe("what only the host sees", () => {
  const events = [sent("i1", `${MARK}Book the clinic on Baker Street`), reply("i1", "The **clinic** on Baker Street\nis booked for Tuesday."), sent("m1", "Ship the new release to everyone"), line("a1", "i1"), line("a2", "m1")];

  it("counts an agent's line about an iMessage, and no other", () => {
    expect([...hostOnlyIds(events)]).toEqual(["i1", "a1"]);
    const notice = (id: string, text: string) => ({ ...sent(id, text), author: { name: "Yoke", role: "notice" } }) as ChatEvent;
    const undelivered = "<!-- yoke:imessage undelivered -->";
    expect([...hostOnlyIds([notice("n1", `${undelivered}\nIt didn't reach the lead.`), notice("n2", `A task named ${undelivered}`)])]).toEqual(["n1"]);
  });

  it("counts Yoke's note that one may not have arrived or couldn't be sent, and no other post", () => {
    const post = (id: string, file: string): ChatEvent => ({ type: "posted", id, at: 4, file, text: "Yoke couldn't confirm that AD got this message." });
    const posts = [post("u1", "send-unconfirmed-i1.md"), post("u2", "send-unconfirmed-m1.md"), post("u3", "i1.md"), post("u4", "send-refused-i1.md"), post("u5", "send-refused-m1.md")];
    expect([...hostOnlyIds([...events, ...posts])]).toEqual(["i1", "a1", "u1", "u4"]);
  });

  it("counts Yoke's post that what one asked for shipped", () => {
    const post = (id: string, file: string): ChatEvent => ({ type: "posted", id, at: 4, file, text: "What you asked for is live." });
    expect([...hostOnlyIds([...events, post("s1", "shipped-i1-demo-1+demo-2.1.md"), post("s2", "shipped-m1-demo-1.md")])]).toEqual(["i1", "a1", "s1"]);
  });

  it("knows its words wherever they are drawn, and leaves other words alone", () => {
    expect(repeatsHostOnly(events, "Tuesday 9:00 the clinic on Baker Street is booked")).toBe(true);
    expect(repeatsHostOnly(events, "AD asks: book the clinic on Baker…")).toBe(true);
    expect(repeatsHostOnly(events, "Ship the new release to everyone")).toBe(false);
    expect(repeatsHostOnly(events, "the clinic")).toBe(false);
    const short = [sent("i2", `${MARK}Gate code is 4821`), sent("i3", `${MARK}明日の会議は十時です`), sent("i4", `${MARK}Yes`), { ...line("a3", "i4"), text: "Your sister lands at noon today" } as ChatEvent, { ...line("a4", "i4"), from: { name: "Yoke", project: "p" }, text: "It isn't working on your message yet" } as ChatEvent];
    expect(repeatsHostOnly(short, "You: gate code is 4821.")).toBe(true);
    expect(repeatsHostOnly(short, "会議は十時")).toBe(true);
    expect(repeatsHostOnly(short, "AD: your sister lands at noon")).toBe(true);
    expect(repeatsHostOnly(short, "Yes, it isn't working on your message")).toBe(false);
    expect(repeatsHostOnly(events.slice(2, 3), "Book the clinic on Baker Street")).toBe(false);
  });

  it("knows its words in each form they can be written in, and still each it knew", () => {
    const knows = (theirs: string, said: string) => repeatsHostOnly([sent("i1", MARK + theirs)], said) && repeatsHostOnly([sent("i1", MARK + said)], theirs);
    for (const [theirs, said] of [
      ["Zo\u00eb books the caf\u00e9 today", "Zoe\u0308 books the cafe\u0301 today"],
      ["\u0130zmir gate code is 4821", "izmir gate code is 4821"],
      ["KAPI KODU 4821", "kap\u0131 kodu 4821"],
      ["Book the clinic on Baker Street", "Book the cli\u00adnic on\ufeff Ba\u200bk\u200der Street"],
      ["The cafe\u200b\u0301 is booked", "the caf\u00e9 is booked"],
      // Here the unseen character parts two words, as a space does.
      ["\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645 \u0628\u0631\u0648\u0645", "\u0645\u06cc \u062e\u0648\u0627\u0647\u0645 \u0628\u0631\u0648\u0645"],
      ["\u{1f469}\u200d\u2695\ufe0f gate code 4821", "Gate code 4821 \u{1f469}\u200d\u2695\ufe0f"],
    ]) expect(knows(theirs!, said!), said).toBe(true);
    // Another accent is another word, and unseen characters alone are none.
    expect(knows("The caf\u00e9 is", "The caf\u00e8 is")).toBe(false);
    expect(knows("\u3164 \u3164 \u200b", "Ship \u3164 it")).toBe(false);
  });

  it("reads a message that quotes one by its own words, everywhere a turn is read", () => {
    const image = { id: "i1", source: "reply|i1|i1.md", from: "AD", text: "[Image 1]", image: 1 };
    const [said, thumb, plain] = turns([sent("q1", `${QUOTED}Thanks`), sent("q2", `${QUOTED}👍`, encodeReply(image)), sent("m1", "Ship it")]);
    expect([said.text, said.quotesImessage, plain.text, plain.quotesImessage]).toEqual(["Thanks", true, "Ship it", undefined]);
    expect(cardLines([said]).map((l) => l.text)).toEqual(["Thanks"]);
    expect(imageReactions([thumb], image.source, 1, said.author).mine).toBe("up");
  });
});

describe("imessageOrigin", () => {
  it("reads when Plow says the host's iMessage was sent", () => {
    const text = '<!-- yoke:imessage {"chat":"cht_1","message":"msg_1","sent":"2026-12-21T02:00:00Z"} -->\nOn my way';
    expect(imessageOrigin(text)).toEqual({ sent: Date.UTC(2026, 11, 21, 2, 0, 0) });
    // With what the mark tells the lead after it.
    const told = '<!-- yoke:imessage {"chat":"cht_1","message":"msg_1","sent":"2026-12-21T02:00:00Z"} Private: the host\'s iMessage. -->\nOn my way';
    expect(imessageOrigin(told)).toEqual({ sent: Date.UTC(2026, 11, 21, 2, 0, 0) });
    expect(withoutImessageMark(told)).toBe("On my way");
  });

  it("still marks one whose mark has no time or can't be read", () => {
    expect(imessageOrigin('<!-- yoke:imessage {"chat":"cht_1","message":"msg_1"} -->\nhi')).toEqual({ sent: null });
    expect(imessageOrigin("<!-- yoke:imessage {broken} -->\nhi")).toEqual({ sent: null });
  });

  it("leaves every other message alone", () => {
    expect(imessageOrigin("plain words")).toBeNull();
    expect(imessageOrigin("<!-- yoke:needs-answer -->\nCan I ship it?")).toBeNull();
  });
});

describe("withoutImessageMark", () => {
  it("leaves the host's words", () => {
    expect(withoutImessageMark('<!-- yoke:imessage {"chat":"cht_1","message":"m"} -->\nOn my way')).toBe("On my way");
    expect(withoutImessageMark("plain words")).toBe("plain words");
  });

  it("shows Yoke's note that an iMessage didn't reach the lead as its words, not as one from iMessage", () => {
    // As imessage_undelivered_text in src-tauri/src/chat.rs writes it.
    const note = "<!-- yoke:imessage undelivered -->\nYour iMessage sent at 2026-12-21T02:00:00Z didn't reach the lead, and Yoke won't try it again. Send it again here in Yoke.";
    expect(imessageOrigin(note)).toBeNull();
    expect(withoutImessageMark(note)).toBe("Your iMessage sent at 2026-12-21T02:00:00Z didn't reach the lead, and Yoke won't try it again. Send it again here in Yoke.");
  });
});
