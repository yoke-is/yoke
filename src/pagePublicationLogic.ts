import { parseMarkdown } from "./markdown";
import { hostOnlyPage, pageMedia, type PageMedia } from "./pageMediaLogic";
import { readOnce } from "./readOnce";
import type { ChatEvent } from "./thread";

/** The slash reserves a namespace that ordinary outbox file names cannot occupy. Older
 * clients still render these as normal preview posts, without a new wire event type. */
export function publishedPages(events: ChatEvent[]): PageMedia[] {
  return events.flatMap(event => event.type === "posted" && typeof event.file === "string" && event.file.startsWith("yoke-preview/")
    ? readOnce(event, event.text, "publishes", text => parseMarkdown(text).flatMap(block => {
      const page = pageMedia(block);
      const url = page && new URL(page.src);
      return page?.publishedFrom && url?.protocol === "https:" && !url.search && !url.hash && !hostOnlyPage(page.src) ? [page] : [];
    })) : []);
}

export function publishedPage(page: PageMedia, publications: PageMedia[]): PageMedia {
  const original = page.publishedFrom ?? page.src;
  const match = publications.slice().reverse().find(p => p.id === page.id && p.publishedFrom === original && (p.revision ?? "") === (page.revision ?? ""));
  if (!match || (page.src === match.src && page.publishedFrom === original)) return page;
  return { ...page, src: match.src, publishedFrom: original, snapshot: undefined, capturedAt: undefined };
}

/** Whether a text has a preview fence at all, which `withPublishedPages` may change. */
export const holdsPage = (text: string) => /^\s*(?:`{3,}|~{3,})\s*preview(?![^\s`])/m.test(text);

/** Change only actual preview fences, leaving ordinary links, examples and stored events
 * untouched. This also changes the turn's rendering key when a shared URL first arrives. */
export function withPublishedPages(text: string, publications: PageMedia[]): string {
  if (!publications.length) return text;
  const lines = text.split("\n"), out: string[] = [];
  let changed = false;
  for (let i = 0; i < lines.length; i++) {
    const fence = /^\s*(`{3,}|~{3,})\s*([^\s`]*)/.exec(lines[i]);
    if (!fence) { out.push(lines[i]); continue; }
    const start = i; out.push(lines[i]);
    while (++i < lines.length && !lines[i].trim().startsWith(fence[1])) { /* skip this fence */ }
    const body = lines.slice(start + 1, i);
    const page = pageMedia({ kind: "code", lang: fence[2], text: body.join("\n") });
    const next = page && publishedPage(page, publications);
    if (page && next !== page) {
      changed = true;
      const data = JSON.parse(body.join("\n"));
      delete data.snapshot; delete data.capturedAt;
      out.push(JSON.stringify({ ...data, id: page.id, url: next!.src, publishedFrom: next!.publishedFrom }));
    } else out.push(...body);
    if (i < lines.length) out.push(lines[i]);
  }
  return changed ? out.join("\n") : text;
}
