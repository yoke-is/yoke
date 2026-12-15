// References to Library items in message and memory text, apart from the DOM. An item is
// written `lib-<id>`, its id being the 26-character ULID the core gave it when it was added.

const ULID = "[0-9A-HJKMNP-TV-Z]{26}";
const REF = new RegExp(`(?<![\\w-])lib-(${ULID})(?![\\w-])`, "g");

/** How text names the Library item `id`. */
export function libraryRef(id: string): string {
  return `lib-${id}`;
}

/** `text` cut into plain runs and Library references, in order; `item` is the referenced id. */
export function splitLibraryRefs(text: string): { text: string; item?: string }[] {
  const out: { text: string; item?: string }[] = [];
  let last = 0;
  for (const m of text.matchAll(REF)) {
    if (m.index > last) out.push({ text: text.slice(last, m.index) });
    out.push({ text: m[0], item: m[1] });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push({ text: text.slice(last) });
  return out;
}

/** The distinct items `text` refers to, in the order they first appear. */
export function libraryRefsIn(text: string): string[] {
  return [...new Set(splitLibraryRefs(text).flatMap((r) => (r.item ? [r.item] : [])))];
}

/** `draft` with `ref` added after it, on the same line, with one space between. */
export function withLibraryRef(draft: string, ref: string): string {
  const before = draft.replace(/[ \t]+$/, "");
  return before ? `${before}${/\n$/.test(before) ? "" : " "}${ref} ` : `${ref} `;
}

/** What a reference's pill can say about its item, from what the Library list holds. */
export type RefState<T> =
  | { kind: "found"; item: T }
  /** The list is being read. */
  | { kind: "loading" }
  /** The list couldn't be read: the item may well be there. */
  | { kind: "unknown" }
  /** Missing from a list read before it could have been added: wait for one read since, and
   *  start it when `read` is true. */
  | { kind: "recheck"; read: boolean }
  | { kind: "removed" };

/** A project's list reads, numbered as they start: how many started, the number of the newest
 *  whose list is shown, and whether the newest read since then failed. */
export interface Reads {
  started: number;
  applied: number;
  failed: boolean;
}

/** `items` is the project's Library list, "loading", or "error"; `since` is `reads.started` when
 *  the item was first found missing (undefined until then). */
export function refState<T extends { id: string }>(items: T[] | "loading" | "error", id: string, since: number | undefined, reads: Reads): RefState<T> {
  if (items === "loading") return { kind: "loading" };
  if (items === "error") return { kind: "unknown" };
  const item = items.find((i) => i.id === id);
  if (item) return { kind: "found", item };
  const at = since ?? reads.started;
  // Only a list from a read that started after the item went missing can say it's gone.
  if (reads.applied > at) return { kind: "removed" };
  // That read failed: say nothing either way, and don't keep asking.
  if (reads.failed) return { kind: "unknown" };
  return { kind: "recheck", read: reads.started <= at };
}
