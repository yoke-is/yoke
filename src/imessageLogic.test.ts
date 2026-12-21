import { describe, expect, it } from "vitest";
import { imessageOrigin, withoutImessageMark } from "./imessageLogic";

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
