import { describe, expect, it } from "vitest";
import { personMentions, mentionsAny } from "./peopleMentionLogic";
import { asksPerson, type ChatEvent } from "./thread";

// The words `src-tauri/src/shipped_asks.rs` posts, as its tests have them.
const post: ChatEvent = { type: "posted", id: "s1", at: 9, file: "shipped-m1-demo-1.md", answers: "m1", text: "@Ana-López, what you asked for is out in v2: “Your ask is out. Did it work?”.\n\n[What's new in v2](https://github.com/team/app/releases/tag/v2)" };
const people = [{ name: "DROdio" }, { id: "m1", name: "Ana López" }, { id: "m2", name: "Ana Ruiz" }];
const handles = (name: string) => personMentions("p", people, []).filter((m) => m.person.name === name).map((m) => m.handle);

describe("Yoke's post that what someone asked for shipped", () => {
  it("mentions the person who asked, and no one who shares their first name", () => {
    expect(mentionsAny(post.text, handles("Ana López"))).toBe(true);
    expect(mentionsAny(post.text, handles("Ana Ruiz"))).toBe(false);
    expect(mentionsAny(post.text, handles("DROdio"))).toBe(false);
  });

  it("asks for nothing, even when a title in it is a question", () => {
    expect(asksPerson(post)).toBe(false);
    const text = "@Ana-López, what you asked for is live: “Export”.\n\nWhat changed: [“Why does export 'time out'?”](https://github.com/team/app/pull/98).";
    expect(asksPerson({ ...post, text })).toBe(false);
  });
});
