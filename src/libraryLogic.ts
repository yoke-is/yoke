// What the Library view decides, apart from the DOM.


export type LibraryKind = "file" | "text" | "url" | "audio";

/** One item as the core lists it. */
export interface LibraryItem {
  id: string;
  kind: LibraryKind;
  title: string;
  /** The content's media type; empty for a link. */
  mime: string;
  size: number;
  /** The start of a text item, or the link's address. */
  excerpt: string;
  url?: string;
  /** The content's file name in the project's Library folder; absent for a link. */
  file?: string;
  /** The host's Mac hands this file to its default app; the rest can only be downloaded. */
  opens?: boolean;
  /** Recorded on this Mac and never changed over the room. Older items may omit it. */
  host_added?: boolean;
  /** From the host to a Team lead: no Owner or the host added it, so the lead may change it. */
  lead_edit?: boolean;
  /** The task or epic it was added on, by its tracker id. */
  card?: string;
  /** The id of the item it follows up. It stays when that item is removed. */
  follows?: string;
  /** The labels people gave it; those Yoke gives by itself come from `autoLabels`. */
  labels?: string[];
  /** A picture of a sketch drawn in Yoke. Older items may omit it. */
  sketch?: boolean;
  /** A sketch kept as a draft. The host's Mac only. */
  draft?: boolean;
  /** The file on the host's Mac it is a copy of, when that was attached to a message. The host's Mac only. */
  copied_from?: string;
  /** A message carries it: one the host sent, or one still in the message box. The host's Mac only. */
  attached?: boolean;
  added_by: string;
  added_at: number;
}

export type EditVersion = Pick<Partial<LibraryItem>, "title" | "file" | "labels">;
export type UndoEdit = { before: EditVersion; expected: EditVersion };

export type Density = "compact" | "normal" | "expanded";
export const DENSITIES: { key: Density; label: string }[] = [
  { key: "compact", label: "Compact" },
  { key: "normal", label: "Normal" },
  { key: "expanded", label: "Expanded" },
];

/** The largest item the core keeps; checked here too so a huge file is never read into memory. */
export const MAX_BYTES = 25 * 1024 * 1024;

export const MEMORY_MAX_CHARS = 8_000;
const MEMORY_MAX_BYTES = MEMORY_MAX_CHARS * 4;

/** A plain-text file can use up to four UTF-8 bytes per character. */
export function isMemoryTextFile(name: string, size: number): boolean {
  return size > 0 && size <= MEMORY_MAX_BYTES && /\.(txt|md)$/i.test(name);
}

export function isMemoryPdfFile(name: string, size: number): boolean {
  return size > 0 && size <= MAX_BYTES && /\.pdf$/i.test(name);
}

export function isMemoryFile(name: string, size: number): boolean {
  return isMemoryTextFile(name, size) || isMemoryPdfFile(name, size);
}

/** The saved name records the type, even if someone edits the Library title. */
export function isMemorySource(item: Pick<LibraryItem, "kind" | "file" | "size">): boolean {
  if (!item.file) return false;
  return item.kind === "text" ? item.size > 0 && item.size <= MEMORY_MAX_BYTES
    : item.kind === "file" && isMemoryFile(item.file, item.size);
}

export function isMemoryText(text: string): boolean {
  return !!text.trim() && [...text].length <= MEMORY_MAX_CHARS && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(text);
}

export function readDensity(saved: string | null): Density {
  return DENSITIES.some((d) => d.key === saved) ? (saved as Density) : "normal";
}

/** What `i` is linked to: the item it follows up (null once that one is out of the Library), and the
 *  items that follow it up, oldest first. */
export function threadOf(items: readonly LibraryItem[], i: LibraryItem): { earlier?: LibraryItem | null; later: LibraryItem[] } {
  return {
    ...(i.follows ? { earlier: items.find((x) => x.id === i.follows) ?? null } : {}),
    later: items.filter((x) => x.follows === i.id).sort((a, b) => a.added_at - b.added_at),
  };
}

/** The same label, however it is cased. */
export const sameLabel = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The labels Yoke gives an item by itself, from what it is and whether a message carries it. A
 *  sketch is a picture too; a draft that is attached is a draft no more. */
