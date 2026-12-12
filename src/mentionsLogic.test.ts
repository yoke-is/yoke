import { describe, expect, it } from "vitest";
import { mentionsOf, snippet } from "./mentionsLogic";
import { HOST, ROOM_MARKER, turns, type ChatEvent } from "./thread";

const sent = (id: string, at: number, text: string, extra: Partial<ChatEvent> = {}): ChatEvent => ({ type: "sent", id, at, text, to: "p1", label: "AD", ...extra }) as ChatEvent;
const reply = (id: string, at: number, text: string, is_final = true): ChatEvent => ({ type: "reply", id, at, file: `${id}-${at}.md`, seq: null, is_final, text });

describe("mentionsOf", () => {
  const thread = turns([
    sent("m1", 1, "Please look at yoke-7k2 today"),
    reply("m1", 2, "Filed it as yoke-7k2.4 under yoke-7k2."),
    sent("m2", 3, "What about yoke-7k2.4?"),
    reply("m2", 4, "Working on yoke-7k2.4 now", false),
    reply("m2", 5, `${ROOM_MARKER}\nyoke-7k2 was room talk`),
    { type: "posted", id: "p1", at: 6, file: "post.md", text: "**Done:** yoke-7k2 shipped" },
    sent("m3", 7, "Nothing to see"),
  ]);

  it("lists every message naming the id itself, newest first, each with a key the chat can find", () => {
    expect(mentionsOf(thread, "yoke-7k2", HOST).map((m) => m.key)).toEqual(["p1#0", "m1#0", "m1"]);
  });

  it("matches whole ids only: a child's id isn't its epic's", () => {
    expect(mentionsOf(thread, "yoke-7k2.4", HOST).map((m) => m.key)).toEqual(["m2#0", "m2", "m1#0"]);
  });

  it("says who wrote each one", () => {
    const [posted, answer, mine] = mentionsOf(thread, "yoke-7k2", HOST);
    expect(mine.who).toBe("You");
    expect(answer.who).toBe("AD");
    expect(posted.who).toBe("Concierge");
    const guest = turns([sent("g1", 1, "is yoke-7k2 done?", { author: { id: "u2", name: "Sam", role: "guest" } } as Partial<ChatEvent>)]);
    expect(mentionsOf(guest, "yoke-7k2", HOST)[0].who).toBe("Sam");
  });
});

describe("snippet", () => {
  it("is one line around the id, without Markdown marks", () => {
    expect(snippet("**Done:**\n\n- yoke-7k2 `shipped`", "yoke-7k2")).toBe("Done: yoke-7k2 shipped");
  });

  it("centres on the whole id, not a longer id that starts with it", () => {
    const s = snippet(`yoke-7k2.4 ${"filler ".repeat(20)}then yoke-7k2 shipped`, "yoke-7k2");
    expect(s).toContain("then yoke-7k2 shipped");
  });

  it("never cuts the id when no space comes before it", () => {
    expect(snippet(`${"x".repeat(50)}/yoke-7k2 done`, "yoke-7k2")).toContain("yoke-7k2 done");
  });

  it("keeps an id's underscores", () => {
    expect(snippet("**see** my_proj-a1", "my_proj-a1")).toBe("see my_proj-a1");
  });

  it("cuts a long message around the id", () => {
    const long = `${"word ".repeat(40)}see yoke-7k2 here ${"tail ".repeat(40)}`;
    const s = snippet(long, "yoke-7k2");
    expect(s.startsWith("…")).toBe(true);
    expect(s.endsWith("…")).toBe(true);
    expect(s).toContain("see yoke-7k2 here");
    expect(s.length).toBeLessThan(110);
  });
});
