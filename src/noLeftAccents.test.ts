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
  "shipBoard.css:.ship-column", "shipBoard.css:.ship-board .ship-tasks",
]);
function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? (entry.name === "upstream" ? [] : files(path)) : [path];
  });
}
const COLOUR = /^(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|color-mix|light-dark|contrast-color|device-cmyk)$/i;
/** `value` with its colours dropped, each var() as `$` (a colour, or any number of lengths) and each other
 *  function, such as calc(), as `?` (one length). A var() whose fallback is or has an inset shadow is that fallback. */
function flat(value: string): string {
  let now = value.replace(/#[\da-f]+/gi, "");
  for (let before = ""; now !== before;) {
    before = now;
    now = now.replace(/([\w-]*)\(([^()]*)\)/g, (_, name: string, held: string) => {
      if (COLOUR.test(name)) return " ";
      if (!/^var$/i.test(name)) return " ? ";
      return /,.*\binset\b/is.test(held) ? ` ${held.slice(held.indexOf(",") + 1)} ` : " $ ";
    });
  }
  return now;
}
/** Whether an inset shadow in `value` could be a left stripe: across but not down, or with offsets this can't read. */
function striped(value: string): boolean {
  return flat(value).split(",").some((shadow) => {
    const sides = shadow.split(/\binset\b/i);
    if (sides.length < 2) return false;
    // The offsets are the first two lengths, all on one side of `inset`; a colour can be on the other.
    const [x, y] = sides.map((side) => side.match(/[?$]|[-+]?\d*\.?\d+(?:e[-+]?\d+)?/gi) ?? []).reduce((a, b) => (b.length > a.length ? b : a));
    if (!x || x === "$") return true;
    return (x === "?" || parseFloat(x) > 0) && (!y || /[?$]/.test(y) || parseFloat(y) === 0);
  });
}
// Static guard for explicit borders and inset stripes; visual review also covers gradients and pseudo-elements.
function problems(body: string, divider = false): string[] {
  const bad: string[] = [];
  for (const [, name, written] of body.matchAll(/(?:^|;)\s*([^\s:;]+)\s*:\s*([^;]+)/g)) {
    // CSS reads names and keywords in any case, but --rule and --RULE are two properties.
    const property = name.startsWith("--") ? name : name.toLowerCase();
    const value = written.replace(/!\s*important\s*$/i, "").trim();
    if (/^border-(left|inline-start)(-|$)/.test(property)) {
      const invisible = /^(?:0(?:px)?|none|transparent)(?:\s|$)/i.test(value);
      const structural = divider && property === "border-left" && /^1px solid var\(--(?:b-)?rule\)$/.test(value);
      if (!invisible && !structural) bad.push(`${property}: ${value}`);
    }
    if (property === "border-width") {
      const [, right, , left] = flat(value).trim().split(/\s+/);
      if (left && parseFloat(left) !== 0 && !(parseFloat(right) >= parseFloat(left))) bad.push(`left-heavy border-width: ${value}`);
    }
    // A custom property, or @property's initial value, can hold the shadow that box-shadow then names.
    if (/(?:^|-)box-shadow$|^--|^initial-value$/.test(property)) {
      if (striped(value)) bad.push(`left inset shadow: ${value}`);
    }
  }
  return bad;
}
/** `css` with its comments blanked, and the marks that end a block, a declaration or a comment blanked
 *  where they are only text: in a string (which a line's end also closes), an unquoted url() or an
 *  escape. A backslash is left only where it escapes a name. Lines keep their numbers. */
function plain(css: string): string {
  const text = /\/\*[\s\S]*?(?:\*\/|$)|"(?:\\(?:\r\n|[\s\S])|[^"\\\n\r\f])*"?|'(?:\\(?:\r\n|[\s\S])|[^'\\\n\r\f])*'?|(?<![\w#@-]|[^\0-\x7f])url\((?!\s*["'])(?:\\[\s\S]|[^)\\])*\)?|\\[\s\S]/gi;
  return css.replace(text, (t) => t.replace(t.startsWith("/*") ? /[^\n]/g : t.startsWith("\\") ? /[{};*]/g : /[{};*\\]/g, " "));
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
/** Every left-edge bar the stylesheet `name` (its path under src/) draws, and which exceptions it used. */
function leftBars(name: string, source: string) {
  const { css, found: quotes } = withoutQuoteBars(name, plain(source));
  const bars: { line: number; selector: string; problem: string }[] = [];
  const dividers: string[] = [];
  for (const { selector, text, line } of declarations(css)) {
    const key = `${name}:${selector}`;
    if (DIVIDERS.has(key)) dividers.push(key);
    for (const problem of problems(text, DIVIDERS.has(key))) bars.push({ line, selector, problem });
  }
  // An escaped name (bord\65r-left, u\rl) can spell a bar, or hide one, in ways this doesn't read.
  for (const { index } of css.matchAll(/\\/g)) bars.push({ line: css.slice(0, index).split("\n").length, selector: "", problem: "an escape outside a string or url(): write the name out" });
  return { bars, dividers, quotes };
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
  const seen = (css: string, name = "x.css") => leftBars(name, css).bars.map((b) => `${b.line} ${b.selector}`);
  const bar = "border-left: 3px solid red;";
  it("finds a bar wherever its declaration sits in a stylesheet", () => {
    expect(seen(`.a {\n  ${bar}\n  .b { color: red; }\n}`)).toEqual(["2 .a"]);
    expect(seen(`.a {\n  .b { color: red; }\n  ${bar}\n}`)).toEqual(["3 .a"]);
    expect(seen(`@media (width < 9px) {\n  .a { color: red; }\n  .b { ${bar} }\n}\n.c { color: red; }`)).toEqual(["3 .b"]);
    expect(seen(`@LAYER x { @supports (color: red) { .a { & .b { ${bar} } } } }`)).toEqual(["1 & .b"]);
    expect(seen(".a { border-left: 3px solid red")).toEqual(["1 .a"]);
    expect(seen(`/* .a { ${bar} } */ .b::after { content: "; ${bar}"; }`)).toEqual([]);
  });
  // Text that holds a mark which would end a block, a declaration or a comment if it weren't only text.
  it.each([
    ["a string", ['content: "}"', 'content: "{"', "content: '};'", 'content: "\\"}"', 'content: "\\\\"', 'content: "\\\r\n}"', 'content: "/*"', `content: "it's {"`]],
    ["a string its line's end closes", ['content: "a/*\n', "content: 'a/*\r\n", 'content: "a/*\f']],
    ["url()", ["background: url(a}b)", "background: url(a;b)", "background: url(a/*b)", "background: URL(a/*b)", "background: Url( a}b )", 'background: url(a"/*b)', "background: url(a(}b)", "background: url(a\\)/*b)", 'background: URL("a)}/*b")']],
    ["a name that only ends in url", ["background: my-url(/* ) } */ a)", "background: éurl(/* ) } */ a)", "background: #url(/* ) } */ a)", "background: 3url(/* ) } */ a)"]],
    ["a comment", ["/* } */ color: red", '/* " */ color: red', "/* url( */ color: red", "/* \\*/ color: red", "/*/ } /*/ color: red"]],
    ["brackets or a value in braces", ["width: calc(;)", "--y: {a: b; }", "color red", "@foo bar"]],
  ])("isn't put off by %s", (_, texts) => {
    for (const text of texts) {
      expect(seen(`.a { ${text}; ${bar} }`).map((at) => at.slice(2)), text).toEqual([".a"]);
      expect(seen(`@media print { .a { .b { ${text}; } ${bar} } }`).map((at) => at.slice(2)), text).toEqual([".a"]);
    }
  });
  it("refuses an escaped name, which could spell a bar or hide one", () => {
    for (const css of [".a { border\\-left: 3px solid red; }", ".a { \\62order-left: 3px solid red; }", ".a { box-shadow: i\\6e set 3px 0 0 red; }", `.a { background: u\\rl(a/*b); ${bar} }`, `.a { background: \\75 rl(a/*b); ${bar} }`]) expect(seen(css), css).toContain("1 ");
    expect(seen('.a { content: "\\201C"; background: url(a\\)b); }')).toEqual([]);
  });
  it("reads a bar in any case, order or spelling", () => {
    for (const css of ["BORDER-LEFT: 3PX SOLID RED", "border-left/**/:/* x */3px/**/solid red", "border-left\n:\n3px\nsolid red", "border-left: 3px solid red !important", "border-width: 0 0 0 3px !important", "Box-Shadow: INSET 3PX 0 0 RED",
      "box-shadow: 3px 0 0 red inset", "box-shadow: #300 3px 0 0 inset", "box-shadow: rgb(1 2 3) 3px 0 0 inset", "box-shadow: inset var(--w, 0px) 0 0 red", "box-shadow: inset calc(2px + 1px) 0 0 red", "box-shadow: inset max(3px, 0.2em) 0 0 red", "box-shadow: inset clamp(1px, calc(1px * 3), 9px) 0 0 red", "box-shadow: inset 3px calc(0px) 0 red", "box-shadow: inset var(--w) 0 0 red",
      "box-shadow: inset var(--offsets) red", "box-shadow: var(--none, inset) 3px 0 0 red", "border-width: 0 0 0 calc(2px + 1px)", "border-width: 0 0 0 var(--w)", "border-width: 0 calc(0px) 0 3px",
      "box-shadow: inset var(--amber) 3px 0 0", "box-shadow: var(--amber) 3px 0 0 inset", "box-shadow: var(--none, inset) var(--amber) 3px 0 0", "box-shadow: var(--none, inset) var(--w) 0 0 red", "box-shadow: inset var(--amber) 3px calc(0px) 5px", "box-shadow: inset var(--amber) 3px var(--zero) 5px", "box-shadow: inset var(--offsets, 3px 0) 5px red", "box-shadow: inset var(--offsets) 5px red", "--x: inset", "--x: inset 3px", "box-shadow: inset 3px var(--zero) 0 red", "box-shadow: var(--none, inset) var(--w, 0px) 0 0 red", "box-shadow: inset 3e1px 0 0 red", "-webkit-box-shadow: inset 3px 0 0 red", "box-shadow: inset/**/calc(3px)/**/0 0 red", "box-shadow: oklch(0.6 0.2 20) inset 3px 0 0", "box-shadow: rgb(calc(1 + 2) 3 4) inset 3px 0 0", "box-shadow: rgb(1, calc(2), 3) inset 3px 0 0",
      "box-shadow: var(--none, inset 3px 0 0 red)", "box-shadow: inset var(--none, 3px) 0 0 red", "box-shadow: var(--blue-500) inset 3px 0 0", "--X: inset 3px 0 0 red", "--é: inset 3px 0 0 red", "initial-value: inset 3px 0 0 red"]) expect(seen(`.a { ${css}; }`), css).toEqual(["1 .a"]);
    for (const css of ["border-left: NONE", "border-left: 0PX solid red", "border-left: 0 !important", "box-shadow: INSET 0 0 0 1px red", "box-shadow: inset 0 3px 0 red", "box-shadow: var(--c) inset 0 2px 0", "box-shadow: inset 0 var(--w) var(--c)", "box-shadow: inset calc(0px) 3px 0 red", "box-shadow: inset 0 calc(1px * 2) 0 rgb(1 2 3)", "box-shadow: 3px 0 0 var(--c)", "border-width: 0 calc(3px) 0 0", "border-width: 1px 2px 1px 2px", "border-width: 0 3px", "clip-path: inset(3px 0 0)", "transition: inset 0.3s 0s"]) expect(seen(`.a { ${css}; }`), css).toEqual([]);
  });
  it("lets a divider use only the neutral rule colour, whose name is case-sensitive", () => {
    const panel = (value: string) => seen(`:root { --RULE: red; --rule: gray; } .panel { border-left: ${value}; }`, "styles.css");
    expect(panel("1px solid var(--rule)")).toEqual([]);
    expect(panel("1px solid var(--RULE)")).toEqual(["1 .panel"]);
    expect(seen(".other { border-left: 1px solid var(--rule); }", "styles.css")).toEqual(["1 .other"]);
  });
  it("has no left accent borders or inset stripes in application styles", () => {
    const bad: string[] = [];
    const usedDividers = new Set<string>();
    const usedQuotes: string[] = [];
    for (const file of files(SRC).filter((f) => f.endsWith(".css"))) {
      const name = relative(SRC, file);
      const { bars, dividers, quotes } = leftBars(name, readFileSync(file, "utf8"));
      usedQuotes.push(...quotes);
      for (const key of dividers) usedDividers.add(key);
      for (const { line, selector, problem } of bars) bad.push(`${name}:${line} ${selector}: ${problem}`);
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
