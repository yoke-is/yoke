import { expect, it } from "vitest";
import { sourceAt, sourceAnchor, sourceOf } from "./replySources";
import { turns, type ChatEvent } from "./thread";
const sent: ChatEvent = { type: "sent", id: "A", at: 1, text: "Question", to: "p", label: "AD" };
const final: ChatEvent = { type: "reply", id: "A", at: 3, text: "Answer", file: "A.md", seq: null, is_final: true };
it("keeps a final answer linked when a later poll adds earlier progress", () => {
  const ref = sourceAt([sent, final], "A#0")!;
  expect(ref.source).toBe("reply|A|A.md");
  expect(sourceOf([sent, final], final)).toEqual(ref);
  const progress: ChatEvent = { ...final, at: 2, text: "Working", file: "A.1.md", is_final: false };
  expect(sourceAnchor([sent, final, progress], ref)).toBe("A#1");
  expect(sourceAt([sent, final, progress], "A#1")).toEqual(ref);
  expect(sourceAnchor([sent], ref)).toBeNull();
});
it("distinguishes identical reply text in distinct files and ignores duplicated file records", () => {
  const second: ChatEvent = { ...final, file: "second.md" };
  const duplicate = { ...final };
  const events = [sent, final, duplicate, second];
  const first = sourceAt(events, "A#0")!;
  const next = sourceAt(events, "A#1")!;
  expect(next.source).not.toBe(first.source);
  expect(sourceOf(events, duplicate)).toEqual(first);
  expect(sourceAnchor(events, next)).toBe("A#1");
});
it("supports human messages, posted messages and bot replies", () => {
  expect(sourceAt([sent], "A")?.text).toBe("Question");
  expect(sourceOf([sent], sent)).toEqual(sourceAt([sent], "A"));
  const posted: ChatEvent = { type: "posted", id: "B", at: 4, file: "b.md", text: "Update" };
  expect(sourceAt([posted], "B#0")?.source).toBe("posted|B");
  const bot: ChatEvent = { type: "bot", id: "C", at: 5, alias: "grok", role: "me", from: "me", text: "Hi" };
  const answer: ChatEvent = { ...bot, role: "bot", at: 6, from: "Grok", text: "Hello" };
  const ref = sourceAt([bot, answer], "C#0")!;
  expect(ref.from).toBe("Grok");
  expect(sourceOf([bot, answer], answer)).toEqual(ref);
  expect(sourceAnchor([bot, answer, { ...answer, at: 7, text: "More" }], ref)).toBe("C#0");
});
it("keeps bot source links when older unrelated history is prepended", () => {
  const ask: ChatEvent = { type: "bot", id: "C", at: 5, alias: "grok", role: "me", from: "me", text: "Hi" };
  const answer: ChatEvent = { ...ask, role: "bot", at: 6, from: "Grok", text: "Hello" };
  const ref = sourceAt([ask, answer], "C#0")!;
  expect(sourceAnchor([sent, final, ask, answer], ref)).toBe("C#0");
});
it("reads the message asked for and no other, and one whose id ends as an answer's place does", () => {
  const read: string[] = [];
  const asked = (id: string): ChatEvent => ({ ...sent, id, author: { kind: "guest", get name() { read.push(id); return id; } } } as unknown as ChatEvent);
  const odd: ChatEvent = { ...sent, id: "X#2", text: "Odd" };
  const events = [asked("O1"), asked("O2"), asked("O3"), final, sent, odd];
  turns(events);
  read.length = 0;
  expect(sourceAt(events, "O2")?.from).toBe("O2");
  expect(new Set(read)).toEqual(new Set(["O2"]));
  expect(sourceAt(events, "X#2")).toMatchObject({ id: "X#2", source: "message|X#2", text: "Odd" });
  expect(sourceAt(events, "O1#7")).toBeNull();
});
it("finds an agent's answer whose words are drawn otherwise than it wrote them", () => {
  const fence = (page: object) => `\`\`\`preview\n${JSON.stringify(page)}\n\`\`\``;
  const page = { id: "page", title: "Site", url: "http://localhost:4173/", revision: "a" };
  const at = { type: "posted", id: "P", at: 4, file: "p.md" } as const;
  const cases: [string, ChatEvent[], string, string, string, string][] = [
    ["edited before it was shown", [sent, { ...final, text: "Ship Monday.\n\n_Reviewer edit: wrong day_\n\n**Original reply**\n\nShip Friday." }], "A#0", "reply|A|A.md", "AD", "Ship Monday."],
    ["edited after it was shown", [sent, { ...final, text: "_Shown before review._\n\nShip Friday." }, { ...final, at: 4, file: "A.2.md", text: "_Reviewer edit: wrong day_\n\nShip Monday.\n\n<!-- yoke:reviews A.md -->" }], "A#0", "reply|A|A.md", "AD", "Ship Monday."],
    ["a helper's", [sent, { ...final, from: "Grok" }], "A#0", "reply|A|A.md", "Grok", "Answer"],
    ["a post edited after it was shown", [{ ...at, text: "_Shown before review._\n\nShip Friday." }, { ...at, id: "Q", at: 5, file: "q.md", text: "_Reviewer edit: wrong day_\n\nShip Monday.\n\nReply check for msg-P." }], "P#0", "posted|P", "Concierge", "Ship Monday."],
    ["a post whose page was published since", [{ ...at, text: `See it:\n\n${fence(page)}` }, { ...at, id: "R", at: 5, file: "yoke-preview/one.json", text: fence({ ...page, url: "https://built.example.test/", publishedFrom: page.url }) }], "P#0", "posted|P", "Concierge", "See it:"],
  ];
  for (const [what, events, anchor, source, from, words] of cases) {
    const ref = sourceAt(events, anchor);
    expect(ref, what).toMatchObject({ source, from });
    expect(ref!.text, what).toContain(words);
    expect(sourceAnchor(events, ref!), what).toBe(anchor);
  }
});
it("finds an agent's own line, which no message holds, but not a person's words to an agent", () => {
  const line: ChatEvent = { type: "agent_chat", id: "L", at: 5, file: "l.md", from: { name: "otter", project: "p" }, to: { name: "you", project: "p" }, text: "<!-- yoke:needs-answer -->\nShall I ship it on **Friday**?" };
  const ref = sourceAt([sent, line], "L")!;
  expect(ref).toEqual({ id: "L", source: "agent_chat|L", from: "otter", text: "Shall I ship it on Friday?" });
  expect(sourceAnchor([sent, line], ref)).toBe("agent_chat|L");
  expect(sourceAnchor([sent], ref)).toBeNull();
  expect(sourceAt([sent, { ...line, from: { ...line.from, person: true } } as ChatEvent], "L")).toBeNull();
});
it("quotes a researcher's findings, apart from the lead's answer in the same words", () => {
  const findings: ChatEvent = { ...final, at: 2, file: "f1.md", is_final: false, from: "researcher-1" };
  const events = [sent, findings, final];
  const ref = sourceAt(events, "A#0")!;
  expect(ref).toEqual({ id: "A", source: "reply|A|f1.md", from: "researcher-1", text: "Answer" });
  expect(sourceAnchor(events, ref)).toBe("A#0");
  expect(sourceAt(events, "A#1")).toMatchObject({ source: "reply|A|A.md", from: "AD" });
});
