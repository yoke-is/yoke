import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { withoutQuoteBars } from "./quoteBars";

// Nothing in Yoke gets a coloured stripe or shading on its left edge (nav items, cards, callouts,
// quotes, chat rows): it reads as machine-made. An active item may use a plain background instead.
// Thin 1px dividers between panes and toolbar groups are separators, not accents.

const SRC = fileURLToPath(new URL(".", import.meta.url));

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const p = join(dir, d.name);
    if (d.isDirectory()) return d.name === "upstream" ? [] : files(p);
    return d.name.endsWith(".css") ? [p] : [];
  });
}

/** Declarations in `css` that draw a left-edge stripe thicker than a 1px divider. */
function leftAccents(css: string): string[] {
  const found: string[] = [];
  const stripe = /border-(?:left|inline-start)(?:-width)?\s*:\s*([0-9.]+)px/g;
  for (const m of css.matchAll(stripe)) if (Number(m[1]) > 1) found.push(m[0]);
  // An inset box-shadow offset only to the right paints a bar down the left edge.
  for (const m of css.matchAll(/inset\s+([0-9.]+)px\s+0(?:px)?\s+0(?:px)?\s/g)) if (Number(m[1]) > 0) found.push(m[0].trim());
  return found;
}

describe("no left accent bars", () => {
  it("recognises the stripes it forbids", () => {
    expect(leftAccents(".a { border-left: 2px solid var(--danger); }")).toHaveLength(1);
    expect(leftAccents(".a { box-shadow: inset 3px 0 0 var(--amber); }")).toHaveLength(1);
    expect(leftAccents(".a { border-inline-start: 3px solid red; }")).toHaveLength(1);
    expect(leftAccents(".a { border-left: 1px solid var(--rule); box-shadow: inset 0 0 0 1px var(--rule); }")).toEqual([]);
  });

  it("no stylesheet draws one", () => {
    const hits = files(SRC).flatMap((f) => leftAccents(withoutQuoteBars(relative(SRC, f), readFileSync(f, "utf8")).css).map((d) => `${relative(SRC, f)}: ${d}`));
    expect(hits).toEqual([]);
  });
});
