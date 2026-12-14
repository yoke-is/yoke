import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

// The sidebar's trash button is invisible but clickable at rest, so the allocation badge must
// never sit over it or move onto its spot on hover: a click meant for the badge would remove the project.
const css = ["styles.css", "agents.css"].map((f) => readFileSync(new URL(f, import.meta.url), "utf8")).join("\n").replace(/\/\*[\s\S]*?\*\//g, "");
const px = (selector: string, prop: string): number[] =>
  [...css.matchAll(/([^{}]+)\{([^}]*)\}/g)]
    .filter(([, sel]) => sel.split(",").some((s) => s.trim() === selector))
    .flatMap(([, , body]) => [...body.matchAll(new RegExp(`(?:^|;)\\s*${prop}:\\s*(\\d+)px`, "g"))].map((m) => Number(m[1])));

it("keeps the allocation badge clear of the trash button, at rest and on hover", () => {
  const [trashRight] = px(".projects li > .trash", "right");
  const [trashWidth] = px(".trash", "width");
  const rest = px(".projects li > .alloc-badge", "right");
  expect(rest).toHaveLength(1);
  expect(rest[0]).toBeGreaterThanOrEqual(trashRight + trashWidth);
  expect(px(".projects li:hover > .alloc-badge", "right")).toEqual([]);
});
