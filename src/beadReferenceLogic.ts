// Display aliases resolve only against the current project's canonical bead ids.
export interface BeadReference { text: string; id: string; at: number }

/** Complete prose tokens only, excluding paths and pieces of longer identifiers. */
export function referenceTokens(text: string): { text: string; at: number }[] {
  return [...text.matchAll(/(?<![\w./-])[A-Za-z0-9][A-Za-z0-9_-]*-[A-Za-z0-9]+(?:\.[0-9]+)*(?![\w-]|\.[A-Za-z0-9])/g)].map(m => ({ text: m[0], at: m.index! }));
}

/** Ambiguous suffixes stay prose rather than opening the wrong project's task. */
export function beadReferences(text: string, known: Iterable<string>): BeadReference[] {
  const ids = known instanceof Set ? known : new Set(known);
  let aliases: Map<string, string | null> | undefined;
  return referenceTokens(text).flatMap(token => {
    if (ids.has(token.text)) return [{ ...token, id: token.text }];
    if (!/^(?:task|epic|bug|feature|chore)-/.test(token.text)) return [];
    if (!aliases) {
      aliases = new Map();
      for (const id of ids) {
        const suffix = id.slice(id.lastIndexOf("-") + 1);
        for (const kind of ["task", "epic", "bug", "feature", "chore"]) {
          const alias = `${kind}-${suffix}`;
          aliases.set(alias, aliases.has(alias) ? null : id);
        }
      }
    }
    const id = aliases.get(token.text);
    return id ? [{ ...token, id }] : [];
  });
}
