import { expect, it } from "vitest";
import { sourceAt, sourceAnchor } from "./replySources";
import type { ChatEvent } from "./thread";
const sent: ChatEvent = { type: "sent", id: "A", at: 1, text: "Question", to: "p", label: "AD" };
const final: ChatEvent = { type: "reply", id: "A", at: 3, text: "Answer", file: "A.md", seq: null, is_final: true };
it("keeps a final answer linked when a later poll adds earlier progress", () => {
  const ref = sourceAt([sent, final], "A#0")!;
  expect(ref.source).toBe("reply|A|A.md");
  const progress: ChatEvent = { ...final, at: 2, text: "Working", file: "A.1.md", is_final: false };
  expect(sourceAnchor([sent, final, progress], ref)).toBe("A#1");
  expect(sourceAt([sent, final, progress], "A#1")).toEqual(ref);
  expect(sourceAnchor([sent], ref)).toBeNull();
});
it("distinguishes identical reply text in distinct files and ignores duplicated file records", () => {
  const second: ChatEvent = { ...final, file: "second.md" };
  const events = [sent, final, { ...final }, second];
  const first = sourceAt(events, "A#0")!;
  const next = sourceAt(events, "A#1")!;
  expect(next.source).not.toBe(first.source);
  expect(sourceAnchor(events, next)).toBe("A#1");
});
it("supports human messages, posted messages and bot replies", () => {
  expect(sourceAt([sent], "A")?.text).toBe("Question");
  const posted: ChatEvent = { type: "posted", id: "B", at: 4, file: "b.md", text: "Update" };
  expect(sourceAt([posted], "B#0")?.source).toBe("posted|B");
  const bot: ChatEvent = { type: "bot", id: "C", at: 5, alias: "grok", role: "me", from: "me", text: "Hi" };
  const answer: ChatEvent = { ...bot, role: "bot", at: 6, from: "Grok", text: "Hello" };
  const ref = sourceAt([bot, answer], "C#0")!;
  expect(ref.from).toBe("Grok");
  expect(sourceAnchor([bot, answer, { ...answer, at: 7, text: "More" }], ref)).toBe("C#0");
});
it("keeps bot source links when older unrelated history is prepended", () => {
  const ask: ChatEvent = { type: "bot", id: "C", at: 5, alias: "grok", role: "me", from: "me", text: "Hi" };
  const answer: ChatEvent = { ...ask, role: "bot", at: 6, from: "Grok", text: "Hello" };
  const ref = sourceAt([ask, answer], "C#0")!;
  expect(sourceAnchor([sent, final, ask, answer], ref)).toBe("C#0");
});
it("finds a message among many without reading the others, and one whose id ends as an answer's place does", () => {
  let reads = 0;
  const others = Array.from({ length: 50 }, (_, i) => Object.defineProperty({ type: "reply", id: `O${i}`, at: 1, file: `${i}.md`, seq: null, is_final: true }, "text", { enumerable: true, get: () => (reads++, `Answer ${i}`) }) as ChatEvent);
  const odd: ChatEvent = { ...sent, id: "X#2", text: "Odd" };
  const events = [...others, sent, final, odd];
  sourceAt(events, "A");
  reads = 0;
  expect(sourceAt(events, "A#0")?.text).toBe("Answer");
  expect(sourceAt(events, "X#2")).toMatchObject({ id: "X#2", source: "message|X#2", text: "Odd" });
  expect(sourceAt(events, "A#7")).toBeNull();
  expect(reads).toBe(0);
});
