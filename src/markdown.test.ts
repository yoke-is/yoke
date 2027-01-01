import { describe, expect, it, vi } from "vitest";
import { afterPrefix, docPath, parseMarkdown, previewWords, safeHref, type Block, type Inline } from "./markdown";

const text = (t: string): Inline => ({ kind: "text", text: t });
const para = (...inline: Inline[]): Block => ({ kind: "p", inline });

// Speed checks time this process's CPU work, not the wall clock: on a shared host
// the parse can wait behind other processes for far longer than it runs, while a
// slow parser costs CPU time wherever it runs. They also keep the best of up to
// three parses, so one stall doesn't fail them while a slow parser still fails
// all three. Retries append a newline or two, which adds no work but misses
// parseMarkdown's cache.
// The heaviest inputs here (unclosed emphasis over thousands of URLs) cost about half a second
// of CPU on a fast Mac and three times that on a loaded CI runner, so the budget sits well above
// that. A quadratic regression on these inputs takes far longer than the budget.
const BUDGET_MS = 5000;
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

  it("closes a longer fence only on a fence at least as long, so it can hold a shorter one", () => {
    expect(parseMarkdown("````md\nExample:\n```sh\nls\n```\n````\nafter")).toEqual([
      { kind: "code", text: "Example:\n```sh\nls\n```", lang: "md" },
      para(text("after")),
    ]);
  });

  it("reads a heading at its level, without its marks", () => {
    expect(parseMarkdown("## Summary\nbody\n###### **Fine** print ##")).toEqual([
      { kind: "heading", level: 2, inline: [text("Summary")] },
      para(text("body")),
      { kind: "heading", level: 6, inline: [{ kind: "strong", children: [text("Fine")] }, text(" print")] },
    ]);
    expect(parseMarkdown("#1234 and\n##no space")).toEqual([para(text("#1234 and\n##no space"))]);
  });

  it("puts words that open with a heading on their own line after a prefix", () => {
    expect(afterPrefix("re: task-a1", "## Testing\nmore")).toBe("re: task-a1\n## Testing\nmore");
    expect(afterPrefix("re: task-a1", "#12 is fixed")).toBe("re: task-a1 #12 is fixed");
  });

  it("gives a preview a message's words without its marks", () => {
    expect(previewWords("## Testing (ignore)\n> **A. The agent** ran `npm test`\n> ### Next")).toBe("Testing (ignore)\nA. The agent ran npm test\nNext");
    expect(previewWords("#1234, 2 * 3 * 4, a > b and snake_case")).toBe("#1234, 2 * 3 * 4, a > b and snake_case");
  });

  it("keeps the marks inside code in a preview, as the chat shows them", () => {
    expect(previewWords('run `find -name "*.ts" -o -name "*.rs"` **now**')).toBe('run find -name "*.ts" -o -name "*.rs" now');
    expect(previewWords("**`*.ts`** and **all of `**/*.rs` too**")).toBe("*.ts and all of **/*.rs too");
    expect(previewWords("``a `*b*` c`` *d*")).toBe("a `*b*` c d");
    expect(previewWords("## Try\n```sh\n# list *all* files\n> out.txt\n```\n# Done")).toBe("Try\n# list *all* files\n> out.txt\nDone");
    expect(previewWords("> ~~~\n> # a *b*\n> ~~~\n> **c**")).toBe("# a *b*\nc");
    // A lone backtick in one list item or heading doesn't pair with the next one's code.
    expect(previewWords("- press ` to open\n- run `*.ts *.rs`\n- **Then** `go`")).toBe("press ` to open\nrun *.ts *.rs\nThen go");
    expect(previewWords("# The ` key\nrun `*.ts *.rs`")).toBe("The ` key\nrun *.ts *.rs");
    // A literal private-use character remains part of the person's words.
    expect(previewWords("\ue000 `*x*` \ue000 *y*")).toBe("\ue000 *x* \ue000 y");
  });

  it.each([
    ["`~~x~~`", "~~x~~"],
    ["https://x.is/~~a~~", "https://x.is/~~a~~"],
    ["https://x.is/*a*", "https://x.is/*a*"],
    ["~~a ~~ b~~", "a ~~ b"],
    ["~~a~~~", "a~"],
    ["~~a\nb~~", "a\nb"],
    ["~~# hi~~", "# hi"],
    ["~~`a`~~`b`", "ab"],
    ["~~a\n![diagram](data:image/png;base64,iVBORw0KGgo=)\nb~~", "~~a\ndiagram\nb~~"],
    ["~~a\r\n- item\r\nb~~", "~~a\nitem\nb~~"],
  ])("previews parsed words without rereading their literal marks: %s", (source, words) => {
    expect(previewWords(source)).toBe(words);
  });

  it("previews a long message promptly on its first read", () => {
    const source = `${"word ".repeat(40_000)}last`;
    const start = workMs();
    expect(previewWords(source)).toBe(`${"word ".repeat(40_000)}last`);
    expect(workMs() - start).toBeLessThan(1000);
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

describe("links to a document in the project's folder", () => {
  const inline = (s: string) => (parseMarkdown(s)[0] as { inline: Inline[] }).inline;
  const doc = (path: string, label: string): Inline => ({ kind: "doc", path, children: [text(label)] });

  it("reads a Markdown link to a local document as a document, not as literal Markdown", () => {
    const path = "/Users/ada/site/docs/autonomy-by-role-evaluation.md";
    expect(inline(`Written up in [autonomy-by-role-evaluation.md](${path}).`)).toEqual([
      text("Written up in "), doc(path, "autonomy-by-role-evaluation.md"), text("."),
    ]);
    expect(inline("**[Plan](docs/plan.md)**")).toEqual([{ kind: "strong", children: [doc("docs/plan.md", "Plan")] }]);
  });

  it("reads ./, %20 and a heading's # in a path, decoding once", () => {
    expect(docPath("./docs/a.md")).toBe("docs/a.md");
    expect(docPath("docs/my%20plan.md")).toBe("docs/my plan.md");
    expect(docPath("docs/plan.markdown#scope")).toBe("docs/plan.markdown");
    expect(docPath("NOTES.TXT")).toBe("NOTES.TXT");
    expect(docPath("docs/a%2523.md")).toBe("docs/a%23.md");
  });

  it("reads any kind of file, and leaves off the line it points at", () => {
    for (const path of ["src/app.ts", "/Users/ada/site/data.json", "run.log", "lcov.info", "docs/shot@2x.png"]) expect(docPath(path)).toBe(path);
    for (const end of [":12", ":12:4", ":12-20", "#L12"]) for (const path of ["docs/plan.md", "lib.rs"]) expect(docPath(path + end)).toBe(path);
    expect(inline("[app.ts:12](src/app.ts:12)")).toEqual([doc("src/app.ts", "app.ts:12")]);
  });

  it("keeps a picture named by its path as written", () => {
    expect(inline("![shot](docs/shot.png)")).toEqual([text("![shot](docs/shot.png)")]);
  });

  it("keeps a site, a port and an email from reading as a file", () => {
    for (const dest of ["yoke.is", "yoke.is:8080", "localhost:3000", "localhost:3000/index.html", "yoke.is/a.html:12", "ada@yoke.is", "demo.vercel.app", "example.co.jp/a.html", "ada@company.app", "unpkg.com/@scope/pkg/index.js", "github.com/o/r/blob/main/packages/@scope/pkg/README.md"]) expect(docPath(dest), dest).toBeNull();
  });

  it("keeps a web address written without https:// as the address, not a document", () => {
    for (const dest of ["github.com/yoke-is/yoke/blob/main/README.md", "yoke.is/robots.txt", "www.example.com/notes.md"]) {
      expect(docPath(dest)).toBeNull();
      expect(inline(`[x](${dest})`).some((n) => n.kind === "link" && n.href === `https://${dest}`)).toBe(true);
    }
    expect(docPath("./site.dev/plan.md")).toBe("site.dev/plan.md");
    expect(docPath("README.md")).toBe("README.md");
  });

  it.each([
    "file:///Users/ada/site/docs/plan.md", "javascript:x.md", "data:text/plain,x.md", "yoke-image:a.md", "//server/share/plan.md",
    "../plan.md", "docs/../../plan.md", "docs/%2e%2e/plan.md", "docs/%2E%2E%2Fplan.md", "~/plan.md", "docs//plan.md", "docs/./plan.md",
    ".claude/notes.md", "docs/.private/plan.md", ".env", "docs/.md", ".env.txt", "docs/plan", "docs/plan:12", "1.2.3", "docs/plan.md/", "/", "",
    "docs\\plan.md", "docs/plan.md?raw=1", "docs/%00plan.md", "docs/%0aplan.md", "docs/%zz.md", `${"a".repeat(1025)}.md`,
  ])("keeps %j as text", (dest) => {
    expect(docPath(dest)).toBeNull();
    if (dest) expect(inline(`[x](${dest})`).some((n) => n.kind === "doc" || n.kind === "link")).toBe(false);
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

  it("keep a port, and leave calls and member chains in code as text", () => {
    const site = (shown: string): Inline => ({ kind: "link", href: `https://${shown}`, children: [text(shown)] });
    expect(parse("try foo.com:8080/x now")).toEqual([text("try "), site("foo.com:8080/x"), text(" now")]);
    expect(parse("at localhost.dev:1420")).toEqual([text("at "), site("localhost.dev:1420")]);
    for (const plain of ["Object.is(a, b)", "api.co(x)", "cfg.info", "go.to", "x.info/y"])
      expect(parse(plain).some(n => n.kind === "link"), plain).toBe(false);
    expect(parse("yoke.is")).toEqual([site("yoke.is")]);
    expect(parse("yoke.is: live")).toEqual([site("yoke.is"), text(": live")]);
    expect(parse("at foo.com:8080.")).toEqual([text("at "), site("foo.com:8080"), text(".")]);
    expect(parse("foo.com:8080/a?b=1#c, then")).toEqual([site("foo.com:8080/a?b=1#c"), text(", then")]);
    for (const plain of ["foo.com:80abc", "foo.com:123456", "info.me@gmail.com", "yoke.is(the site)"])
      expect(parse(plain).some(n => n.kind === "link"), plain).toBe(false);
    // Known limit: code with no call still looks like a domain.
    expect(parse("Object.is")).toEqual([site("Object.is")]);
  });

  it("stay fast on long runs of dotted words", () => {
    expect(fast("a.".repeat(30000) + "com")).toBeLessThan(BUDGET_MS);
    expect(fast("a-".repeat(30000) + "a.com")).toBeLessThan(BUDGET_MS);
    expect(fast("x.com/" + "a".repeat(5000) + ".")).toBeLessThan(BUDGET_MS);
  });

  it("stay fast on long runs", () => {
    expect(fast("https://x.test/" + ")".repeat(60000))).toBeLessThan(BUDGET_MS);
    expect(fast("https://x.test/" + "a".repeat(5000) + ".")).toBeLessThan(BUDGET_MS);
    expect(fast("https://a/".repeat(19000))).toBeLessThan(BUDGET_MS);
    // Unclosed emphasis rescans the text to the end, through every URL, once per opener.
    expect(fast("_x https://a/ ".repeat(13500))).toBeLessThan(BUDGET_MS);
    // Four openers per URL make this the slowest input: 7,000 repeats took about 500-750 ms of
    // CPU on an M-series Mac and went past the budget on a CI runner. Rechecking URLs on every
    // rescan is caught by the count in "check each URL once", not by this timing.
    expect(fast("_x *y **z __w https://a/ ".repeat(3500))).toBeLessThan(BUDGET_MS);
    expect(fast(("https://[".repeat(450) + " ").repeat(45))).toBeLessThan(BUDGET_MS);
    expect(fast("https://a[".repeat(19000))).toBeLessThan(BUDGET_MS);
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
    // The first try's clock reads 0 then twice the budget; later tries take no time.
    const reads = [0, 2 * BUDGET_MS];
    expect(fast("stalled once " + "a".repeat(10), () => reads.shift() ?? 0)).toBeLessThan(BUDGET_MS);
  });

  it("still fail the speed check when every parse is slow", () => {
    let clock = 0;
    let reads = 0;
    const slow = () => (reads++, (clock += 2 * BUDGET_MS));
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
