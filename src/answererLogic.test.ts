import { describe, expect, it } from "vitest";
import { answerer, answererApart, leadNames } from "./answererLogic";
import { cardLines, unmovedLines, encodeCardChat } from "./cardChatLogic";
import { discussionOf } from "./epicDiscussionLogic";
import { sourceAt } from "./replySources";
import { taskMedia } from "./taskMediaLogic";
import { turns, type ChatEvent, type Turn } from "./thread";

const projects = [{ id: "a", name: "Atlas", chief: "" }, { id: "b", name: "Birch", chief: " " }, { id: "c", name: "Cedar", chief: "Fern" }];
const sent = (id: string, over: object = {}) => ({ type: "sent", id, at: 1, text: "Ship demo-1?", to: "a", label: "Atlas", ...over }) as ChatEvent;
const reply = (id: string, over: object = {}) => ({ type: "reply", id, at: 2, file: `${id}.md`, seq: null, is_final: true, text: "Yes.", ...over }) as ChatEvent;
const turn = (over: object = {}) => turns([sent("m", over)])[0];

describe("who answers a message", () => {
  it("is the lead by its name, Concierge when it has none, and never its project's name", () => {
    expect(answerer(turn(), "a", projects)).toBe("Concierge");
    expect(answerer(turn({ to: "b", label: "Birch" }), "a", projects)).toBe("Concierge");
    // Saved before the lead was named.
    expect(answerer(turn({ to: "c", label: "Cedar" }), "a", projects)).toBe("Fern");
  });

  it("is the agent or bot it went to, Help, or the label once the project is gone", () => {
    expect(answerer(turn({ cook: "otter", label: "Otter" }), "a", projects)).toBe("Otter");
    expect(answerer(turn({ text: "@help why?" }), "a", projects)).toBe("Help");
    expect(answerer(turn({ to: "gone", label: "Old one" }), "a", projects)).toBe("Old one");
    const [bot] = turns([{ type: "bot", id: "x", at: 1, alias: "grok", role: "me", from: "me", text: "Hi" }]);
    expect(answerer(bot, "a", projects)).toBe(bot.label);
    const [post] = turns([{ type: "posted", id: "p", at: 1, file: "p.md", text: "Done" }]);
    expect([answerer(post, "a", projects), answerer(post, "c", projects)]).toEqual(["Concierge", "Fern"]);
  });

  it("tells apart the leads one message went to", () => {
    const names = [turn(), turn({ to: "b", label: "Birch" }), turn({ to: "c", label: "Fern" })].map((t) => answererApart(t, "a", projects));
    expect(names).toEqual(["Concierge", "Concierge (Birch)", "Fern"]);
  });

  it("knows an answer signed with a name the lead had", () => {
    expect(leadNames(turn(), "a", projects)).toContain("Concierge");
    expect(leadNames(turn(), "a", projects)).toContain("Atlas");
    expect(leadNames(turn({ cook: "otter", label: "Otter" }), "a", projects)).not.toContain("Otter");
  });
});

describe("an answer from a lead with no name", () => {
  const who = (t: Turn) => answererApart(t, "a", projects);
  const events = [sent("m1", { context: encodeCardChat({ card: "k", about: "x" }) }), reply("m1"), sent("m2", { to: "b", label: "Birch" }), reply("m2")];

  it("is the Concierge's in a quote, saved threads included", () => {
    expect([sourceAt(events, "m1#0", who)?.from, sourceAt(events, "m2#0", who)?.from]).toEqual(["Concierge", "Concierge (Birch)"]);
    // Asked again after the lead is named, the same thread says the new name.
    expect(sourceAt(events, "m1#0", () => "Fern")?.from).toBe("Fern");
    expect(sourceAt(events, "m1", who)?.from).toBe("Owner");
  });

  it("is the Concierge's in an Inbox card, and in what it moves to the chat", () => {
    expect(cardLines(turns(events), who).map((l) => l.who)).toEqual(["Owner", "Concierge", "Owner", "Concierge (Birch)"]);
    expect(unmovedLines(turns(events), "k", who).map((l) => l.who)).toEqual(["Owner", "Concierge"]);
  });

  it("is the Concierge's in a task's discussion and its media", () => {
    expect(discussionOf(turns(events), "demo-1", [], undefined, who).filter((l) => l.reply).map((l) => l.who)).toEqual(["Concierge", "Concierge (Birch)"]);
    const shot = reply("m1", { text: "![A](data:image/png;base64,YQ==)" });
    expect(taskMedia(turns([events[0], shot]), "demo-1", [], who)[0].source?.author).toBe("Concierge");
  });
});