export function autoLabels(i: LibraryItem): string[] {
  const image = i.kind === "file" && (i.mime.startsWith("image/") || localThumbnailKind(i) === "image");
  // Before sketches were marked, a sent one was kept under this title.
  const sketch = i.sketch || (image && i.title === "Sketch");
  const html = i.kind === "file" && (i.mime === "text/html" || /\.html?$/i.test(i.file ?? ""));
  return [sketch ? "Sketch" : null, image ? "Image" : null, html ? "HTML" : null, i.attached ? "Attached" : i.draft ? "Draft" : null].filter((l) => l !== null);
}

/** All of an item's labels, Yoke's first. One a person gave that Yoke gives too shows once. */
export function labelsOf(i: LibraryItem): string[] {
  const auto = autoLabels(i);
  return [...auto, ...(i.labels ?? []).filter((l) => !auto.some((a) => sameLabel(a, l)))];
}

export interface LabelCount {
  name: string;
  count: number;
  /** The items a person gave it to: what a rename or a removal changes. */
  given: LibraryItem[];
}

/** Every label in use, Yoke's own first, then by name. */
export function labelCounts(items: readonly LibraryItem[]): LabelCount[] {
  const all = new Map<string, LabelCount & { auto: boolean }>();
  for (const i of items) {
    const auto = autoLabels(i);
    for (const name of labelsOf(i)) {
      const key = name.toLowerCase();
      const at = all.get(key) ?? { name, count: 0, given: [], auto: false };
      at.count++;
      if (auto.includes(name)) Object.assign(at, { name, auto: true });
      if (i.labels?.some((l) => sameLabel(l, name))) at.given.push(i);
      all.set(key, at);
    }
  }
  return [...all.values()].sort((a, b) => Number(b.auto) - Number(a.auto) || a.name.localeCompare(b.name)).map(({ auto: _, ...l }) => l);
}

/** The items that have every label in `chosen`. */
export function withLabels(items: LibraryItem[], chosen: readonly string[]): LibraryItem[] {
  return items.filter((i) => {
    const has = labelsOf(i);
    return chosen.every((c) => has.some((l) => sameLabel(l, c)));
  });
}

/** `chosen` with `label` added, or taken out if it was there. */
export function toggled(chosen: readonly string[], label: string): string[] {
  const rest = chosen.filter((l) => !sameLabel(l, label));
  return rest.length < chosen.length ? rest : [...chosen, label];
}

/** The labels in what someone typed, separated by commas: one of each, spelled as in `known`. */
export function typedLabels(text: string, known: readonly string[]): string[] {
  const out: string[] = [];
  for (const l of text.split(",").map((t) => t.trim()).filter(Boolean)) {
    if (!out.some((o) => sameLabel(o, l))) out.push(known.find((k) => sameLabel(k, l)) ?? l);
  }
  return out;
}

/** An item's labels with `from` renamed to `to`, or taken off. */
export function relabelled(labels: readonly string[], from: string, to: string | null): string[] {
  return typedLabels(labels.map((l) => (sameLabel(l, from) ? to ?? "" : l)).join(","), []);
}

/** The items renaming `l` to `to` (or taking it off) would change, each with the labels it would have. */
export function toRelabel(l: LabelCount, to: string | null): { item: LibraryItem; labels: string[] }[] {
  return l.given.map((item) => ({ item, labels: relabelled(item.labels ?? [], l.name, to) })).filter(({ item, labels }) => labels.join() !== (item.labels ?? []).join());
}

/** Items whose title, text, address, labels or card contains every word of `query`, case ignored. A card
 *  is found by its id and by `cardName`, the name its pill shows (task-… or epic-…). */
