import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { parseMarkdown } from "./markdown";
import { trimSpace } from "./whiteSpace";

// chat.rs reads the same fixture (shown_images), so a fence or image rule changed on one side
// fails the other side's test until both read text the same way.
const cases = JSON.parse(readFileSync(new URL("../test-fixtures/chat-fences.json", import.meta.url), "utf8")) as {
  name: string;
  text: string;
  drawn: string[];
}[];

it.each(cases)("$name", ({ text, drawn }) => {
  const images = parseMarkdown(text).flatMap((b) => (b.kind === "image" ? [b] : []));
  expect(images.map((b) => b.alt)).toEqual(drawn);
  // Each image is a whole line of the text, as chat.rs checks with its line and data ranges.
  const lines = text.split(/\r?\n/).map(trimSpace);
  for (const b of images) expect(lines.some((l) => l === `![${b.alt}](${b.src})` || (!b.alt && l === b.src))).toBe(true);
});
