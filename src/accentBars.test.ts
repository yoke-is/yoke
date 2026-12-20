import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { withoutQuoteBars } from "./quoteBars";

// Yoke marks a selected, active or highlighted item with a plain background, never a colored bar down
// its left edge. A thin neutral rule (a divider or a quoted message's line) is not an accent bar.

const SRC = fileURLToPath(new URL(".", import.meta.url));
const NEUTRAL = /^var\(--(rule|b-rule|line|edge)\)$/;

function cssFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const p = join(dir, d.name);
    if (d.isDirectory()) return d.name === "upstream" ? [] : cssFiles(p);
    return d.name.endsWith(".css") ? [p] : [];
  });
}

const STYLES = /^(solid|dashed|dotted|double|groove|ridge|inset|outset)$/;

/** A border shorthand's [width, color], in any token order; null when it has no width. */
function edge(value: string): [string, string, string] | null {
  const tokens = value.match(/\S+\([^)]*\)|\S+/g) ?? [];
  const width = tokens.find((t) => /^\d+(\.\d+)?px$/.test(t));
  const color = tokens.filter((t) => t !== width && !STYLES.test(t)).join(" ");
  return width && color ? [value, width, color] : null;
}

/** Every colored left-edge bar a CSS text declares, as "selector: declaration". */
export function leftBars(css: string): string[] {
  const found: string[] = [];
  for (const [, selector, body] of css.matchAll(/([^{}]*)\{([^{}]*)\}/g)) {
    for (const decl of body.split(/;(?![^(]*\))/)) {
      const [prop, ...rest] = decl.split(":");
      const name = prop?.trim();
      const value = rest.join(":").trim();
      if (!name || !value) continue;
      const bar =
        name === "border-left" || name === "border-inline-start"
          ? edge(value)
          : name === "box-shadow"
            ? value.split(/,(?![^(]*\))/).map((s) => s.trim().match(/^inset\s+(\d+(?:\.\d+)?)px\s+0(?:px)?(?:\s+0(?:px)?)?\s+(.+)$/)).find(Boolean)
            : null;
      if (bar && parseFloat(bar[1]) >= 2 && !NEUTRAL.test(bar[2].trim())) found.push(`${selector.trim()}: ${decl.trim()}`);
    }
  }
  return found;
}

describe("left accent bars", () => {
  it("finds a colored left bar in either spelling", () => {
    expect(leftBars(".a { box-shadow: inset 3px 0 0 var(--amber); }")).toHaveLength(1);
    expect(leftBars(".a { box-shadow: inset 0 0 0 1px var(--rule), inset 3px 0 var(--amber); }")).toHaveLength(1);
    expect(leftBars(".a { border-left: 3px solid var(--amber); }")).toHaveLength(1);
    expect(leftBars(".a { border-left: solid 3px var(--amber); }")).toHaveLength(1);
    expect(leftBars(".a { border-inline-start: 4px solid rgba(255, 178, 0, 0.5); }")).toHaveLength(1);
    expect(leftBars(".a { background: url(data:image/png;base64,AAAA); box-shadow: inset 3px 0 #f00; }")).toHaveLength(1);
    expect(leftBars(".a { border-left: 2px solid var(--rule); box-shadow: inset 0 0 0 1px var(--amber); }")).toEqual([]);
  });

  it("no stylesheet draws one", () => {
    const bars = cssFiles(SRC).flatMap((f) => leftBars(withoutQuoteBars(relative(SRC, f), readFileSync(f, "utf8")).css).map((b) => `${relative(SRC, f)} ${b}`));
    expect(bars).toEqual([]);
  });
});
