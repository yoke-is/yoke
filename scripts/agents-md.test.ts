import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const read = (name: string) => readFileSync(fileURLToPath(new URL(`../${name}`, import.meta.url)), "utf8");
const section = (text: string, heading: string) => text.split(new RegExp(`^## ${heading}$`, "m"))[1]?.split(/^## /m)[0] ?? "";

// Many PRs edit these lists at once. Git treats changes on touching lines as one conflict;
// one unchanged line between two items lets edits to neighbours merge.
it.each([
  ["AGENTS.md", "Definition of done", 5],
  ["AGENTS.md", "How we work", 10],
  ["AGENTS.md", "What leaves the Mac, and how", 10],
  ["REVIEW.md", "Rules a change must keep", 10],
])("keeps a blank line between the items of %s's '%s'", (file, heading, least) => {
  const lines = section(read(file), heading).split("\n");
  const item = (l: string) => /^(- |\d+\. )/.test(l);
  const touching = lines.filter((l, i) => item(l) && lines[i - 1] !== "" && !lines[i - 1].startsWith("<!--")).map((l) => l.slice(0, 40));
  expect(lines.filter(item).length).toBeGreaterThan(least);
  expect(touching).toEqual([]);
});

// A numbered rule makes every new rule the next number, so two PRs that each add one clash.
it("leaves REVIEW.md's rules unnumbered", () => {
  const numbered = section(read("REVIEW.md"), "Rules a change must keep").split("\n").filter((l) => /^\d+\. /.test(l));
  expect(numbered).toEqual([]);
});
