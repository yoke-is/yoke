// Renders parsed Markdown (../markdown) as DOM. Every string goes in as a text
// node; links open in the default browser through the backend, never in this window.
import { call, state } from "../app";
import { connectionsRunning } from "../stopSignal";
import { pageMedia, pageSummary } from "../pageMediaLogic";
import { pagePreview } from "./pagePreview";
import { pageDeployAccess } from "./pageDeploy";
import { roleIn } from "../role";
import { prPill, prText } from "./prPill";
import { prReferences, saysPr } from "../prReferenceLogic";
import { h, type Child } from "../dom";
import { parseMarkdown, type Block, type Inline } from "../markdown";
import { markdownTable } from "./markdownTable";
import { messageImage, type ImageTools } from "./messageImage";
import { codeBlock, codeChip, codeText } from "./codeSnippet";
import { PASTED } from "../pasteLogic";
import { sentPaste } from "./pastedPill";
import { unwrapPills } from "./pillParens";
import { isTaskPill, taskAlone } from "./taskAlone";
import { docLink } from "./docLink";
import { shortAddress } from "../linkLabelLogic";

/** A message's heading, two levels under the `#`s it was written with: the window's own h1 and h2 name the
 *  project and its panels. The shared item page draws them at the same levels. */
export const headingEl = (level: number, children: Child[]): HTMLElement => h(`h${Math.min(level + 2, 6)}` as "h3", { class: "md-heading" }, ...children);

/** Turns a run of plain text into nodes (e.g. bead chips). Links are left alone, and so is code,
 *  but for a task or epic reference alone in backticks, which is a mention of it, not a command. */
export type Decorate = (text: string) => Child[];

/** A button to show after a code block's copy button, or null for none. */
export type CodeAction = (text: string, lang: string | undefined) => HTMLElement | null;

/** `literal` restores source text in links and captions that bypass inline decoration. `agent`:
 *  an agent wrote it, so a bare `#1234` there is taken for a pull request to confirm, in bold
 *  and in list items too, even where nothing says "PR". `folder`: where `text` is itself a document,
 *  its folder with a final slash, which its links to other documents start from. `pills`:
 *  false where no project is behind the text, so a pull request's number or link stays as written.
 *  Parsed blocks can be supplied when the caller keeps them with a source event. */
export function markdown(text: string | readonly Block[], decorate: Decorate = (t) => [t], codeAction?: CodeAction, scope = "", imageTools?: ImageTools, project: string | null = null, literal: (text: string) => string = (t) => t, agent = false, folder = "", pills = true): HTMLElement[] {
  const prose = (xs: Inline[]): string => xs.map(x => x.kind === "text" ? x.text : x.kind === "strong" || x.kind === "em" || x.kind === "del" ? prose(x.children) : "").join(" ");
  const inl = (xs: Inline[]): Child[] => {
    if (!pills) return xs.flatMap(x => inline(x, decorate, project, literal, folder, false, false));
    const context = saysPr(literal(prose(xs)));
    const pr = agent ? (t: string) => prText(t, project, decorate, call, context, true) : (t: string) => prText(t, project, decorate, call, context);
    return unwrapPills(xs.flatMap(x => inline(x, pr, project, literal, folder)), isTaskPill);
  };
  let images = 0;
  let pastes = 0;
  const draw = (b: Block, index: number | string): HTMLElement => {
    if (b.kind === "quote") return h("blockquote", { class: "md-quote" }, ...b.blocks.map((inner, n) => draw(inner, `${index}.${n}`)));
    if (b.kind === "code" && b.lang === PASTED) return sentPaste(b.text, ++pastes, scope);
    if (b.kind === "table") return markdownTable(b, inl);
    if (b.kind === "image") return messageImage(b.src, literal(b.alt), project, imageTools, ++images);
    if (b.kind === "p") return h("p", {}, ...inl(b.inline));
    if (b.kind === "heading") return headingEl(b.level, inl(b.inline));
    if (b.kind === "code" && b.lang === "preview") {
      const page = pageMedia(b);
      const id = project ?? state.selected;
      const guest = roleIn(id) !== "host";
      // The Ship tab names no scope for its note or for the agent's reply under it, and both can hold the same page.
      const place = scope || `${state.selected || "window"}${agent ? ":agent" : ""}`;
      return page ? pagePreview(page, { ...pageDeployAccess(id, guest), scope: `${place}:${index}`, guest, running: () => connectionsRunning(), open: url => call("open_url", { url }), frame: url => call<string>("page_preview_open", { id: id ?? "", url }) }) : h("p", { class: "notice" }, pageSummary(b));
    }
    if (b.kind === "code") return codeBlock(b.text, codeAction?.(b.text, b.lang));
    const items = b.items.map((it) => h("li", {}, ...inl(it)));
    return b.kind === "ul" ? h("ul", {}, ...items) : h("ol", { start: String(b.start) }, ...items);
  };
  const rendered = (typeof text === "string" ? parseMarkdown(text) : text).map((b, index) => draw(b, index));
  const grouped: HTMLElement[] = [];
  for (let i = 0; i < rendered.length;) {
    if (!rendered[i].classList.contains("message-media")) { grouped.push(rendered[i++]); continue; }
    const images: HTMLElement[] = [];
    while (i < rendered.length && rendered[i].classList.contains("message-media")) images.push(rendered[i++]);
    grouped.push(images.length > 1 ? h("div", {class:"image-choices"}, ...images) : images[0]);
  }
  return grouped;
}

