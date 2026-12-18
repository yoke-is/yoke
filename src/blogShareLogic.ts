// A blog post's words: the rich-text editor's contents as the small HTML a blog draft takes,
// and as the plain text social posts get.

const INLINE: Record<string, string> = { B: "strong", STRONG: "strong", I: "em", EM: "em", BR: "br" };
const BLOCK: Record<string, string> = { P: "p", DIV: "p", H2: "h2", H3: "h3", BLOCKQUOTE: "blockquote", UL: "ul", OL: "ol", LI: "li" };
const DROP = new Set(["SCRIPT", "STYLE", "IMG", "IFRAME", "OBJECT", "SVG", "TEMPLATE"]);

const escapeText = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function safeHref(href: string | null): string | null {
  if (!href) return null;
  try {
    const u = new URL(href);
    return ["http:", "https:", "mailto:"].includes(u.protocol) ? u.href.replace(/&/g, "&amp;").replace(/"/g, "%22") : null;
  } catch {
    return null;
  }
}

/** Whether anything after `node`, among its siblings, will show as words. */
function hasWordsAfter(node: Node): boolean {
  for (let n = node.nextSibling; n; n = n.nextSibling) {
    if (n instanceof Element ? !DROP.has(n.tagName) && n.textContent?.trim() : n.nodeType === Node.TEXT_NODE && n.textContent?.trim()) return true;
  }
  return false;
}

/** The inline HTML for `node`'s children: formatting kept, anything else unwrapped. */
function inline(node: Node): string {
  let out = "";
  for (const c of node.childNodes) {
    if (c.nodeType === Node.TEXT_NODE) out += escapeText(c.textContent ?? "");
    if (!(c instanceof Element) || DROP.has(c.tagName)) continue;
    // A block inside a block (a quote's paragraphs, a list in a list item) starts a new line.
    const block = !!BLOCK[c.tagName];
    if (block && out.trim() && !/<br>\s*$/.test(out)) out += "<br>";
    const tag = INLINE[c.tagName];
    if (tag === "br") out += "<br>";
    else if (tag) {
      const inner = inline(c);
      if (inner) out += `<${tag}>${inner}</${tag}>`;
    } else if (c.tagName === "A") {
      const href = safeHref(c.getAttribute("href"));
      const inner = inline(c);
      out += href && inner ? `<a href="${href}">${inner}</a>` : inner;
    } else out += inline(c);
    if (block && hasWordsAfter(c)) out += "<br>";
  }
  return out;
}

const empty = (html: string) => !html.replace(/<br>/g, "").trim();

/** The editor's contents as the HTML a blog draft takes. */
export function richTextHtml(root: Node): string {
  let out = "";
  let loose = "";
  const flush = () => {
    if (!empty(loose)) out += `<p>${loose.replace(/(<br>)+$/, "")}</p>`;
    loose = "";
  };
  for (const c of root.childNodes) {
    // A list item outside a list is a paragraph.
    const tag = c instanceof Element ? (c.tagName === "LI" ? "p" : BLOCK[c.tagName]) : undefined;
    if (!tag || !(c instanceof Element)) {
      const one = document.createElement("span");
      one.append(c.cloneNode(true));
      loose += inline(one);
      continue;
    }
    flush();
    if (tag === "ul" || tag === "ol") {
      const items = [...c.children].filter((li) => li.tagName === "LI").map((li) => inline(li)).filter((i) => !empty(i));
      if (items.length) out += `<${tag}>${items.map((i) => `<li>${i}</li>`).join("")}</${tag}>`;
    } else {
      const inner = inline(c).replace(/(<br>)+$/, "");
      if (!empty(inner)) out += `<${tag}>${inner}</${tag}>`;
    }
  }
  flush();
  return out;
}

/** A plain caption as paragraphs, built as elements: a blank line starts a new one. */
export function textToParagraphs(text: string): HTMLParagraphElement[] {
  return text
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => {
      const para = document.createElement("p");
      p.split("\n").forEach((line, i) => {
        if (i) para.append(document.createElement("br"));
        para.append(line);
      });
      return para;
    });
}

const unescape = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&");

/** The editor's contents as plain text, for posts that take no formatting. Read from
 *  `richTextHtml`'s output, whose few tags are known, so no markup is parsed again. */
export function plainText(root: Node): string {
  const html = richTextHtml(root);
  const blocks = html.match(/<(p|h2|h3|blockquote|ul|ol)>[\s\S]*?<\/\1>/g) ?? [];
  const words = (s: string) => unescape(s.replace(/<br>/g, "\n").replace(/<[^>]+>/g, ""));
  return blocks
    .map((b) => (/^<[uo]l>/.test(b) ? (b.match(/<li>[\s\S]*?<\/li>/g) ?? []).map((li) => `- ${words(li)}`).join("\n") : words(b)))
    .join("\n\n");
}
