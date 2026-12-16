// Unqualified numbers need an explicit PR context; repository references identify themselves.
export type PrRun = { kind: "text"; text: string } | { kind: "pr"; text: string; repo: string | null; number: number; url?: string };

/** Whether `text` mentions pull requests, so that a bare number in it is one. */
export const saysPr = (text: string): boolean => /\b(?:PRs?|pull requests?)\b/i.test(text);

export function prReferences(text: string, prContext = false): PrRun[] {
  const tokens = /https?:\/\/[^\s<>]+|(?<![\w./-])(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+|[A-Za-z0-9_-]+)#[1-9][0-9]*\b|\bPR\s+#[1-9][0-9]*\b|(?<![\w/#-])#[1-9][0-9]*\b/gi;
  const contextual = prContext || saysPr(text);
  const runs: PrRun[] = [];
  let at = 0;
  for (const m of text.matchAll(tokens)) {
    const token = m[0].replace(/[.,;:!?)]+$/, "");
    const url = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/([1-9][0-9]*)(?:[/?#].*)?$/i.exec(token);
    const named = /^PR\s*#/i.test(token) ? null : /^((?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+|[A-Za-z0-9_-]+))#([1-9][0-9]*)$/.exec(token);
    if (named && /^(?:C|issue|issues|bead|task|epic)$/i.test(named[1])) continue;
    // Ambiguous filename-shaped references stay prose until a PR context or GitHub URL identifies them.
    if (named && !contextual && named[1].split("/").pop()!.includes(".")) continue;
    const local = /^(?:PR\s*)?#([1-9][0-9]*)$/i.exec(token);
    if (local && token.startsWith("#") && /\b(?:issue|bead|task|epic)\s+$/i.test(text.slice(0, m.index))) continue;
    const number = Number(url?.[2] ?? named?.[2] ?? local?.[1]);
    if ((!url && !named && !(local && contextual)) || !Number.isSafeInteger(number)) continue;
    if (m.index! > at) runs.push({ kind: "text", text: text.slice(at, m.index) });
    const repo = url?.[1] ?? named?.[1] ?? null;
    runs.push({ kind: "pr", text: token, repo, number, ...(url ? { url: token } : {}) });
    at = m.index! + token.length;
  }
  if (at < text.length) runs.push({ kind: "text", text: text.slice(at) });
  return runs;
}
