// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { parseMarkdown, quoteRanges } from "./markdown";
import { quoteText } from "./replyLogic";

vi.mock("./app", () => ({ call: vi.fn(async () => null) }));

const words = (s: string) => ({ kind: "p", inline: [{ kind: "text", text: s }] });

describe("quotes in a message", () => {
  it("read one > line as a quote, with the words above and below it as the person's own", () => {
    // As DROdio wrote one: no blank lines around the quote.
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

  it("take the marker with or without its space, and quote a quote", () => {
    expect(parseMarkdown(">close\n> > deeper")).toEqual([{ kind: "quote", blocks: [words("close"), { kind: "quote", blocks: [words("deeper")] }] }]);
  });

  it("leave > in code, mid-line and after four spaces as text", () => {
    expect(parseMarkdown("```\n> not a quote\n```")).toEqual([{ kind: "code", text: "> not a quote" }]);
    expect(parseMarkdown("a > b")).toEqual([words("a > b")]);
    expect(parseMarkdown("    > indented")).toEqual([words("    > indented")]);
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
    expect(show("Hello\n> one\n>two\nafter\n> again")).toEqual([
      ["quote", "> one\n>two"],
      ["marker", "> "],
      ["marker", ">"],
      ["quote", "> again"],
      ["marker", "> "],
    ]);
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
