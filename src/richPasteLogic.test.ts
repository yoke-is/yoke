import { describe, expect, it } from "vitest";
import { htmlToMarkdown, pastedAt, pastedWords } from "./richPasteLogic";

describe("htmlToMarkdown", () => {
  it.each([
    ["headings, bold labels and code", "<h2>Plan</h2><p><strong>Owner:</strong> Sam runs <code>npm test</code></p>", "## Plan\n\n**Owner:** Sam runs `npm test`"],
    ["a heading that is bold too", "<h1><b>Plan</b></h1>", "# Plan"],
    ["italic and struck words", "<p><em>a</em> <s>b</s> <del>c</del></p>", "*a* ~~b~~ ~~c~~"],
    ["spaces kept outside the markers", "<p>a<b> b </b>c</p>", "a **b** c"],
    ["lists, nested ones too", "<ul><li>one</li><li>two<ul><li>in</li></ul></li></ul><ol start=\"3\"><li><p>three</p></li><li>four</li></ol>", "- one\n- two\n  - in\n\n3. three\n4. four"],
    ["a code block as written", "<pre><code>if (a) {\n    b();\n}\n</code></pre><p>x</p>", "```\nif (a) {\n    b();\n}\n```\n\nx"],
    ["a quote", "<blockquote><p>a</p><p>b</p></blockquote>", "> a\n>\n> b"],
    ["links, but not an address written out", '<p><a href="https://yoke.is/docs">docs</a> <a href="https://yoke.is/">https://yoke.is</a></p>', "[docs](https://yoke.is/docs) https://yoke.is"],
    ["Google Docs, whose bold is a style inside a <b> that isn't", '<b style="font-weight:normal"><p><span style="font-weight:700">Label:</span><span style="font-weight:400"> words</span></p></b>', "**Label:** words"],
    ["line breaks", "<div>a<br>b</div><div>c</div>", "a\nb\n\nc"],
    ["a list's code blocks as written, from a line's start", "<ol><li>Run:<pre>if x:\n  y\n\nz</pre>then</li><li><pre>a</pre></li><li>end</li></ol>", "1. Run:\n```\nif x:\n  y\n\nz\n```\n  then\n```\na\n```\n3. end"],
    ["line breaks that show, as in a chat's messages", '<p style="white-space: pre-wrap;"><strong>Owner:</strong> Sam\n<strong>Due:</strong> Friday</p>', "**Owner:** Sam\n**Due:** Friday"],
    ["line breaks that don't", '<div style="white-space: pre-wrap"><p style="white-space: normal">a\n<b>b</b></p></div>', "a **b**"],
    ["a task list's ticks", '<ul><li><input type="checkbox" checked disabled> a</li><li><input type="checkbox"> b</li></ul>', "- [x] a\n- [ ] b"],
    ["bold across lines, on each", "<b>a<br>b</b>", "**a**\n**b**"],
  ])("%s", (_, html, words) => expect(htmlToMarkdown(html)).toBe(words));

  it("takes no script, style, picture or unsafe address", () => {
    expect(htmlToMarkdown('<style>p{}</style><script>x()</script><p><img src="https://a.is/x.png" alt="pic">a <a href="javascript:x">b</a> <a href="data:text/html,x">c</a></p>')).toBe("a b c");
  });
});

