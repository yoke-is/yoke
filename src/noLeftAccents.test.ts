import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { QUOTE_BARS, withoutQuoteBars } from "./quoteBars";

const SRC = fileURLToPath(new URL(".", import.meta.url));
// Neutral one-pixel boundaries separate panes, tree branches, and segmented controls.
const DIVIDERS = new Set([
  "board.css:.board-view .lane", "board.css:.board-view .drawer",
  "agents.css:.live-view", "styles.css:.panel", "styles.css:.side-panel", "canvas/canvas.css:.board-view .canvas-panel",
]);
function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? (entry.name === "upstream" ? [] : files(path)) : [path];
  });
}
// Static guard for explicit borders and inset stripes; visual review also covers gradients and pseudo-elements.
function problems(body: string, divider = false): string[] {
  const bad: string[] = [];
  for (const [, property, value] of body.matchAll(/(?:^|;)\s*([\w-]+)\s*:\s*([^;]+)/g)) {
    if (/^border-(left|inline-start)(-|$)/.test(property)) {
      const invisible = /^(?:0(?:px)?|none|transparent)(?:\s|$)/.test(value);
      const structural = divider && property === "border-left" && /^1px solid var\(--(?:b-)?rule\)$/.test(value.trim());
      if (!invisible && !structural) bad.push(`${property}: ${value}`);
    }
    if (property === "border-width") {
      const widths = value.trim().split(/\s+/).map(parseFloat);
      if (widths.length === 4 && widths[3] > widths[1]) bad.push(`left-heavy border-width: ${value}`);
    }
    // A custom property can hold the shadow that box-shadow then names.
    if (property === "box-shadow" || property.startsWith("--")) {
      // Ignore colour functions before reading offsets; a symmetric ring is not a stripe.
      for (const shadow of value.split(/,(?![^()]*\))/)) {
        if (!/\binset\b/.test(shadow)) continue;
        const offsets = shadow.replace(/(?:var|rgba?|hsla?)\([^)]*\)|#[\da-f]+/gi, "").match(/[-+]?\d*\.?\d+(?:px|rem|em)?/g)?.map(parseFloat) ?? [];
        if (offsets[0] > 0 && offsets[1] === 0) bad.push(`left inset shadow: ${shadow.trim()}`);
      }
    }
  }
  return bad;
}
/** Every rule in `css` (comments taken out) with its own declarations, innermost first: a rule nested
 *  in another, or in an at-rule, is taken out of it before the outer one is read. */
function rules(css: string): { selector: string; body: string; line: number }[] {
  const found: { selector: string; body: string; line: number }[] = [];
  for (let rest = css, before = ""; rest !== before;) {
    before = rest;
    rest = before.replace(/([^{};]+)\{([^{}]*)\}/g, (rule, selector: string, body: string, at: number) => {
      found.push({ selector: selector.trim(), body, line: before.slice(0, at + selector.search(/\S/)).split("\n").length });
      return `;${rule.replace(/[^\n]/g, "")}`;
    });
  }
  return found;
}
describe("no decorative left-edge accents", () => {
  it("rejects left borders and directional inset shadows, while allowing flat fills and symmetric rings", () => {
    for (const css of ["border-left: 3px solid var(--amber);", "border-width: 0 0 0 3px;", "border-inline-start: 2px solid red;", "border-left-color: orange;", "box-shadow: inset 3px 0 var(--amber);", "box-shadow: inset 3px 0 0 var(--amber);",
      "border-left: solid 3px var(--amber);", "border-left-width: 2px;", "border-inline-start: 4px solid rgba(255, 178, 0, 0.5);", "border-left: 2px solid var(--rule);",
      "box-shadow: inset 0 0 0 1px var(--rule), inset 3px 0 var(--amber);", "background: url(data:image/png;base64,AAAA); box-shadow: inset 3px 0 #f00;",
      "--stripe: inset 3px 0 0 var(--amber);"]) {
      expect(problems(css), css).not.toEqual([]);
    }
    expect(problems("background: var(--side); box-shadow: inset 0 0 0 1px var(--rule);")).toEqual([]);
    expect(problems("border-left: 1px solid var(--rule); box-shadow: inset 0 0 0 1px var(--rule);", true)).toEqual([]);
    expect(problems("border-left: 3px solid var(--amber);", true)).not.toEqual([]);
  });
  it("reads a rule's own declarations before and after one nested in it", () => {
    const seen = (css: string) => rules(css).filter((r) => problems(r.body).length).map((r) => `${r.line} ${r.selector}`);
    expect(seen(".a {\n  border-left: 3px solid red;\n  .b { color: red; }\n}")).toEqual(["1 .a"]);
    expect(seen(".a {\n  .b { color: red; }\n  border-left: 3px solid red;\n}")).toEqual(["1 .a"]);
    expect(seen("@media (width < 9px) {\n  .a { color: red; }\n  .b { border-left: 3px solid red; }\n}\n.c { color: red; }")).toEqual(["3 .b"]);
  });
  it("has no left accent borders or inset stripes in application styles", () => {
    const bad: string[] = [];
    const usedDividers = new Set<string>();
    const usedQuotes: string[] = [];
    for (const file of files(SRC).filter((f) => f.endsWith(".css"))) {
      const name = relative(SRC, file);
      const { css, found } = withoutQuoteBars(name, readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " ")));
      usedQuotes.push(...found);
      for (const { selector, body, line } of rules(css)) {
        const key = `${name}:${selector}`;
        if (DIVIDERS.has(key)) usedDividers.add(key);
        for (const problem of problems(body, DIVIDERS.has(key))) bad.push(`${name}:${line} ${selector}: ${problem}`);
      }
    }
    expect(bad).toEqual([]);
    expect([...DIVIDERS].filter((key) => !usedDividers.has(key))).toEqual([]);
    // Each quote bar is still where the list says, so a stale entry can't excuse another rule.
    expect(usedQuotes.sort()).toEqual(QUOTE_BARS.map((q) => `${q.file}:${q.selector}`).sort());
  });
  it("keeps left borders and directional shadows out of inline application styles", () => {
    const bad: string[] = [];
    // quoteBars.ts lists the quote bars the stylesheet guard allows; it styles nothing.
    for (const file of [...files(SRC), ...files(join(SRC, "../dev"))].filter((f) => /\.(ts|js|html)$/.test(f) && !/\.(test|spec)\.[tj]s$/.test(f) && relative(SRC, f) !== "quoteBars.ts")) {
      const text = readFileSync(file, "utf8");
      if (/border(?:Left|InlineStart|-(?:left|inline-start))(?:Width|Color|Style|-width|-color|-style)?["']?\s*[:=]/.test(text)) bad.push(relative(SRC, file));
      for (const match of text.matchAll(/(?:box-shadow|boxShadow)["']?\s*:\s*["'`]([^"'`\n;]+)/g)) {
        for (const problem of problems(`box-shadow: ${match[1]};`)) bad.push(`${relative(SRC, file)}: ${problem}`);
      }
    }
    expect(bad).toEqual([]);
  });
});
