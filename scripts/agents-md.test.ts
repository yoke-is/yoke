import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("keeps a blank line between the 'What leaves the Mac' bullets, so edits to neighbours merge cleanly", () => {
  const text = readFileSync(fileURLToPath(new URL("../AGENTS.md", import.meta.url)), "utf8");
  const section = text.split(/^## What leaves the Mac, and how$/m)[1]?.split(/^## /m)[0] ?? "";
  const lines = section.split("\n");
  const bullets = lines.filter((l) => l.startsWith("- ")).length;
  // Git treats changes on touching lines as one conflict; one unchanged line between them merges.
  const touching = lines.filter((l, i) => l.startsWith("- ") && lines[i + 1]?.startsWith("- ")).map((l) => l.slice(0, 40));
  expect(bullets).toBeGreaterThan(10);
  expect(touching).toEqual([]);
});

it("keeps each 'What leaves the Mac' line short enough for edits to different sentences to merge", () => {
  const text = readFileSync(fileURLToPath(new URL("../AGENTS.md", import.meta.url)), "utf8");
  const section = text.split(/^## What leaves the Mac, and how$/m)[1]?.split(/^## /m)[0] ?? "";
  // Git merges by line: two edits to different sentences of one line conflict. Put the next
  // sentence on its own line, indented two spaces so it stays in the bullet.
  const long = section.split("\n").filter((l) => l.length > 3000).map((l) => l.slice(0, 40));
  expect(long).toEqual([]);
});
