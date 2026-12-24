// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";

vi.mock("../app", () => ({ call: vi.fn(), render: vi.fn(), state: { projects: [] } }));
const { heldWords } = await import("./heldWords");

const png = "data:image/png;base64,iVBORw0KGgo=";
const read = (text: string) => heldWords(text, "p", "s").map((x) => (typeof x === "string" ? x : x.querySelector("img")!.getAttribute("src")));

it("leaves a message without a picture as it was written", () => {
  for (const text of ["hi", "  two\n\nparts  \n", "", "See ![logo](https://example.com/a.png)", "![shot](yoke-image:abc.1.2.3)"]) expect(read(text)).toEqual([text]);
});

it("draws each picture in its place among the words", () => {
  expect(read(`![a.png](${png})`)).toEqual([png]);
  expect(read(`  One\n\n![a.png](${png})\n\n![b.png](${png})\n\nTwo\nThree`)).toEqual(["  One", png, png, "Two\nThree"]);
});

// The agent reads the message by these rules once it is approved (chatFences.test.ts, chat.rs).
const cases = JSON.parse(readFileSync("test-fixtures/chat-fences.json", "utf8")) as { name: string; text: string; drawn: string[] }[];

it.each(cases)("draws what the thread will: $name", ({ text, drawn }) => {
  const shown = heldWords(text, "p", "s").flatMap((x) => (typeof x === "string" ? [] : [x.querySelector("img")!.alt]));
  expect(shown).toEqual(drawn);
});
