// Display aliases resolve only against the current project's canonical bead ids.
export interface BeadReference { text: string; id: string; at: number }

/** Complete prose tokens only, excluding paths and pieces of longer identifiers. */
export function referenceTokens(text: string): { text: string; at: number }[] {
  return [...text.matchAll(/(?<![\w./:-])[A-Za-z0-9][A-Za-z0-9_-]*-[A-Za-z0-9]+(?:\.[0-9]+)*(?![\w-]|\.\d)/g)].map(m => ({ text: m[0], at: m.index! }));
}

/** Ambiguous suffixes stay prose rather than opening the wrong project's task. */
export function beadReferences(text: string, known: Iterable<string>): BeadReference[] {
  const ids = new Set(known);
  const aliases = new Map<string, string | null>();
  for (const id of ids) {
    const suffix = id.slice(id.lastIndexOf("-") + 1);
    for (const kind of ["task", "epic"]) {
      const alias = `${kind}-${suffix}`;
      aliases.set(alias, aliases.has(alias) ? null : id);
    }
  }
  return referenceTokens(text).flatMap(token => {
    const id = ids.has(token.text) ? token.text : aliases.get(token.text);
    return id ? [{ ...token, id }] : [];
  });
}
