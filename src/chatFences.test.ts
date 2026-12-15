import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { parseMarkdown } from "./markdown";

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
  // The source is the line's own data URL, as chat.rs's data range must be.
  for (const b of images) expect(text).toContain(`![${b.alt}](${b.src})`);
});
