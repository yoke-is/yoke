import { safeHref, type Block } from "./markdown";

export interface MediaSource { task: string; message?: string; author?: string }

export interface PageMedia {
  kind: "page";
  id: string;
  src: string;
  alt: string;
  snapshot?: string;
  revision?: string;
  capturedAt?: string;
  source?: MediaSource;
  /** Original dev-server address retained when a built preview replaces it. */
  publishedFrom?: string;
}

/** Page references are explicit preview fences; ordinary links keep their existing behavior. */
export function pageMedia(block: Block): PageMedia | null {
  if (block.kind !== "code" || block.lang !== "preview" || block.text.length > 6 * 1024 * 1024) return null;
  try {
    const data: unknown = JSON.parse(block.text);
    if (!data || typeof data !== "object" || !("url" in data) || typeof data.url !== "string") return null;
    const url = pageUrl(data.url);
    if (!url) return null;
    const field = (key: string, max: number) => key in data && typeof (data as Record<string, unknown>)[key] === "string"
      ? String((data as Record<string, unknown>)[key]).slice(0, max) : undefined;
    const snapshot = field("snapshot", 6 * 1024 * 1024);
    const at = field("capturedAt", 80);
    const from = field("publishedFrom", 4096);
    const publishedFrom = from && pageUrl(from);
    return {
      kind: "page", id: field("id", 200) || url.href, src: url.href, alt: field("title", 300) || url.host,
      ...(snapshot && /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(snapshot) ? { snapshot } : {}),
      ...(field("revision", 80) ? { revision: field("revision", 80) } : {}),
      ...(publishedFrom && hostOnlyPage(publishedFrom.href) ? { publishedFrom: publishedFrom.href } : {}),
      ...(at && Number.isFinite(Date.parse(at)) ? { capturedAt: new Date(at).toISOString() } : {}),
    };
  } catch { return null; }
}

export function pageUrl(text: string): URL | null {
  if (!safeHref(text)) return null;
  const url = new URL(text);
  if (url.username || url.password || /(^|\.)(tauri|ipc|yoke-preview)\.localhost$/i.test(url.hostname.replace(/\.+$/, ""))) return null;
  return url;
}

/** Name suffixes that only resolve on a local or intranet resolver. Kept in step with page_preview.rs. */
const LOCAL_SUFFIXES = [".localhost", ".local", ".lan", ".internal", ".home", ".home.arpa"];

/** A remote window cannot reach the host's loopback, private network or local-name server. */
export function hostOnlyPage(src: string): boolean {
  const host = new URL(src).hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (host.includes(":")) return host === "::1" || host === "::" || host.startsWith("::ffff:") || /^(fc|fd|fe[89ab])/.test(host);
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    return /^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host)
      || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host);
  }
  return !host.includes(".") || LOCAL_SUFFIXES.some((suffix) => host.endsWith(suffix) || host === suffix.slice(1));
}

/** Text-only destinations carry the reference, never an encoded snapshot. */
export function pageSummary(block: Block): string | null {
  if (block.kind !== "code" || block.lang !== "preview") return null;
  const page = pageMedia(block);
  return page ? `${page.alt}: ${page.src}` : "Page preview unavailable";
}

