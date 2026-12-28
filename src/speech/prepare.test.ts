// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { markdown } from "../components/markdownView";
import { prepareSpeech, spokenRange, type SpokenParagraph } from "./prepare";

/** A reply element built from HTML, shaped the way chat renders Markdown. */
function reply(html: string): HTMLElement {
  const el = document.createElement("div");
  el.innerHTML = html;
  document.body.replaceChildren(el);
  return el;
}

/** Each spoken word, and the DOM text its range covers. */
function words(p: SpokenParagraph): [string, string | null][] {
  return [...p.text.matchAll(/\S+/g)].map((m) => [m[0], spokenRange(p, m.index, m.index + m[0].length)?.toString() ?? null]);
}

/** Words read straight from the page map back to exactly themselves (trailing separators the
 *  speech text adds, like a list item's period, map to the word without them). */
function expectWordsMapToThemselves(ps: SpokenParagraph[]) {
  for (const p of ps) for (const [word, dom] of words(p)) expect(word.startsWith(dom ?? "\u0000"), `${word} -> ${dom}`).toBe(true);
}

const CODE_BLOCK = `<div class="code-block"><pre><code>npm install\nnpm test</code></pre><button class="code-copy">Copy code</button></div>`;

describe("prepareSpeech", () => {
  it("reads a plain paragraph and maps each word to its text", () => {
    const ps = prepareSpeech(reply("<p>The build passed on the first try.</p>"));
    expect(ps.map((p) => p.text)).toEqual(["The build passed on the first try."]);
    expect(words(ps[0])).toEqual(ps[0].text.split(" ").map((w) => [w, w]));
  });

  it("speaks emphasis without its marks and maps words across element boundaries", () => {
    const el = reply("<p>This is <strong>very</strong> import<em>ant</em>, really.</p>");
    const [p] = prepareSpeech(el);
    expect(p.text).toBe("This is very important, really.");
    expect(words(p)).toEqual([["This", "This"], ["is", "is"], ["very", "very"], ["important,", "important,"], ["really.", "really."]]);
    const very = spokenRange(p, 8, 12)!;
    expect(very.startContainer).toBe(el.querySelector("strong")!.firstChild);
    expect(very.startOffset).toBe(0);
    expect(very.endOffset).toBe(4);
  });

  it("collapses whitespace and still maps words after it", () => {
    const [p] = prepareSpeech(reply("<p>  one\n   two\tthree  </p>"));
    expect(p.text).toBe("one two three");
    expect(words(p)).toEqual([["one", "one"], ["two", "two"], ["three", "three"]]);
  });

  it("screens a whole secret before splitting and preserves provider offsets", () => {
    const fake = "ghp_" + "SYNTHETIC_TOKEN_ONLY_".repeat(3);
    const paragraphs = prepareSpeech(reply(`<p>Before ${fake} and after.</p>`), 24);
    expect(paragraphs.length).toBeGreaterThan(2);
    for (const p of paragraphs) {
      const spoken = p.naturalText ?? p.text;
      expect(spoken).toHaveLength(p.text.length);
      expect(spoken).not.toMatch(/ghp_|SYNTHETIC|TOKEN_ONLY/);
    }
    const last = paragraphs.at(-1)!;
    const after = (last.naturalText ?? last.text).indexOf("after");
    expect(after).toBeGreaterThanOrEqual(0);
    expect(spokenRange(last, after, after + 5)?.toString()).toBe("after");
  });

  it("drops fenced code, says 'code omitted' and maps that phrase to the code", () => {
    const el = reply(`<p>Run this:</p>${CODE_BLOCK}<p>Then restart.</p>`);
    const ps = prepareSpeech(el);
    expect(ps.map((p) => p.text)).toEqual(["Run this:", "Code omitted.", "Then restart."]);
    expect(ps.map((p) => p.text).join(" ")).not.toMatch(/npm|Copy/);
    const r = spokenRange(ps[1], 0, 4)!;
    expect(r.toString()).toBe("npm install\nnpm test");
    expect(spokenRange(ps[1], 5, 12)!.toString()).toBe("npm install\nnpm test");
  });

  it("replaces a bare link with its host and maps that phrase to the whole URL", () => {
    const url = "https://github.com/yoke-is/yoke/pull/12?x=1";
    const el = reply(`<p>See <a data-href="${url}">${url}</a> for details.</p>`);
    const [p] = prepareSpeech(el);
    expect(p.text).toBe("See link to github.com for details.");
    const at = p.text.indexOf("link");
    expect(spokenRange(p, at, at + "link to github.com".length)!.toString()).toBe(url);
    expect(spokenRange(p, p.text.indexOf("github.com"), p.text.indexOf(" for"))!.toString()).toBe(url);
    expect(spokenRange(p, p.text.indexOf("for"), p.text.indexOf("for") + 3)!.toString()).toBe("for");
  });

  it("drops www and keeps trailing punctuation out of a URL in plain text", () => {
    const [p] = prepareSpeech(reply("<p>Docs live at https://www.example.org/docs. Read them.</p>"));
    expect(p.text).toBe("Docs live at link to example.org. Read them.");
    const at = p.text.indexOf("link");
    expect(spokenRange(p, at, at + "link to example.org".length)!.toString()).toBe("https://www.example.org/docs");
  });

  it("reads a labelled link's label", () => {
    const [p] = prepareSpeech(reply(`<p>Open <a data-href="https://yoke.is/pricing">the pricing page</a> now.</p>`));
    expect(p.text).toBe("Open the pricing page now.");
    expectWordsMapToThemselves([p]);
  });

  it("reads a link whose words are an address as its host, with no path or query", () => {
    const cases: [string, string, string][] = [
      ["https://example.com/private?code=1234", "example.com/private?code=1234", "link to example.com"],
      ["https://Example.com/private?code=1234", "HTTPS://Example.com/private?code=1234", "link to example.com"],
      ["https://github.com/yoke-is/yoke/pull/12", "https://github.com/yoke-is/yoke/pull/12", "link to github.com"],
      ["https://www.yoke.is", "www.yoke.is", "link to yoke.is"],
    ];
    for (const [href, shown, spoken] of cases) {
      const [p] = prepareSpeech(reply(`<p>See <a data-href="${href}">${shown}</a> now.</p>`));
      expect(p.text, shown).toBe(`See ${spoken} now.`);
      expect(p.naturalText ?? p.text, shown).not.toContain("code");
      const at = p.text.indexOf("link");
      expect(spokenRange(p, at, at + spoken.length)!.toString()).toBe(shown);
    }
  });

  it("keeps a link's ordinary words, even next to an address", () => {
    const [p] = prepareSpeech(reply(`<p><a data-href="https://yoke.is/docs">the docs at yoke.is</a> and <a data-href="https://yoke.is/v1.2">v1.2</a></p>`));
    expect(p.text).toBe("the docs at yoke.is and v1.2");
  });

  it("keeps a file name that links to its source", () => {
    const [p] = prepareSpeech(reply(`<p>See <a data-href="https://github.com/yoke-is/yoke/blob/main/src/speech/prepare.ts">prepare.ts</a> and <a data-href="https://github.com/yoke-is/yoke#readme">README.md</a>.</p>`));
    expect(p.text).toBe("See prepare.ts and README.md.");
  });

  it("reads a link to a site with an uncommon ending as its host when its words are that address", () => {
    const [p] = prepareSpeech(reply(`<p><a data-href="https://yoke.app/private?code=1">yoke.app/private?code=1</a></p>`));
    expect(p.text).toBe("link to yoke.app");
  });

  it("reads a schemeless address with a path in plain text as its host, but keeps file names", () => {
    const el = reply(`<p>Try <span class="code-chip"><code>example.com/private?code=1234</code></span>, src/speech/prepare.ts, README.md and yoke.is.</p>`);
    const [p] = prepareSpeech(el);
    expect(p.text).toBe("Try link to example.com, src/speech/prepare.ts, README.md and yoke.is.");
    const at = p.text.indexOf("link");
    expect(spokenRange(p, at, at + "link to example.com".length)!.toString()).toBe("example.com/private?code=1234");
  });

  it("reads localhost, an IP address and an address after = as their host, and keeps code references", () => {
    const [p] = prepareSpeech(reply("<p>Open localhost:1420/dev/mock.html?token=abc, 192.168.1.5/admin?key=x and url=example.com/x?code=1. See prepare.ts#L32, README.md#setup and Node.js/Deno.</p>"));
    expect(p.text).toBe("Open link to localhost, link to 192.168.1.5 and url=link to example.com. See prepare.ts#L32, README.md#setup and Node.js/Deno.");
  });

  it("reads a hosting address with a path as its host", () => {
    const [p] = prepareSpeech(reply("<p>Reset at myapp.vercel.app/reset?token=abc, MyApp.Fly.Dev:8080/x, notion.so/page?pvs=4 or x.vercel.app#access_token=abc.</p>"));
    expect(p.text).toBe("Reset at link to myapp.vercel.app, link to myapp.fly.dev, link to notion.so or link to x.vercel.app.");
    const [q] = prepareSpeech(reply("<p>Also x.vercel.app#/reset?token=abc, x.pages.dev/_next/a?key=1, x.pages.dev/@me, notion.so#key=1 and x.vercel.app?a[]=1.</p>"));
    expect(q.text).toBe("Also link to x.vercel.app, link to x.pages.dev, link to x.pages.dev, link to notion.so and link to x.vercel.app.");
  });

  it("keeps Yoke's data folder inside a path as words", () => {
    const text = "It lives in ~/Library/Application Support/is.yoke.app/memory/demo.json.";
    expect(prepareSpeech(reply(`<p>${text}</p>`))[0].text).toBe(text);
  });

  it("keeps file names with a dot or two before a question mark, suffix or anchor", () => {
    const text = "Did it touch prepare.test.ts? (or prepare.test.ts?) Import styles.module.css?inline, vite.config.ts?raw and install.so#L3.";
    const [p] = prepareSpeech(reply(`<p>${text}</p>`));
    expect(p.text).toBe(text);
  });

  it("keeps an apostrophe and a root slash inside an address out of the text sent", () => {
    const el = reply(`<p>See <span class="code-chip"><code>example.com/O'Connor?code=1234</code></span>, 'example.com/x?code=1' and myapp.vercel.app/?code=1234.</p>`);
    const [p] = prepareSpeech(el);
    expect(p.text).toBe("See link to example.com, 'link to example.com' and link to myapp.vercel.app.");
    expect(p.naturalText ?? p.text).not.toContain("1234");
  });

  it("reads link words naming another site than the link opens as 'a link'", () => {
    const [p] = prepareSpeech(reply(`<p><a data-href="https://other.org/x">example.com</a>, <a data-href="https://gist.github.com/x">github.com</a>, <a data-href="mailto:a@b.co">example.com/x</a></p>`));
    expect(p.text).toBe("a link, link to github.com, link to example.com");
    const [q] = prepareSpeech(reply(`<p><a data-href="https://other.org">myapp.vercel.app/?code=1234</a></p>`));
    expect(q.text).toBe("a link");
  });

  it("never reads the part of an address that chat leaves out of its link", () => {
    for (const text of [
      "Reset at example.com/Zoë’s/reset?token=abc now.",
      "Reset at https://example.com/Zoë’s/reset?token=abc now.",
      "Reset at `example.com/teachers’/reset?token=abc` now.",
    ]) {
      const el = reply("");
      el.append(...markdown(text));
      const [p] = prepareSpeech(el);
      expect(p.text, text).toBe("Reset at link to example.com now.");
      expect(p.naturalText ?? p.text, text).not.toContain("token");
    }
  });

  it("reads the words after a link that chat ends at a dash, ellipsis or quote, or at its element's end", () => {
    for (const [text, spoken] of [
      ["See yoke.is—it works.", "See link to yoke.is—it works."],
      ["See yoke.is/docs…then go.", "See link to yoke.is…then go."],
      ["See “yoke.is/docs”now.", "See “link to yoke.is”now."],
    ]) {
      const el = reply("");
      el.append(...markdown(text));
      expect(prepareSpeech(el)[0].text, text).toBe(spoken);
    }
    const [p] = prepareSpeech(reply(`<p><strong><a data-href="https://yoke.is/docs">yoke.is/docs</a></strong>now.</p>`));
    expect(p.text).toBe("link to yoke.isnow.");
  });

  it("reads an address with an apostrophe in its path as its site, leaving a closing quote", () => {
    const [p] = prepareSpeech(reply("<p>Try 'a.com/x', ‘c.com/teachers’/reset?code=1234’ and myapp.vercel.app/#/x.</p>"));
    expect(p.text).toBe("Try 'link to a.com', ‘link to c.com’ and link to myapp.vercel.app.");
    const [q] = prepareSpeech(reply("<p>Reset at example.com/Zoë's/reset?token=abc and example.com/Zoë’s/reset?token=abc now.</p>"));
    expect(q.text).toBe("Reset at link to example.com and link to example.com now.");
    const [r] = prepareSpeech(reply("<p>Reset at example.com/Zoe\u0308's/reset?token=abc now.</p>"));
    expect(r.text).toBe("Reset at link to example.com now.");
  });

  it("reads an uppercase HTTPS address in plain text as its host", () => {
    const [p] = prepareSpeech(reply("<p>Open HTTPS://Example.com/private?code=1234 today.</p>"));
    expect(p.text).toBe("Open link to example.com today.");
  });

  it("reads inline code as text, without its copy button", () => {
    const el = reply(`<p>Run <span class="code-chip"><code>npm test</code><button class="code-copy">Copy</button></span> first.</p>`);
    const [p] = prepareSpeech(el);
    expect(p.text).toBe("Run npm test first.");
    const r = spokenRange(p, 4, 12)!;
    expect(r.toString()).toBe("npm test");
    expect(r.startContainer).toBe(el.querySelector("code")!.firstChild);
  });

  it("skips a picture drawn with elements, like an image's reaction count", () => {
    const ps = prepareSpeech(reply(`<p>Option A</p><div class="message-media"><button>Enlarge</button><span class="image-reactions" role="img" aria-label="1 thumbs up"><svg></svg><span>1</span></span><span class="media-caption">Option A</span></div>`));
    expect(ps.map((p) => p.text)).toEqual(["Option A", "Option A"]);
  });

  it("skips Yoke's note on an image it can't show, and reads the image's caption", () => {
    const ps = prepareSpeech(reply(`<p>Option B</p><div class="message-media"><button class="message-image missing" disabled><img alt="Option B (couldn't load)"></button><span class="media-missing">This image can't be shown.</span><span class="media-caption">Option B: wide header</span></div>`));
    expect(ps.map((p) => p.text)).toEqual(["Option B", "Option B: wide header"]);
  });

  it("reads list items as separate sentences, each word mapped to its item", () => {
    const el = reply("<p>Shopping:</p><ul><li>Milk</li><li>Eggs and <strong>bread</strong></li><li>Done!</li></ul><ol start=\"3\"><li>Third</li></ol>");
    const ps = prepareSpeech(el);
    expect(ps.map((p) => p.text)).toEqual(["Shopping:", "Milk. Eggs and bread. Done!", "Third"]);
    expectWordsMapToThemselves(ps);
    const milk = spokenRange(ps[1], 0, 4)!;
    expect(milk.startContainer).toBe(el.querySelector("li")!.firstChild);
    // The period added between items maps to nothing on the page, so a range over it is empty.
    expect(spokenRange(ps[1], 4, 5)).toBeNull();
  });

  it("reads table cells in order", () => {
    const el = reply(`<div class="markdown-table"><table><thead><tr><th>Name</th><th>Size</th></tr></thead><tbody><tr><td>app</td><td>12 MB</td></tr></tbody></table></div>`);
    const ps = prepareSpeech(el);
    expect(ps.map((p) => p.text)).toEqual(["Name, Size. app, 12 MB"]);
    expectWordsMapToThemselves(ps);
  });

  it("keeps emoji, counts in UTF-16 units and maps words after them", () => {
    const el = reply("<p>Shipped 🚀 and merged 👩‍💻 today.</p>");
    const [p] = prepareSpeech(el);
    expect(p.text).toBe("Shipped 🚀 and merged 👩‍💻 today.");
    expect(words(p)).toEqual(p.text.split(" ").map((w) => [w, w]));
    const today = p.text.indexOf("today");
    const r = spokenRange(p, today, today + 5)!;
    expect(r.startOffset).toBe(el.textContent!.indexOf("today"));
  });

  it("skips images, hidden marks and buttons, but reads a task pill's id", () => {
    const el = reply(`<p>Fixed <span class="chip" data-bead-id="yoke-12"><button class="pill-open"><svg><text>dot</text></svg><span class="pill-id">yoke-12</span></button> <span class="pill-badges" aria-hidden="true">P1</span></span> today.</p><button class="message-image"><img alt="screenshot"></button>`);
    const ps = prepareSpeech(el);
    expect(ps.map((p) => p.text)).toEqual(["Fixed yoke-12 today."]);
    expectWordsMapToThemselves(ps);
  });

  it("splits a long paragraph at sentence ends into parts of at most 800 characters", () => {
    const sentences = Array.from({ length: 40 }, (_, i) => `Sentence number ${i + 1} says a little more than before, to fill space.`);
    const el = reply(`<p>${sentences.join(" ")}</p>`);
    const ps = prepareSpeech(el);
    expect(ps.length).toBeGreaterThan(2);
    for (const p of ps) {
      expect(p.text.length).toBeLessThanOrEqual(800);
      expect(p.text).toMatch(/^Sentence .*space\.$/);
    }
    expect(ps.map((p) => p.text).join(" ")).toBe(sentences.join(" "));
    // Offsets in a later part still point at the right place in the one text node.
    const last = ps[ps.length - 1];
    const at = last.text.lastIndexOf("40");
    const r = spokenRange(last, at, at + 2)!;
    expect(r.toString()).toBe("40");
    expect(r.startOffset).toBe(el.textContent!.lastIndexOf("40"));
    expectWordsMapToThemselves(ps);
  });

  it("honours a smaller limit and splits at a space when no sentence ends in reach", () => {
    const text = Array.from({ length: 60 }, (_, i) => `word${i}`).join(" ");
    const ps = prepareSpeech(reply(`<p>${text}</p>`), 100);
    for (const p of ps) {
      expect(p.text.length).toBeLessThanOrEqual(100);
      expect(p.text).toMatch(/^word\d+( word\d+)*$/);
    }
    expect(ps.map((p) => p.text).join(" ")).toBe(text);
    expectWordsMapToThemselves(ps);
  });

  it("never cuts an emoji in half when it has to cut inside a word", () => {
    const ps = prepareSpeech(reply(`<p>${"😀".repeat(30)}</p>`), 9);
    for (const p of ps) {
      expect(p.text.length).toBeLessThanOrEqual(9);
      expect(p.text).toMatch(/^(😀)+$/u);
    }
    expect(ps.map((p) => p.text).join("")).toBe("😀".repeat(30));
  });

  it("returns nothing for an empty reply", () => {
    expect(prepareSpeech(reply("<p>  </p>"))).toEqual([]);
  });
});
