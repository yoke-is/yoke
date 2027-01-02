import { describe, expect, it } from "vitest";
import { formatSpans, parseMarkdown, previewWords, type Block, type Inline } from "./markdown";

/** Each span as its kind, its opening marker, its words and its closing marker. */
const show = (s: string) => formatSpans(s).map((f) => [f.kind, s.slice(f.start, f.start + f.open), s.slice(f.start + f.open, f.end - f.close), s.slice(f.end - f.close, f.end)]);

describe("strikethrough", () => {
  const one = (s: string) => (parseMarkdown(s)[0] as { inline: Inline[] }).inline;
  it("is words between two tildes", () => {
    expect(one("a ~~b c~~ d")).toEqual([{ kind: "text", text: "a " }, { kind: "del", children: [{ kind: "text", text: "b c" }] }, { kind: "text", text: " d" }]);
    expect(one("~~a ~5 b~~")).toEqual([{ kind: "del", children: [{ kind: "text", text: "a ~5 b" }] }]);
  });
  it("leaves home folders, spaced, longer and unclosed runs as written", () => {
    for (const s of ["~/a and ~/b", "a ~~ b ~~ c", "x ~~~a~~~ y", "~~open", "\\~~a~~", "`~~a~~`"]) expect(JSON.stringify(one(s)), s).not.toContain('"del"');
  });
});

describe("formatSpans: where a draft will show formatted once sent", () => {
  it("finds inline formats, nested ones too", () => {
    expect(show("a **b *c*** ~~d~~ `e`")).toEqual([["strong", "**", "b *c*", "**"], ["em", "*", "c", "*"], ["del", "~~", "d", "~~"], ["code", "`", "e", "`"]]);
    expect(show("[**a**](https://yoke.is)")).toEqual([["strong", "**", "a", "**"]]);
  });
  it("finds headings and list items with their markers", () => {
    expect(show("## Next ##\n- one\n  12. *two*")).toEqual([["heading", "## ", "Next", " ##"], ["ul", "- ", "one", ""], ["ol", "12. ", "*two*", ""], ["em", "*", "two", "*"]]);
    expect(show("#tag and #5")).toEqual([]);
  });
  it("finds a format that runs on to an item's next line, and not one that would cross items", () => {
    expect(show("- a **b\n  c** d")).toEqual([["ul", "- ", "a **b", ""], ["strong", "**", "b\n  c", "**"]]);
    expect(show("- **a\n- b**").map((x) => x[0])).toEqual(["ul", "ul"]);
    expect(show("**a\n\nb**")).toEqual([]);
    expect(show("**a\nb**")).toEqual([["strong", "**", "a\nb", "**"]]);
  });
  it("finds them inside quotes, at their place in the draft", () => {
    expect(show("say\n> **a** b\n> - c")).toEqual([["strong", "**", "a", "**"], ["ul", "- ", "c", ""]]);
  });
  it("finds fenced blocks whole, and nothing inside them", () => {
    expect(show("x\n```ts\n**a**\n# b\n```\n**c**")).toEqual([["fence", "```ts\n", "**a**\n# b\n", "```"], ["strong", "**", "c", "**"]]);
    expect(show("```\n**a**")).toEqual([["fence", "```\n", "**a**", ""]]);
  });
  it("reads a table cell by cell", () => {
    expect(show("| *a | b* |\n|---|---|\n| **c** | d |\nafter")).toEqual([["table", "", "| *a | b* |\n|---|---|\n| **c** | d |\nafter", ""], ["strong", "**", "c", "**"]]);
  });

  it.each([
    "~~a\n![diagram](data:image/png;base64,iVBORw0KGgo=)\nb~~",
    "~~a\r\n- item\r\nb~~",
  ])("ends a paragraph before an image or CRLF list: %s", (source) => {
    expect(formatSpans(source).filter((s) => s.kind === "del")).toEqual([]);
  });

  it("finds as many of each as the message draws, whatever is typed", () => {
    const bits = ["**", "*", "_", "~~", "~", "`", "a", "b c", " ", "\n", "\n\n", "- ", "1. ", "# ", "> ", "```", "|", "|---|---|", "[x](https://a.is)", "\\", "  "];
    let seed = 7;
    const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    for (let i = 0; i < 6000; i++) {
      const s = Array.from({ length: 1 + next(14) }, () => bits[next(bits.length)]).join("");
      const drawn = { strong: 0, em: 0, del: 0, code: 0, fence: 0, table: 0, ul: 0, ol: 0, heading: 0 };
      const inline = (xs: Inline[]) => xs.forEach((x) => {
        if (x.kind === "strong" || x.kind === "em" || x.kind === "del" || x.kind === "code") drawn[x.kind]++;
        if ("children" in x) inline(x.children);
      });
      const block = (b: Block): void => {
        if (b.kind === "p") inline(b.inline);
        // A heading with no words draws nothing.
        else if (b.kind === "heading") (b.inline.length && drawn.heading++, inline(b.inline));
        else if (b.kind === "quote") b.blocks.forEach(block);
        else if (b.kind === "code") drawn.fence++;
        else if (b.kind === "table") (drawn.table++, [b.header, ...b.rows].flat().forEach(inline));
        else if (b.kind === "ul" || b.kind === "ol") (drawn[b.kind] += b.items.length, b.items.forEach(inline));
      };
      parseMarkdown(s).forEach(block);
      const found = { strong: 0, em: 0, del: 0, code: 0, fence: 0, table: 0, ul: 0, ol: 0, heading: 0 };
      for (const f of formatSpans(s)) {
        expect(f.start + f.open <= f.end - f.close, JSON.stringify([s, f])).toBe(true);
        found[f.kind]++;
      }
      expect(found, JSON.stringify(s)).toEqual(drawn);
    }
  });
});

it("gives a preview the words a message strikes out, without their marks", () => {
  const preview = (text: string) => previewWords(text);
  expect(preview("~~old~~ **new**, ~/a and ~/b, a ~~ b ~~ c")).toBe("old new, ~/a and ~/b, a ~~ b ~~ c");
  expect(preview("~~move ~/a to ~/b~~ and ~~~c~~~")).toBe("move ~/a to ~/b and ~~~c~~~");
  expect(preview("> - **~~old~~** and ~~two *words*~~")).toBe("old and two words");
  expect(preview("Run `a ~~b~~ c`, then ~~stop~~")).toBe("Run a ~~b~~ c, then stop");
});
