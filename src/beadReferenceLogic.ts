// Display aliases resolve only against the current project's canonical bead ids.
export interface BeadReference { text: string; id: string; at: number }

type Token = { readonly text: string; readonly at: number };

/** Each redraw scans every message on screen again; the tokens depend on the text alone. The
 *  least recently read text goes first, so the messages on screen stay. */
const tokensOf = new Map<string, readonly Token[]>();
const TOKENS_KEPT = 5000;
/** Longer texts are scanned each time rather than kept. */
const LONGEST_KEPT = 4000;

/** Complete prose tokens only, excluding paths and pieces of longer identifiers. */
export function referenceTokens(text: string): readonly Token[] {
  const known = tokensOf.get(text);
  if (known) {
    tokensOf.delete(text);
    tokensOf.set(text, known);
    return known;
  }
  const found = [...text.matchAll(/(?<![\w./-])[A-Za-z0-9][A-Za-z0-9_-]*-[A-Za-z0-9]+(?:\.[0-9]+)*(?![\w-]|\.[A-Za-z0-9])/g)].map(m => ({ text: m[0], at: m.index! }));
  if (text.length > LONGEST_KEPT) return found;
  if (tokensOf.size >= TOKENS_KEPT) tokensOf.delete(tokensOf.keys().next().value!);
  tokensOf.set(text, found);
  return found;
}

/** `task-abc` style aliases of a set of ids, built once per set: a project's ids are a new set
 *  whenever its beads change, never one changed in place. */
const aliasesOf = new WeakMap<ReadonlySet<string>, Map<string, string | null>>();

function aliases(ids: ReadonlySet<string>): Map<string, string | null> {
  let found = aliasesOf.get(ids);
  if (found) return found;
  found = new Map();
  for (const id of ids) {
    const suffix = id.slice(id.lastIndexOf("-") + 1);
    for (const kind of ["task", "epic", "bug", "feature", "chore"]) {
      const alias = `${kind}-${suffix}`;
      found.set(alias, found.has(alias) ? null : id);
    }
  }
  aliasesOf.set(ids, found);
  return found;
}

/** Ambiguous suffixes stay prose rather than opening the wrong project's task. */
export function beadReferences(text: string, known: Iterable<string>): BeadReference[] {
  const ids = known instanceof Set ? known : new Set(known);
  return referenceTokens(text).flatMap(token => {
    const id = beadNamed(token.text, ids);
    return id ? [{ ...token, id }] : [];
  });
}

/** The bead one whole word names, by its id or its `task-abc` style alias. */
export function beadNamed(word: string, ids: ReadonlySet<string>): string | null {
  if (ids.has(word)) return word;
  return /^(?:task|epic|bug|feature|chore)-/.test(word) ? aliases(ids).get(word) ?? null : null;
}
