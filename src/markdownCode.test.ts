import { describe, expect, it } from "vitest";
import { codeRanges, parseMarkdown } from "./markdown";

/** Each range as the text it covers and its kind. */
const show = (s: string) => codeRanges(s).map((r) => [r.kind, s.slice(r.start, r.end)]);

describe("codeRanges: where a draft's code will show once sent", () => {
  it("finds code in each list item and heading by itself, as the message draws it", () => {
    const code = (s: string) => show(s).filter(([kind]) => kind === "code").map(([, words]) => words);
    expect(code("1. press ` here\n2. run `a`")).toEqual(["a"]);
    expect(code("so ` is\n## The ` key\nrun `a`")).toEqual(["a"]);
    expect(code("- press ` here\nrun `a`")).toEqual(["a"]);
    // An item's own next line is still part of it.
    expect(code("- run `a\n  b` now")).toEqual(["a\n  b"]);
  });

  it("marks an inline span's backticks and what they hold", () => {
    expect(show("run `npm test` now")).toEqual([["tick", "`"], ["code", "npm test"], ["tick", "`"]]);
    expect(show("``a ` b`` and `c`")).toEqual([["tick", "``"], ["code", "a ` b"], ["tick", "``"], ["tick", "`"], ["code", "c"], ["tick", "`"]]);
  });

  it("leaves backticks the sent message shows as text: unclosed, escaped, unmatched runs or across a blank line", () => {
    expect(show("half `open")).toEqual([]);
    expect(show("\\`not code\\`")).toEqual([]);
    expect(show("``two` one")).toEqual([]);
    expect(show("`a\n\nb`")).toEqual([]);
    // One paragraph across a line break is still one span, as it renders.
    expect(show("`a\nb`")).toEqual([["tick", "`"], ["code", "a\nb"], ["tick", "`"]]);
  });

  it("marks a fenced block's fence lines and the lines between, closed or not", () => {
    const s = "look:\n```ts\nconst a = `x`;\n```\nafter `y`";
    expect(show(s)).toEqual([["tick", "```ts\n"], ["code", "const a = `x`;\n"], ["tick", "```"], ["tick", "`"], ["code", "y"], ["tick", "`"]]);
    expect(show("```\nopen")).toEqual([["tick", "```\n"], ["code", "open"]]);
    // Tildes, an indented fence, and a shorter run that doesn't close a longer fence.
    expect(show("~~~\na\n~~~")).toEqual([["tick", "~~~\n"], ["code", "a\n"], ["tick", "~~~"]]);
    expect(show("  ```\na")).toEqual([["tick", "  ```\n"], ["code", "a"]]);
    expect(show("````\n```\n````")).toEqual([["tick", "````\n"], ["code", "```\n"], ["tick", "````"]]);
  });

  it("agrees with how the message renders", () => {
    for (const s of ["run `npm test` now", "half `open", "\\`x\\`", "``a ` b``", "a\\\\`x`", "\\``x``"]) {
      const rendered = JSON.stringify(parseMarkdown(s)).includes('"kind":"code"');
      expect(codeRanges(s).some((r) => r.kind === "code"), s).toBe(rendered);
    }
  });
});
