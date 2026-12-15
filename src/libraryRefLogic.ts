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
  /** Not in a list read before the item could have been added: read it again first. */
  | { kind: "recheck" }
  | { kind: "removed" };

/** `items` is the project's Library list, "loading", or "error"; `rechecked` says the list was
 *  read again since this item was last missing from it. */
export function refState<T extends { id: string }>(items: T[] | "loading" | "error", id: string, rechecked: boolean): RefState<T> {
  if (items === "loading") return { kind: "loading" };
  if (items === "error") return { kind: "unknown" };
  const item = items.find((i) => i.id === id);
  if (item) return { kind: "found", item };
  return rechecked ? { kind: "removed" } : { kind: "recheck" };
}
