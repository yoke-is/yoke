// Recognize references only where their shape or the project's bead list identifies them.
import { beadReferences } from "./beadReferenceLogic";

export type TaskTextRun = { kind: "text" | "bead" | "code"; text: string } | { kind: "pr"; text: string; url: string };

/** Plain task prose stays prose; known beads (by id or as `task-abc`, and always given as the id), explicit PRs and code identifiers become controls. */
export function taskTextRuns(text: string, known: ReadonlySet<string>): TaskTextRun[] {
  const tokens = /https?:\/\/[^\s<>]+|(?<![\w./-])[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+#[1-9][0-9]*\b|\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b|\b[A-Za-z0-9_-]+\.(?:json|toml|yaml|yml|env|ts|tsx|js|jsx|rs|css|html|md|sh)\b|\b[A-Za-z0-9][A-Za-z0-9_-]*-[A-Za-z0-9]+(?:\.[0-9]+)*\b/g;
  const aliased = new Map(beadReferences(text, known).map((r) => [r.at, r]));
  const runs: TaskTextRun[] = [];
  let at = 0;
  for (const m of text.matchAll(tokens)) {
    if (m.index! > at) runs.push({ kind: "text", text: text.slice(at, m.index) });
    const token = /^https?:/.test(m[0]) ? m[0].replace(/[.,;:!?)]+$/, "") : m[0];
    const trailing = m[0].slice(token.length);
    const pr = /^(?:https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/([1-9][0-9]*)|([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#([1-9][0-9]*))$/.exec(token);
    const alias = aliased.get(m.index!);
    if (known.has(token)) runs.push({ kind: "bead", text: token });
    else if (alias?.text === token) runs.push({ kind: "bead", text: alias.id });
    else if (pr && (pr[1] || !/\.(?:json|toml|yaml|yml|env|ts|tsx|js|jsx|rs|css|html|md|sh)$/.test(pr[3]))) {
      const repo = pr[1] ?? pr[3];
      const number = pr[2] ?? pr[4];
      runs.push({ kind: "pr", text: `${repo}#${number}`, url: `https://github.com/${repo}/pull/${number}` });
    } else if (!/^https?:/.test(token) && (/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(token) || /\.[a-z]+$/.test(token))) runs.push({ kind: "code", text: token });
    else runs.push({ kind: "text", text: token });
    if (trailing) runs.push({ kind: "text", text: trailing });
    at = m.index! + m[0].length;
  }
  if (at < text.length) runs.push({ kind: "text", text: text.slice(at) });
  return runs;
}
