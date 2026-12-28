// How far a done task has shipped, from the pull requests its close reason names. Pure: no DOM, no Tauri.

import { prReferences } from "./prReferenceLogic";

/** One pull request as `pull_request_stage` reads it. `live` names where a merged one is in production. */
export interface PrStage {
  state: "open" | "merged" | "closed" | null;
  live: string | null;
}

export interface PrRef {
  repo: string | null;
  number: number;
}

export type ShipKey = "pr_open" | "merged" | "in_production";

export interface Shipping {
  key: ShipKey;
  words: string;
  title: string;
}

/** The pull requests a task's close reason names. Closers write the PR or release there, so a bare
 *  `#123` in it is a pull request. */
export function shippedIn(closeReason: string | null | undefined): PrRef[] {
  const seen = new Set<string>();
  const refs: PrRef[] = [];
  for (const r of prReferences(closeReason ?? "", true)) {
    if (r.kind !== "pr") continue;
    const key = `${r.repo ?? ""}#${r.number}`;
    if (seen.has(key)) continue;
    seen.add(key);
    refs.push({ repo: r.repo, number: r.number });
  }
  return refs;
}

/** The stage a done task shows, or null for plain Done: no pull request, or one not read yet.
 *  A pull request closed without merging doesn't count; the least shipped of the rest decides. */
export function shipping(refs: PrRef[], stages: (PrStage | null | undefined)[]): Shipping | null {
  if (!refs.length || stages.length !== refs.length || stages.some((s) => !s?.state)) return null;
  const named = (i: number) => refs[i].repo ? `${refs[i].repo}#${refs[i].number}` : `#${refs[i].number}`;
  const counted = stages.map((s, i) => ({ s: s!, name: named(i) })).filter(({ s }) => s.state !== "closed");
  if (!counted.length) return null;
  const open = counted.filter(({ s }) => s.state === "open");
  if (open.length) return { key: "pr_open", words: "PR open", title: `${list(open.map((o) => o.name))} not merged yet` };
  const names = list(counted.map((c) => c.name));
  if (counted.every(({ s }) => s.live)) {
    const where = [...new Set(counted.map(({ s }) => s.live!))];
    return { key: "in_production", words: "In production", title: `${names} in ${list(where)}` };
  }
  return { key: "merged", words: "Merged", title: `${names} merged` };
}

function list(items: string[]): string {
  return items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}