describe("the clipboard's HTML", () => {
  it.each([
    ["the browser's own wrapping", "<html>\r\n<body>\r\n<!--StartFragment--><meta charset='utf-8'><b>a</b><!--EndFragment-->\r\n</body>\r\n</html>", "**a**"],
    ["a page's head and styles", "<!DOCTYPE html><html><head><title>T</title><style>b > i { color: red }</style></head><body><b>a</b></body></html>", "**a**"],
    ["characters written as entities", "<p>a &lt;b&gt; &amp;amp; c&nbsp;d &#8212; &#x2019; &bogus; &#0;</p>", "a <b> &amp; c d — ’ &bogus; &#0;"],
    ["a > inside an attribute", '<p title="a > b"><b data-x=\'"\'>c</b></p>', "**c**"],
    ["a lone <", "<p>1 < 2 and <b>x</b></p>", "1 < 2 and **x**"],
    ["a < that only looks like a tag's", "<p>x <b and <i>y</i></p>", "x <b and *y*"],
    ["tags left open or closed twice", "<p><b>a</p></b></i><p>b", "**a**\n\nb"],
    ["Word's own tags", '<p class=MsoNormal><b>a</b><o:p></o:p></p>', "**a**"],
  ])("%s", (_, html, words) => expect(htmlToMarkdown(html)).toBe(words));

  it("is read in time that grows with its length", () => {
    for (const bad of ["<", "a<", "<a ", "<b>", '<a x="', "<!--", "</b>", "&#", "<script>", "<b style=", "<b aaaa", "<b a   ", "a='"]) {
      const start = process.cpuUsage().user;
      htmlToMarkdown(bad.repeat(Math.ceil(300_000 / bad.length)));
      expect((process.cpuUsage().user - start) / 1000, bad).toBeLessThan(2000);
    }
  });
});

describe("pastedWords", () => {
  const html = "<p><b>Owner:</b> Sam</p>";
  it("is the rich text's Markdown where it says more than the plain words", () => {
    expect(pastedWords("Owner: Sam", html, "", 0)).toBe("**Owner:** Sam");
    expect(pastedWords("Owner: Sam", "<p>Owner: Sam</p>", "", 0)).toBe("Owner: Sam");
    expect(pastedWords("Owner: Sam", "", "", 0)).toBe("Owner: Sam");
  });
  it("is the plain words where the HTML was cut off", () => {
    expect(pastedWords("Owner: Sam and Lee", '<b>Owner:</b> Sam <a href="and Lee', "", 0)).toBe("Owner: Sam and Lee");
    expect(pastedWords("docs then read the guide", '<p><a href="https://example.com/a/very/long/path">docs</a> then <a href="read the guide', "", 0)).toBe("docs then read the guide");
  });
  it("is the plain words where an address in them was cut off", () => {
    expect(pastedWords("Note: see https://example.com/guide", '<b>Note:</b> see <a href="https://example.com/guide', "", 0)).toBe("Note: see https://example.com/guide");
  });
  it("is the rich text's Markdown where the plain words write a link's address out", () => {
    expect(pastedWords("Owner: see docs <https://example.com/guide>", '<p><b>Owner:</b> see <a href="https://example.com/guide">docs</a></p>', "", 0)).toBe("**Owner:** see [docs](https://example.com/guide)");
  });
  it("is the plain words where they are Markdown already", () => {
    expect(pastedWords("## A\n**b**", "<p><b>## A</b></p><p><b>**b**</b></p>", "", 0)).toBe("## A\n**b**");
  });
  it("is the plain words from a code editor, and into code", () => {
    const editor = '<div style="font-family: Menlo, Monaco, monospace; white-space: pre;"><div><span style="font-weight: bold;">const</span> a</div></div>';
    expect(pastedWords("const a", editor, "", 0)).toBe("const a");
    expect(pastedWords("const a", "<pre><b>const</b> a</pre>", "", 0)).toBe("const a");
    expect(pastedWords("Owner: Sam", html, "```\n\n```", 4)).toBe("Owner: Sam");
  });
});

it("pastedAt starts a heading, list, quote or code block on a line of its own", () => {
  expect(pastedAt("## A", "see ", 4, 4)).toBe("\n## A");
  expect(pastedAt("- a", "x", 0, 0)).toBe("- a\n");
  expect(pastedAt("**a**", "see ", 4, 4)).toBe("**a**");
  expect(pastedAt("## A", "one\n", 4, 4)).toBe("## A");
});
