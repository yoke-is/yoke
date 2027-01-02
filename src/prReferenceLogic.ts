import { MESSAGE_ID } from "./messageIdLogic";

// Unqualified numbers need an explicit PR context; repository references identify themselves.
// `confirm`: show it as a pill only once GitHub says the pull request exists.
export type PrRun = { kind: "text"; text: string } | { kind: "pr"; text: string; repo: string | null; number: number; url?: string; confirm?: true };

/** A chat message's id before `#n`, which names one of its replies. */
const MESSAGE = new RegExp(`^(?:msg-)?${MESSAGE_ID}$`);

/** Whether `text` mentions pull requests, so that a bare number in it is one. */
export const saysPr = (text: string): boolean => /\b(?:PRs?|pull requests?)\b/i.test(text);

/** The repository an agent names just before a bare `#123`, as `owner/repo` or a hyphenated name
 *  such as `yoke-site`; agents write the number after it as that repository's. */
function namedBefore(before: string): string | null {
  const word = /(?:^|\s)[*_([`]*([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)?)\s+$/.exec(before)?.[1];
  if (!word) return null;
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(word) || /^[A-Za-z0-9]+(?:[._]?[A-Za-z0-9]+)*(?:-[A-Za-z0-9]+)+$/.test(word) ? word : null;
}

/** `agent`: an agent's message, where a bare number of 3 or more digits is usually a pull request
 *  even without the word, so it becomes one to confirm rather than prose. */
export function prReferences(text: string, prContext = false, agent = false): PrRun[] {
  const tokens = /https?:\/\/[^\s<>]+|(?<![\w./-])(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+|[A-Za-z0-9_-]+)#[1-9][0-9]*\b|\bPR\s+#[1-9][0-9]*\b|(?<![\w/#-])#[1-9][0-9]*\b/gi;
  const contextual = prContext || saysPr(text);
  const runs: PrRun[] = [];
  let at = 0;
  for (const m of text.matchAll(tokens)) {
    const token = m[0].replace(/[.,;:!?)]+$/, "");
    const url = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/([1-9][0-9]*)(?:[/?#].*)?$/i.exec(token);
    const named = /^PR\s*#/i.test(token) ? null : /^((?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+|[A-Za-z0-9_-]+))#([1-9][0-9]*)$/.exec(token);
    if (named && /^(?:C|issue|issues|bead|task|epic)$/i.test(named[1])) continue;
    if (named && MESSAGE.test(named[1])) continue;
    // Ambiguous filename-shaped references stay prose until a PR context or GitHub URL identifies them.
    if (named && !contextual && named[1].split("/").pop()!.includes(".")) continue;
    const local = /^(?:PR\s*)?#([1-9][0-9]*)$/i.exec(token);
    if (local && token.startsWith("#") && /\b(?:issue|bead|task|epic)\s+$/i.test(text.slice(0, m.index))) continue;
    const number = Number(url?.[2] ?? named?.[2] ?? local?.[1]);
    // A number after another repository's name is that repository's, never the project's.
    const other = agent && local && token.startsWith("#") ? namedBefore(text.slice(0, m.index)) : null;
    const guess = agent && local && token.startsWith("#") && (other !== null || !contextual);
    if (guess && !other && local![1].length < 3) continue;
    if ((!url && !named && !(local && (contextual || guess))) || !Number.isSafeInteger(number)) continue;
    if (m.index! > at) runs.push({ kind: "text", text: text.slice(at, m.index) });
    const repo = url?.[1] ?? named?.[1] ?? other;
    runs.push({ kind: "pr", text: token, repo, number, ...(url ? { url: token } : {}), ...(guess ? { confirm: true as const } : {}) });
    at = m.index! + token.length;
  }
  if (at < text.length) runs.push({ kind: "text", text: text.slice(at) });
  return runs;
}