function inline(x: Inline, decorate: Decorate, project: string | null, literal: (text: string) => string, folder: string, inLink = false, pills = true): Child[] {
  switch (x.kind) {
    case "text":
      return decorate(x.text);
    case "code":
      // A button inside a link would also open it.
      return [inLink ? codeText(literal(x.text)) : taskAlone(x.text, decorate) ?? codeChip(literal(x.text))];
    case "strong":
    case "em":
    case "del":
      return [h(x.kind, {}, ...unwrapPills(x.children.flatMap((c) => inline(c, decorate, project, literal, folder, inLink, pills)), isTaskPill))];
    case "link": {
      const [only] = x.children;
      const words = x.children.length === 1 && only.kind === "text" ? literal(only.text) : null;
      const short = words !== null && (words === x.href || `https://${words}` === x.href) ? shortAddress(words) : null;
      return [link(x.href, short ? shortWords(short) : x.children.flatMap((c) => inline(c, (t) => [literal(t)], project, literal, folder, true, pills)), project, pills)];
    }
    case "doc": {
      const id = project ?? state.selected ?? "";
      return [docLink(x.path.startsWith("/") ? x.path : folder + x.path, x.children.flatMap((c) => inline(c, (t) => [literal(t)], project, literal, folder, true)), { call, project: id, guest: roleIn(id) !== "host" })];
    }
  }
}

/** The whole address, so a copy of the message has it, with only the short form of it drawn. */
const shortWords = ({ head, shown, tail }: { head: string; shown: string; tail: string }): Child[] =>
  [h("span", { class: "link-unseen" }, head), shown, h("span", { class: "link-unseen" }, tail)];

/** A link that opens `href` (already checked http(s)) in the default browser, never in this window. */
export function link(href: string, children: Child[], project: string | null = null, pills = true): HTMLElement {
  const ref = pills ? prReferences(href) : [];
  if (ref.length === 1 && ref[0].kind === "pr" && ref[0].url === href) {
    return prPill({ ...ref[0], text: children.map(c => typeof c === "string" ? c : c instanceof Node ? c.textContent : "").join("") }, project, call);
  }

  // No href: the webview then has no URL to open in this window (context menu, drag).
  const a = h("a", { role: "link", tabindex: "0", "data-href": href, title: href }, ...children);
  const open = () => void call("open_url", { url: href }).catch((err) => console.error("open link", err));
  a.addEventListener("click", (e) => {
    e.preventDefault();
    open();
  });
  a.addEventListener("keydown", (e) => {
    if (e.key === "Enter") open();
  });
  return a;
}
