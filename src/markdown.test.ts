import { describe, expect, it } from "vitest";
import { parseMarkdown, safeHref, type Block, type Inline } from "./markdown";

const text = (t: string): Inline => ({ kind: "text", text: t });
const para = (...inline: Inline[]): Block => ({ kind: "p", inline });

describe("parseMarkdown blocks", () => {
  it("splits paragraphs on blank lines and keeps single line breaks", () => {
    expect(parseMarkdown("one\ntwo\n\nthree")).toEqual([para(text("one\ntwo")), para(text("three"))]);
  });

  it("reads bullet and numbered lists, with wrapped item lines", () => {
    expect(parseMarkdown("- a\n- b\n  more\n\n1. x\n2) y")).toEqual([
      { kind: "ul", items: [[text("a")], [text("b more")]] },
      { kind: "ol", start: 1, items: [[text("x")], [text("y")]] },
    ]);
  });

  it("keeps a numbered list's start, and a list right after a paragraph line", () => {
    expect(parseMarkdown("Steps:\n3. c\n4. d")).toEqual([
      para(text("Steps:")),
      { kind: "ol", start: 3, items: [[text("c")], [text("d")]] },
    ]);
  });

  it("keeps fenced code verbatim, language tag dropped, unclosed fence runs to the end", () => {
    expect(parseMarkdown("```ts\nconst a = **1**;\n\n<b>x</b>\n```\nafter")).toEqual([
      { kind: "code", text: "const a = **1**;\n\n<b>x</b>" },
      para(text("after")),
    ]);
    expect(parseMarkdown("```\nopen")).toEqual([{ kind: "code", text: "open" }]);
  });

  it("shows a heading as a bold paragraph", () => {
    expect(parseMarkdown("## Summary\nbody")).toEqual([
      para({ kind: "strong", children: [text("Summary")] }),
      para(text("body")),
    ]);
  });

  it("is empty for blank input", () => {
    expect(parseMarkdown("  \n\n ")).toEqual([]);
  });
});