export function matching(items: LibraryItem[], query: string, cardName: (id: string) => string): LibraryItem[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return items;
  return items.filter((i) => {
    const card = i.card ? `${i.card}\n${cardName(i.card)}` : "";
    const hay = `${i.title}\n${i.excerpt}\n${i.url ?? ""}\n${labelsOf(i).join("\n")}\n${card}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

export type Preview = "image" | "audio" | "video" | "pdf" | "text" | "link" | "none";

/** How the Expanded view shows an item's content. */
export function previewOf(i: LibraryItem): Preview {
  if (i.kind === "url") return "link";
  if (i.kind === "text") return "text";
  if (i.kind === "audio" || i.mime.startsWith("audio/")) return "audio";
  if (/^image\/(png|jpeg|gif|webp|avif|bmp)$/.test(i.mime)) return "image";
  if (i.mime.startsWith("video/")) return "video";
  if (i.mime === "application/pdf") return "pdf";
  if (i.mime.startsWith("text/") || i.mime === "application/json") return "text";
  return "none";
}

/** Whether Expanded reads the item's saved content to show it. */
export function loadsContent(i: LibraryItem): boolean {
  const p = previewOf(i);
  return p !== "link" && p !== "none" && p !== "pdf" && (p !== "text" || i.kind !== "text" || i.excerpt.length < i.size);
}

/** What macOS can thumbnail locally. A stored suffix fills in a missing or generic MIME type. */
export function localThumbnailKind(i: LibraryItem): "pdf" | "image" | null {
  if (i.kind !== "file" || !i.file) return null;
  if (i.mime === "application/pdf") return "pdf";
  if (/^image\/(?:avif|bmp|gif|hei[cf]|jpe?g|png|tiff?|webp|x-ms-bmp)$/.test(i.mime)) return "image";
  if (i.mime && i.mime !== "application/octet-stream") return null;
  if (/\.pdf$/i.test(i.file)) return "pdf";
  return /\.(?:avif|bmp|gif|hei[cf]|jpe?g|png|tiff?|webp)$/i.test(i.file) ? "image" : null;
}

export function sizeLabel(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** Whether it is a document in Markdown, such as a framework an agent wrote, drawn as one. A file
 *  larger than an agent's can be (`MAX_DOCUMENT` in src-tauri/src/chat/artifact.rs) would hold up the
 *  window, so it stays plain text, cut short. */
export const isDocument = (i: LibraryItem) => i.kind === "file" && i.mime === "text/markdown" && i.size <= 256 * 1024;

/** A document's first words as plain text, one line each, without its Markdown marks. */
export function openingWords(excerpt: string): string {
  const plain = (line: string) => line.replace(/^\s*(?:#{1,6}\s+|>\s?|[-*+]\s+)/, "").replace(/\*+|__|`/g, "").trim();
  return excerpt.split("\n").filter((line) => !/^\s*```/.test(line)).map(plain).filter(Boolean).join("\n");
}

/** What the item is, in a word or two: "PDF", "Pasted text", "Link", "Voice recording". */
export function kindWord(i: LibraryItem): string {
  if (i.kind === "url") return "Link";
  if (i.kind === "text") return "Pasted text";
  if (i.kind === "audio") return "Voice recording";
  const ext = /\.([a-z0-9]{1,8})$/i.exec(i.title)?.[1];
  return ext ? ext.toUpperCase() : "File";
}

/** A web address from what someone typed: a bare domain gets https://; anything else that
 *  isn't http(s) is refused (null). */
export function webAddress(typed: string): string | null {
  const t = typed.trim();
  if (!t || /\s/.test(t)) return null;
  // `localhost:3000` is a host and port, not a scheme; a local one is plain http.
  const hostPort = /^(?:localhost|[a-z0-9-]+(?:\.[a-z0-9-]+)+):\d+(?:[/?#]|$)/i.test(t);
  const typedScheme = /^[a-z][a-z0-9+.-]*:/i.test(t) && !hostPort;
  const withScheme = typedScheme ? t : hostPort || /^[^/]+\.[a-z]{2,}(?:[/:?#]|$)/i.test(t) ? `https://${t}` : null;
  if (!withScheme) return null;
  try {
    const u = new URL(withScheme);
    // A name and password before the host hide where the link really goes.
    if (!(u.protocol === "https:" || u.protocol === "http:") || !u.hostname || u.username || u.password) return null;
    const local = /^(?:localhost|(?:[a-z0-9-]+\.)+local|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+)$/i.test(u.hostname);
    return !typedScheme && local ? `http://${t}` : withScheme;
  } catch {
    return null;
  }
}

/** How long a removed item's file is kept, so Undo can bring it back (the core's KEEP_REMOVED_MS). */
export const KEEP_REMOVED_MS = 24 * 60 * 60 * 1000;

/** An item taken out of the Library, and when. */
export interface Removal {
  item: LibraryItem;
  at: number;
}

/** The removals Undo can still bring back, oldest first: each within the day its file is kept.
 *  Undo brings back the last, then the one before it. */
export function undoable(removals: readonly Removal[], now: number): Removal[] {
  return removals.filter((r) => now - r.at < KEEP_REMOVED_MS);
}

/** After a failed Undo of `id`: it goes behind the others, so Undo reaches them first and tries it last. */
export function setAside(removals: readonly Removal[], id: string): Removal[] {
  const failed = removals.filter((r) => r.item.id === id);
  return [...failed, ...removals.filter((r) => r.item.id !== id)];
}

/** mm:ss for a recording's length. */
export function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** The recording's title: when it was made, in the person's own clock. */
export function recordingTitle(at: Date): string {
  return `Voice recording, ${at.toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}`;
}

/** What someone may do in a project's Library: the host everything; a guest as their role
 *  allows: Owners add, edit and remove; Team leads add, and change what `mayChange` says;
 *  Collaborators only add; Viewers only look.
 *  The host's app checks the role again on every guest add, edit and removal. */
export function libraryRights(role: string, access: string | null | undefined): { add: boolean; edit: boolean; remove: boolean } {
  if (role === "host" || access === "owner") return { add: true, edit: true, remove: true };
  return { add: access === "lead" || access === "collaborator", edit: false, remove: false };
}

/** Whether someone may edit and remove `item`: whoever may change every item, and a Team lead
 *  the items the host marked for them, which no Owner or the host added. */
export function mayChange(role: string, access: string | null | undefined, item: Pick<LibraryItem, "lead_edit">): boolean {
  return libraryRights(role, access).edit || (role !== "host" && access === "lead" && !!item.lead_edit);
}

/** The item that takes keyboard focus once `removed` leaves the list as shown: the next one, or
 *  the one before when it was last; null when it was the only one (or isn't shown). */
export function focusAfterRemove(shown: string[], removed: string): string | null {
  const at = shown.indexOf(removed);
  if (at < 0) return null;
  return shown[at + 1] ?? shown[at - 1] ?? null;
}

/** A title for a message kept in the Library: its first line of words, without Markdown's
 *  heading, quote or list marks, at most 80 characters. */
export function replyTitle(text: string, fallback = "Agent reply"): string {
  const line =
    text
      .split("\n")
      // A code fence or a rule isn't words.
      .filter((l) => !/^\s*(```|~~~)/.test(l) && !/^\s*([-*_])(\s*\1){2,}\s*$/.test(l))
      .map((l) => l.replace(/^\s*(?:#{1,6}\s|>\s?|[-*+]\s|\d+\.\s)*/, "").replace(/(\*+)(\S(?:.*?\S)?)\1/g, "$2").replace(/`/g, "").trim())
      .find((l) => l) ?? "";
  if (!line) return fallback;
  const chars = [...line];
  return chars.length > 80 ? `${chars.slice(0, 79).join("").trimEnd()}…` : line;
}

/** Where the editor's read of a text item's words stands. */
export type WordsRead = "loading" | { saved: string } | { failed: string };

/** What the editor decides from: the item it edits, which read it waits for, and what came back. */
export interface EditState {
  id: string;
  /** The read started when this editor opened; a text item only. */
  read?: number;
  words?: WordsRead;
  saving: boolean;
}

/** Whether read `read` of item `id` still answers the open editor: not closed, reopened or answered. */
export function readAnswers(e: EditState | undefined, id: string, read: number): boolean {
  return !!e && e.id === id && e.read === read && e.words === "loading";
}

/** Whether Save can be pressed: never while saving, and for a text item only once its words are read. */
export function canSaveEdit(e: EditState): boolean {
  if (e.saving) return false;
  if (e.read === undefined) return true;
  return typeof e.words === "object" && "saved" in e.words;
}

/** A change this window made to the list: an item put in (added or changed) or one gone.
 *  `turn` is the list read last started when the host confirmed it. */
export type LocalChange = { turn: number; put?: LibraryItem; gone?: string };

/** `items` with one change made: a put replaces the item with its id, or goes first. */
export function applyChange(items: LibraryItem[], c: Omit<LocalChange, "turn">): LibraryItem[] {
  if (c.gone) return items.filter((i) => i.id !== c.gone);
  const put = c.put;
  if (!put) return items;
  return items.some((i) => i.id === put.id) ? items.map((i) => (i.id === put.id ? put : i)) : [put, ...items];
}

/** A list from read `turn`, with the changes confirmed after that read started made on top,
 *  and the changes it already holds dropped. */
export function withLocalChanges(list: LibraryItem[], changes: readonly LocalChange[], turn: number): { items: LibraryItem[]; pending: LocalChange[] } {
  const pending = changes.filter((c) => c.turn >= turn);
  return { items: pending.reduce(applyChange, list), pending };
}

/** The items added on card `id`, newest first, as the card lists them. */
export function cardItems(items: readonly LibraryItem[], id: string): LibraryItem[] {
  return items.filter((i) => i.card === id).sort((a, b) => b.added_at - a.added_at);
}
