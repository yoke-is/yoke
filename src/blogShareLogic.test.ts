// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { plainText, richTextHtml, textToParagraphs } from "./blogShareLogic";

const box = (html: string) => {
  const d = document.createElement("div");
  d.innerHTML = html;
  return d;
};

describe("blog post rich text", () => {
  it("keeps the formatting a post uses and drops everything else", () => {
    expect(richTextHtml(box("<div>Hi <b>there</b> <i>you</i></div><ul><li>one</li><li><strong>two</strong></li></ul>")))
      .toBe("<p>Hi <strong>there</strong> <em>you</em></p><ul><li>one</li><li><strong>two</strong></li></ul>");
    expect(richTextHtml(box('<p onclick="x()">a<script>alert(1)</script><span style="color:red">b</span><img src=x onerror=y></p>')))
      .toBe("<p>ab</p>");
    expect(richTextHtml(box("<h2>Title</h2><blockquote>q</blockquote><ol><li>x</li></ol>")))
      .toBe("<h2>Title</h2><blockquote>q</blockquote><ol><li>x</li></ol>");
  });

  it("keeps only web and mail links, and escapes text and addresses", () => {
    expect(richTextHtml(box('<p><a href="https://yoke.is/?a=1&b=&quot;2">site</a> <a href="javascript:alert(1)">bad</a></p>')))
      .toBe('<p><a href="https://yoke.is/?a=1&amp;b=%222">site</a> bad</p>');
    expect(richTextHtml(box("<p>1 &lt; 2 &amp; &lt;b&gt;</p>"))).toBe("<p>1 &lt; 2 &amp; &lt;b&gt;</p>");
  });

  it("keeps the lines of blocks inside blocks, and turns a stray list item into a paragraph", () => {
    expect(richTextHtml(box("<blockquote><p>a</p><p>b</p></blockquote>"))).toBe("<blockquote>a<br>b</blockquote>");
    expect(richTextHtml(box("<blockquote><p>a</p>tail</blockquote>"))).toBe("<blockquote>a<br>tail</blockquote>");
    expect(richTextHtml(box("<blockquote>\n<p>a</p>\n<p>b</p>\n<script>x</script></blockquote>"))).toBe("<blockquote>\na<br>\nb\n</blockquote>");
    expect(richTextHtml(box("<ul><li>x<ul><li>y</li></ul></li></ul><li>z</li>"))).toBe("<ul><li>x<br>y</li></ul><p>z</p>");
  });

  it("wraps loose text in paragraphs and keeps line breaks", () => {
    expect(richTextHtml(box("first<br>second<div>third</div>"))).toBe("<p>first<br>second</p><p>third</p>");
    expect(richTextHtml(box("<p></p><div><br></div>"))).toBe("");
  });

  it("turns a plain caption into paragraphs and a post back into plain text for social posts", () => {
    const seeded = document.createElement("div");
    seeded.append(...textToParagraphs("Hello <you>\n\nNext & last\nline"));
    expect(seeded.innerHTML).toBe("<p>Hello &lt;you&gt;</p><p>Next &amp; last<br>line</p>");
    expect(plainText(box('<p>1 &lt; 2 &amp; "q"</p><blockquote>a<br>b</blockquote>'))).toBe('1 < 2 & "q"\n\na\nb');
    const post = box("<p>Hi <strong>there</strong></p><ul><li>one</li><li>two</li></ul><p>a<br>b</p>");
    expect(plainText(post)).toBe("Hi there\n\n- one\n- two\n\na\nb");
  });
});