describe("parseMarkdown inline", () => {
  const inline = (s: string) => (parseMarkdown(s)[0] as { inline: Inline[] }).inline;

  it("reads bold, italic and inline code, nested", () => {
    expect(inline("a **b *c*** and `d*e*` _f_")).toEqual([
      text("a "),
      { kind: "strong", children: [text("b "), { kind: "em", children: [text("c")] }] },
      text(" and "),
      { kind: "code", text: "d*e*" },
      text(" "),
      { kind: "em", children: [text("f")] },
    ]);
  });

  it("closes a single marker past an inner double one", () => {
    expect(inline("*a **b** c*")).toEqual([
      { kind: "em", children: [text("a "), { kind: "strong", children: [text("b")] }, text(" c")] },
    ]);
  });

  it("doesn't close emphasis inside a code span", () => {
    expect(inline("*use `a*b` here*")).toEqual([
      { kind: "em", children: [text("use "), { kind: "code", text: "a*b" }, text(" here")] },
    ]);
  });

  // Each of these took seconds while closing emphasis was quadratic; linear runs take milliseconds.
  const fast = (src: string) => {
    const t = performance.now();
    inline(src);
    return performance.now() - t;
  };

  it("stays fast on many unpaired markers", () => {
    expect(fast("*foo " + "**bold** ".repeat(15000))).toBeLessThan(1500);
  });

  it("stays fast on many openers that never close, with brackets and backticks", () => {
    expect(fast("*a ".repeat(20000))).toBeLessThan(1500);
    expect(fast("*a [ ".repeat(4000))).toBeLessThan(1500);
    expect(fast("*a ` ".repeat(4000))).toBeLessThan(1500);
    // Backtick runs of distinct lengths, so none ever closes.
    expect(fast(Array.from({ length: 300 }, (_, k) => "*a " + "`".repeat(k + 1)).join(" "))).toBeLessThan(1500);
    expect(fast("[ ".repeat(60000))).toBeLessThan(1500);
    expect(fast("[ ".repeat(60000) + "]")).toBeLessThan(1500);
    expect(fast("[ ".repeat(60000) + "](a b")).toBeLessThan(1500);
    expect(fast("**x " + "*a [ ".repeat(20000) + "**")).toBeLessThan(1500);
  });

  it("takes markers literally after 200 unclosed openers in one run of text", () => {
    // Each "*p" sees an odd number of markers before every possible closer, so none can close.
    const src = (openers: number) => "*p * ".repeat(openers) + "* and *this*";
    expect(inline(src(199)).at(-1)).toEqual({ kind: "em", children: [text("this")] });
    expect(inline(src(200))).toEqual([text(src(200))]);
  });

  it("doesn't close emphasis inside a link destination", () => {
    const link = (href: string, label: string): Inline => ({ kind: "link", href, children: [text(label)] });
    expect(inline("*see [a](https://x.test/a*b)*")).toEqual([
      { kind: "em", children: [text("see "), link("https://x.test/a*b", "a")] },
    ]);
    expect(inline("_see [docs](https://x.test/my_page)_")).toEqual([
      { kind: "em", children: [text("see "), link("https://x.test/my_page", "docs")] },
    ]);
  });

  it("parses link edge cases", () => {
    const link = (href: string, label: string): Inline => ({ kind: "link", href, children: [text(label)] });
    expect(inline("x [a [b](https://x.test) y")).toEqual([text("x "), link("https://x.test", "a [b"), text(" y")]);
    expect(inline("[](https://x.test)")).toEqual([text("[](https://x.test)")]);
    expect(inline('[t](https://x.test/a "Title") z')).toEqual([link("https://x.test/a", "t"), text(" z")]);
    expect(inline("[w](https://x.test/A_(b)) z")).toEqual([link("https://x.test/A_(b)", "w"), text(" z")]);
    expect(inline("[a](javascript:x) [b](javascript:x)")).toEqual([text("[a](javascript:x) [b](javascript:x)")]);
    // Two openers reaching the same "]" for an unsafe target: both stay text, cache or not.
    expect(inline("[x [y](javascript:x)")).toEqual([text("[x [y](javascript:x)")]);
  });

  it("leaves snake_case, lone stars and unclosed markers as text", () => {
    expect(inline("snake_case_name and 2 * 3 and **open")).toEqual([text("snake_case_name and 2 * 3 and **open")]);
  });

  it("reads http(s) links and keeps any other scheme as text", () => {
    expect(inline("see [the PR](https://github.com/yoke-is/yoke/pull/1) now")).toEqual([
      text("see "),
      { kind: "link", href: "https://github.com/yoke-is/yoke/pull/1", children: [text("the PR")] },
      text(" now"),
    ]);
    expect(inline("[x](javascript:alert(1))")).toEqual([text("[x](javascript:alert(1))")]);
    expect(inline("[x](file:///etc/passwd)")).toEqual([text("[x](file:///etc/passwd)")]);
  });

  it("never reads HTML: tags stay text", () => {
    expect(inline('<img src=x onerror="alert(1)"> <b>hi</b>')).toEqual([text('<img src=x onerror="alert(1)"> <b>hi</b>')]);
  });

  it("honours backslash escapes", () => {
    expect(inline("\\*not em\\* and \\`tick")).toEqual([text("*not em* and `tick")]);
  });
});

describe("safeHref", () => {
  it("allows only http and https", () => {
    expect(safeHref("https://yoke.is/a?b=1")).toBe("https://yoke.is/a?b=1");
    expect(safeHref("http://localhost:1420/")).toBe("http://localhost:1420/");
    expect(safeHref("https://x.test/" + "a".repeat(4096))).toBeNull();
    expect(safeHref("https://x.test/" + "é".repeat(2100))).toBeNull(); // over 4096 bytes in UTF-8
    expect(safeHref("https://x.test/a\u0085b")).toBeNull();
    expect(safeHref("https://x.test/a\u009fb")).toBeNull();
    for (const bad of ["\x01https://x.test", "https://x.test/a\u0000b", " https://x.test", "javascript:alert(1)", "data:text/html,x", "file:///etc", "/relative", "mailto:a@b", "JAVASCRIPT:x"]) {
      expect(safeHref(bad)).toBeNull();
    }
  });
});
