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
  for (const [, property, value] of body.toLowerCase().matchAll(/(?:^|;)\s*([\w-]+)\s*:\s*([^;]+)/g)) {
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
/** `css` with its comments blanked, and the marks that end a block, a declaration or a comment blanked
 *  where they are only text: in a string, an unquoted url() or an escape. Lines keep their numbers. */
function plain(css: string): string {
  const text = /\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\\n])*"|'(?:\\[\s\S]|[^'\\\n])*'|(?<![\w-])url\((?!\s*["'])(?:\\[\s\S]|[^)\\])*\)|\\[\s\S]/gi;
  return css.replace(text, (t) => t.replace(t.startsWith("/*") ? /[^\n]/g : /[{};*]/g, " "));
}
/** Every declaration in `css` (as plain() leaves it) with the selector of the block it is directly in. */
function declarations(css: string): { selector: string; text: string; line: number }[] {
  const found: { selector: string; text: string; line: number }[] = [];
  const open: string[] = [];
  for (const { 1: raw, 2: end, index } of css.matchAll(/([^{};]*)([{};]|$)/g)) {
    const text = raw.trim();
    if (end === "{") { open.push(text); continue; }
    if (text) found.push({ selector: open.at(-1) ?? "", text, line: css.slice(0, index + raw.search(/\S/)).split("\n").length });
    if (end === "}") open.pop();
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
  it("finds a bar wherever its declaration sits in a stylesheet", () => {
    const seen = (css: string) => declarations(withoutQuoteBars("x.css", plain(css)).css).filter((d) => problems(d.text).length).map((d) => `${d.line} ${d.selector}`);
    const bar = "border-left: 3px solid red;";
    expect(seen(`.a {\n  ${bar}\n  .b { color: red; }\n}`)).toEqual(["2 .a"]);
    expect(seen(`.a {\n  .b { color: red; }\n  ${bar}\n}`)).toEqual(["3 .a"]);
    expect(seen(`@media (width < 9px) {\n  .a { color: red; }\n  .b { ${bar} }\n}\n.c { color: red; }`)).toEqual(["3 .b"]);
    // Marks that are only text end nothing.
    for (const text of ['content: "}"', 'content: "{"', "content: '};'", 'content: "\\"}"', 'content: "/*"', "background: url(a}b.png)", "/* } */ color: red",
      "background: url(a/*b.png)", "background: URL(a/*b.png)", "background: Url( a}b.png )", "background: url(a\"}b.png)", "background: url(a(}b.png)"]) {
      expect(seen(`.a::before { ${text}; ${bar} }`), text).toEqual(["1 .a::before"]);
      expect(seen(`@media print {\n.a { .b { ${text}; } ${bar} } }`), text).toEqual(["2 .a"]);
    }
    expect(seen(`.a\\{b { ${bar} }`)).toEqual(["1 .a\\ b"]);
    expect(seen(`.a { content: "/*"; ${bar} } .b { content: "*/"; }`)).toEqual(["1 .a"]);
    expect(seen(".a { border-left: 3px solid red")).toEqual(["1 .a"]);
    expect(seen(".a { BORDER-LEFT: 3px solid red; } .b { Box-Shadow: INSET 3px 0 0 red; } .c { border-left: NONE; }")).toEqual(["1 .a", "1 .b"]);
    // A quoted URL is a string in a function, and only url() itself reads its contents as text.
    expect(seen(`.a { background: URL("a)}/*b.png"); ${bar} }`)).toEqual(["1 .a"]);
    expect(seen(`.a { background: my-url(/* ) } */ red); ${bar} }`)).toEqual(["1 .a"]);
    expect(seen(`/* .a { ${bar} } */ .b::after { content: "; ${bar}"; }`)).toEqual([]);
  });
  it("has no left accent borders or inset stripes in application styles", () => {
    const bad: string[] = [];
    const usedDividers = new Set<string>();
    const usedQuotes: string[] = [];
    for (const file of files(SRC).filter((f) => f.endsWith(".css"))) {
      const name = relative(SRC, file);
      const { css, found } = withoutQuoteBars(name, plain(readFileSync(file, "utf8")));
      usedQuotes.push(...found);
      for (const { selector, text, line } of declarations(css)) {
        const key = `${name}:${selector}`;
        if (DIVIDERS.has(key)) usedDividers.add(key);
        for (const problem of problems(text, DIVIDERS.has(key))) bad.push(`${name}:${line} ${selector}: ${problem}`);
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
