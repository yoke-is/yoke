import { describe, expect, it, vi } from "vitest";
import { parseMarkdown, safeHref, type Block, type Inline } from "./markdown";

const text = (t: string): Inline => ({ kind: "text", text: t });
const para = (...inline: Inline[]): Block => ({ kind: "p", inline });

// Speed checks time this process's CPU work, not the wall clock: on a shared host
// the parse can wait behind other processes for far longer than it runs, while a
// slow parser costs CPU time wherever it runs. They also keep the best of up to
// three parses, so one stall doesn't fail them while a slow parser still fails
// all three. Retries append a newline or two, which adds no work but misses
// parseMarkdown's cache.
const BUDGET_MS = 1500;
const workMs = () => {
  const { user, system } = process.cpuUsage();
  return (user + system) / 1000;
};
function fast(src: string, now = workMs) {
  let best = Infinity;
  for (let i = 0; i < 3 && best >= BUDGET_MS; i++) {
    const t = now();
    parseMarkdown(src + "\n".repeat(i));
    best = Math.min(best, now() - t);
  }
  return best;
}

// A parse that fits the budget passes outright. One that doesn't, as on a slow or busy runner,
// is timed again at a quarter of the size: a linear parser takes about 4x as long for the
// full input and a quadratic one about 16x, so growth past MAX_GROWTH is a real regression
// on any machine, while a runner that is merely slower passes.
const MAX_GROWTH = 8;
function growth(make: (n: number) => string, n: number, time: (src: string) => number = (src) => fast(src)) {
  const full = time(make(n));
  if (full < BUDGET_MS) return 1;
  return full / Math.max(time(make(Math.ceil(n / 4))), 1);
}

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

  it("keeps fenced code verbatim with its language tag, unclosed fence runs to the end", () => {
    expect(parseMarkdown("```ts\nconst a = **1**;\n\n<b>x</b>\n```\nafter")).toEqual([
      { kind: "code", text: "const a = **1**;\n\n<b>x</b>", lang: "ts" },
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
  it("stays fast on many unpaired markers", () => {
    expect(fast("*foo " + "**bold** ".repeat(15000))).toBeLessThan(BUDGET_MS);
  });

  it("stays fast on many openers that never close, with brackets and backticks", () => {
    expect(fast("*a ".repeat(20000))).toBeLessThan(BUDGET_MS);
    expect(fast("*a [ ".repeat(4000))).toBeLessThan(BUDGET_MS);
    expect(fast("*a ` ".repeat(4000))).toBeLessThan(BUDGET_MS);
    // Backtick runs of distinct lengths, so none ever closes.
    expect(fast(Array.from({ length: 300 }, (_, k) => "*a " + "`".repeat(k + 1)).join(" "))).toBeLessThan(BUDGET_MS);
    expect(fast("[ ".repeat(60000))).toBeLessThan(BUDGET_MS);
    expect(fast("[ ".repeat(60000) + "]")).toBeLessThan(BUDGET_MS);
    expect(fast("[ ".repeat(60000) + "](a b")).toBeLessThan(BUDGET_MS);
    expect(fast("**x " + "*a [ ".repeat(20000) + "**")).toBeLessThan(BUDGET_MS);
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
    // No label, so no Markdown link; the URL inside is still a bare one.
    expect(inline("[](https://x.test)")).toEqual([text("[]("), link("https://x.test", "https://x.test"), text(")")]);
    expect(inline('[t](https://x.test/a "Title") z')).toEqual([link("https://x.test/a", "t"), text(" z")]);
    expect(inline("[w](https://x.test/A_(b)) z")).toEqual([link("https://x.test/A_(b)", "w"), text(" z")]);
    expect(inline("[a](javascript:x) [b](javascript:x)")).toEqual([text("[a](javascript:x) [b](javascript:x)")]);
    // Two openers that reach the same "]" with an unsafe target: both stay text.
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

describe("bare URLs", () => {
  const url = (u: string): Inline => ({ kind: "link", href: u, children: [text(u)] });
  const parse = (s: string) => (parseMarkdown(s)[0] as { inline: Inline[] }).inline;

  it("link a bare http(s) URL to itself, shown in full", () => {
    expect(parse("see https://chief.bot/c/5cff9877 now")).toEqual([text("see "), url("https://chief.bot/c/5cff9877"), text(" now")]);
    expect(parse("http://localhost:1420/x?y=1#z")).toEqual([url("http://localhost:1420/x?y=1#z")]);
  });

  it("leave sentence punctuation after the URL out of it, but keep balanced brackets", () => {
    expect(parse("Done: https://x.test/a.")).toEqual([text("Done: "), url("https://x.test/a"), text(".")]);
    expect(parse("(see https://x.test/a), then!")).toEqual([text("(see "), url("https://x.test/a"), text("), then!")]);
    expect(parse("https://en.wikipedia.org/wiki/Yoke_(disambiguation)?")).toEqual([url("https://en.wikipedia.org/wiki/Yoke_(disambiguation)"), text("?")]);
    expect(parse('"https://x.test/q"; next')).toEqual([text('"'), url("https://x.test/q"), text('"; next')]);
  });

  it("end at typographic quotes, dashes and an ellipsis", () => {
    expect(parse("“https://x.test/a” he said")).toEqual([text("“"), url("https://x.test/a"), text("” he said")]);
    expect(parse("see https://x.test/a…")).toEqual([text("see "), url("https://x.test/a"), text("…")]);
    expect(parse("https://x.test/pr/13—merged")).toEqual([url("https://x.test/pr/13"), text("—merged")]);
    expect(parse("**https://x.test/a**—done")).toEqual([{ kind: "strong", children: [url("https://x.test/a")] }, text("—done")]);
  });

  it("link a bare domain, with or without a path, to its https address, shown as written", () => {
    const site = (shown: string, href = `https://${shown}`): Inline => ({ kind: "link", href, children: [text(shown)] });
    expect(parse("Open yoke.is now")).toEqual([text("Open "), site("yoke.is"), text(" now")]);
    expect(parse("See docs.yoke.is/docs/agents#limits.")).toEqual([text("See "), site("docs.yoke.is/docs/agents#limits"), text(".")]);
    expect(parse("(github.com/yoke-is/yoke)")).toEqual([text("("), site("github.com/yoke-is/yoke"), text(")")]);
    expect(parse("**Yoke.is**")).toEqual([{ kind: "strong", children: [site("Yoke.is")] }]);
  });

  it("leave file names, versions, emails and paths as text", () => {
    for (const plain of [
      "edit main.rs and README.md",
      "open Yoke.app",
      "run install.sh",
      "use package.json, e.g. this",
      "v0.1.17 shipped",
      "mail a@yoke.is",
      "see src/yoke.is/x",
      "a-yoke.io-b",
    ])
      expect(parse(plain).some(n => n.kind === "link"), plain).toBe(false);
  });

  it("stay fast on long runs of dotted words", () => {
    expect(growth((n) => "a.".repeat(n) + "com", 30000)).toBeLessThan(MAX_GROWTH);
    expect(growth((n) => "a-".repeat(n) + "a.com", 30000)).toBeLessThan(MAX_GROWTH);
    expect(growth((n) => "x.com/" + "a".repeat(n) + ".", 5000)).toBeLessThan(MAX_GROWTH);
  });

  it("stay fast on long runs", () => {
    expect(growth((n) => "https://x.test/" + ")".repeat(n), 60000)).toBeLessThan(MAX_GROWTH);
    expect(growth((n) => "https://x.test/" + "a".repeat(n) + ".", 5000)).toBeLessThan(MAX_GROWTH);
    expect(growth((n) => "https://a/".repeat(n), 19000)).toBeLessThan(MAX_GROWTH);
    // Unclosed emphasis rescans the text to the end, through every URL, once per opener.
    expect(growth((n) => "_x https://a/ ".repeat(n), 13500)).toBeLessThan(MAX_GROWTH);
    expect(growth((n) => "_x *y **z __w https://a/ ".repeat(n), 7000)).toBeLessThan(MAX_GROWTH);
    expect(growth((n) => ("https://[".repeat(450) + " ").repeat(n), 45)).toBeLessThan(MAX_GROWTH);
    expect(growth((n) => "https://a[".repeat(n), 19000)).toBeLessThan(MAX_GROWTH);
  });

  it("pass a slow runner's linear parse and fail a quadratic one", () => {
    const make = (n: number) => "x".repeat(n);
    // Over the budget at full size on this pretend runner, so the quarter size is timed too.
    const linear = (src: string) => (src.length / 4000) * 2 * BUDGET_MS;
    const quadratic = (src: string) => (src.length / 4000) ** 2 * 2 * BUDGET_MS;
    expect(growth(make, 4000, linear)).toBeCloseTo(4);
    expect(growth(make, 4000, linear)).toBeLessThan(MAX_GROWTH);
    expect(growth(make, 4000, quadratic)).toBeCloseTo(16);
    expect(growth(make, 4000, quadratic)).toBeGreaterThanOrEqual(MAX_GROWTH);
    // Inside the budget, the quarter size isn't timed at all.
    let timed = 0;
    expect(growth(make, 4000, () => (timed++, 10))).toBe(1);
    expect(timed).toBe(1);
  });

  it("time the parser's own work, not time the host spends running other processes", () => {
    const blocked = new Int32Array(new SharedArrayBuffer(4));
    const t = workMs();
    // Blocked without using the CPU, as when a busy host runs something else.
    Atomics.wait(blocked, 0, 0, 300);
    expect(workMs() - t).toBeLessThan(100);
    // Work this process does still counts, so a slow parser still fails. The wall-clock
    // cap only ends the loop if the clock never moves.
    const busy = workMs();
    for (const cap = performance.now() + 4000; workMs() - busy < 50 && performance.now() < cap; );
    expect(workMs() - busy).toBeGreaterThanOrEqual(50);
  });

  it("keep the speed check steady through one stalled parse", () => {
    // The first try's clock reads 0 then 5000; later tries take no time.
    const reads = [0, 5000];
    expect(fast("stalled once " + "a".repeat(10), () => reads.shift() ?? 0)).toBeLessThan(BUDGET_MS);
  });

  it("still fail the speed check when every parse is slow", () => {
    let clock = 0;
    let reads = 0;
    const slow = () => (reads++, (clock += 5000));
    expect(fast("slow every time", slow)).toBeGreaterThanOrEqual(BUDGET_MS);
    expect(reads).toBe(6);
  });

  it("check each URL once, however often unclosed emphasis rescans past it", () => {
    const encode = vi.spyOn(TextEncoder.prototype, "encode");
    const src = "_x *y **z __w https://a/ ".repeat(300);
    parseMarkdown(src);
    // A few checks per URL (about 750 for these 300), where checking again on
    // every rescan comes to over 40,000.
    expect(encode.mock.calls.length).toBeLessThan(1500);
    encode.mockClear();
    // Each run is one unusable URL; the 99 "https://" after its first are not checked again.
    const runs = ("https://[".repeat(100) + " ").repeat(5);
    parseMarkdown(runs);
    expect(encode.mock.calls.length).toBeLessThanOrEqual(10);
    encode.mockRestore();
  });

  it("leave the Markdown in or around a run that is no URL to open", () => {
    expect(parse("https://[host](https://x.test/a)")).toEqual([text("https://"), { kind: "link", href: "https://x.test/a", children: [text("host")] }]);
    const long = "https://x.test/" + "a".repeat(5000);
    expect(parse(`**${long}** done`)).toEqual([{ kind: "strong", children: [text(long)] }, text(" done")]);
  });

  it("keep underscores and stars in a URL out of emphasis", () => {
    expect(parse("_see https://x.test/a_b_c_ here")).toEqual([{ kind: "em", children: [text("see "), url("https://x.test/a_b_c")] }, text(" here")]);
  });

  it("never link another scheme, a URL glued to a word, or one with no host", () => {
    for (const s of ["javascript:alert(1)", "file:///etc/passwd", "mailto:a@b.test", "xhttps://x.test", "https://", "ftp://x.test"]) {
      expect(parse(s)).toEqual([text(s)]);
    }
  });

  it("don't nest inside a Markdown link's label", () => {
    expect(parse("[https://a.test](https://b.test)")).toEqual([{ kind: "link", href: "https://b.test", children: [text("https://a.test")] }]);
  });
});


it("keeps image examples as code and replaces oversized images with a short notice", () => {
  const picture = "![A](data:image/png;base64,aGVsbG8=)";
  expect(parseMarkdown(`\`\`\`\n${picture}\n\`\`\``)).toEqual([{ kind: "code", text: picture }]);
  expect(parseMarkdown(`![A](data:image/png;base64,${"a".repeat(6 * 1024 * 1024)})`)).toEqual([para(text("Image too large to display."))]);
});

describe("table blocks", () => {
  it("accepts optional outer pipes, pads missing cells and leaves fenced examples alone", () => {
    expect(parseMarkdown("Name | Value\n--- | :---:\nshort\nnext | one | ignored\n\nend")[0]).toEqual({
      kind: "table", align: [null, "center"], header: [[text("Name")], [text("Value")]],
      rows: [[[text("short")], []], [[text("next")], [text("one")]]],
    });
    expect(parseMarkdown("```md\n| A | B |\n| --- | --- |\n| a | b |\n```")[0].kind).toBe("code");
    expect(parseMarkdown("a | b\n---\nx | y")[0].kind).toBe("p");
    expect(parseMarkdown("a | b\n--- | --- | ---\nx | y")[0].kind).toBe("p");
  });
});
