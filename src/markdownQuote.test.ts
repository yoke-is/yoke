// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { codeRanges, parseMarkdown, quoteRanges } from "./markdown";
import { quoteText } from "./replyLogic";

vi.mock("./app", () => ({ call: vi.fn(async () => null) }));

const words = (s: string) => ({ kind: "p", inline: [{ kind: "text", text: s }] });

describe("quotes in a message", () => {
  it("read one > line as a quote, with the words above and below it as the person's own", () => {
    // As a person wrote one: no blank lines around the quote.
    expect(parseMarkdown("Hello world.\n> I can't approve held messages for you.\nAssuming this is fixed.")).toEqual([
      words("Hello world."),
      { kind: "quote", blocks: [words("I can't approve held messages for you.")] },
      words("Assuming this is fixed."),
    ]);
  });

  it("read a whole quoted message, its blank > lines and lists included, as one quote", () => {
    expect(parseMarkdown("> First paragraph\n> goes on.\n>\n> - one\n> - two\n\nMy answer.")).toEqual([
      { kind: "quote", blocks: [words("First paragraph\ngoes on."), { kind: "ul", items: [[{ kind: "text", text: "one" }], [{ kind: "text", text: "two" }]] }] },
      words("My answer."),
    ]);
  });

  it("take a marker with its space or alone on its line, and quote a quote", () => {
    expect(parseMarkdown("> close\n>\n> > deeper")).toEqual([{ kind: "quote", blocks: [words("close"), { kind: "quote", blocks: [words("deeper")] }] }]);
  });

  it("leave > in code, mid-line, after four spaces and before anything but a space as text", () => {
    expect(parseMarkdown(">= 5 passed")).toEqual([words(">= 5 passed")]);
    expect(parseMarkdown(">>> print(x)")).toEqual([words(">>> print(x)")]);
    expect(parseMarkdown("```\n> not a quote\n```")).toEqual([{ kind: "code", text: "> not a quote" }]);
    expect(parseMarkdown("a > b")).toEqual([words("a > b")]);
    expect(parseMarkdown("    > indented")).toEqual([words("    > indented")]);
  });

  it("show a quoted message's pictures, pasted texts and page previews as what they are, not as this message's own", () => {
    expect(parseMarkdown("> ![the chart](yoke-image:abc.1.2.3)\n> ```preview\n> https://x.test\n> ```")).toEqual([
      { kind: "quote", blocks: [words("Picture: the chart"), { kind: "code", text: "https://x.test" }] },
    ]);
    expect(parseMarkdown("![the chart](yoke-image:abc.1.2.3)")).toEqual([{ kind: "image", alt: "the chart", src: "yoke-image:abc.1.2.3" }]);
  });

  it("stop reading quotes in quotes past eight deep", () => {
    let blocks = parseMarkdown(`${"> ".repeat(12)}deep`);
    let depth = 0;
    while (blocks[0]?.kind === "quote") {
      blocks = blocks[0].blocks;
      depth++;
    }
    expect(depth).toBe(8);
    expect(blocks).toEqual([words("> > > > deep")]);
  });

  it("quote a message that quotes, keeping its quote as > lines", () => {
    expect(quoteText("Above\n> quoted words\nBelow")).toBe("Above\n\n> quoted words\n\nBelow");
  });
});

describe("where a draft's quotes are", () => {
  const show = (s: string) => quoteRanges(s).map((r) => [r.kind, s.slice(r.start, r.end)]);
  it("give each run of > lines once, and each line's marker", () => {
    expect(show("Hello\n> one\n>\n> two\n>three\n> again")).toEqual([
      ["quote", "> one\n>\n> two"],
      ["marker", "> "],
      ["marker", ">"],
      ["marker", "> "],
      ["quote", "> again"],
      ["marker", "> "],
    ]);
  });
  it("find a quote's code as the sent message does, on its words without the markers", () => {
    const code = (s: string) => codeRanges(s).filter((r) => r.kind === "code").map((r) => s.slice(r.start, r.end));
    expect(code("> run `npm test` now")).toEqual(["npm test"]);
    // Across the quote's edge: the quote ends the paragraph, so no code either side.
    expect(code("`foo\n> bar`")).toEqual([]);
    expect(code("> quoted\nthen `ls`")).toEqual(["ls"]);
    // Over two quote lines: one span once sent, drawn around the marker between them.
    expect(code("> `a\n> b`")).toEqual(["a\n", "b"]);
    // A fence in a quote is a code block there, as once sent.
    expect(code("> ```\n> use `x`\n> ```")).toEqual(["use `x`\n"]);
  });
  it("agree with the sent message on which quoted words are code", () => {
    const squeeze = (t: string) => t.replace(/\s/g, "");
    const drawn = (s: string) => squeeze(codeRanges(s).filter((r) => r.kind === "code").map((r) => s.slice(r.start, r.end)).join(""));
    const sent = (blocks: ReturnType<typeof parseMarkdown>): string =>
      blocks.map((b) => (b.kind === "code" ? b.text : b.kind === "quote" ? sent(b.blocks) : b.kind === "p" ? b.inline.map((x) => (x.kind === "code" ? x.text : "")).join("") : "")).join("");
    const cases = ["> `a\n> b`", "`foo\n> bar`", "> ```\n> x\n> ```", "> > `deep`", "> a\n> > `b` c", "   > `x` y", "> one `a`\n>\n> two `b`", "> plain\n`ls`", "> a ` b", `${"> ".repeat(10)}\`x\``];
    for (const s of cases) expect(drawn(s), s).toBe(squeeze(sent(parseMarkdown(s))));
  });
  it("skip > lines in fenced code", () => {
    expect(show("```\n> code\n```\n> real")).toEqual([["quote", "> real"], ["marker", "> "]]);
  });
});

describe("a quote drawn in the chat", () => {
  it("is one blockquote, set apart from the words above and below it", async () => {
    const { markdown } = await import("./components/markdownView");
    const drawn = markdown("Hello world.\n> Quoted **words**\n> in two lines.\nMy reply.");
    expect(drawn.map((el) => el.tagName.toLowerCase())).toEqual(["p", "blockquote", "p"]);
    const quote = drawn[1];
    expect(quote.className).toBe("md-quote");
    expect(quote.querySelectorAll("p")).toHaveLength(1);
    expect(quote.querySelector("strong")?.textContent).toBe("words");
    expect(quote.textContent).toBe("Quoted words\nin two lines.");
    expect(drawn[2].textContent).toBe("My reply.");
  });
});
