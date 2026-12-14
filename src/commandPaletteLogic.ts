// Searchable destinations; selecting one navigates through the existing UI.
export type PaletteTarget =
  | { kind: "project"; project: string }
  | { kind: "task"; project: string; task: string }
  | { kind: "agent"; project: string; agent: string }
  | { kind: "setting"; section: string }
  | { kind: "action"; action: string };
export interface PaletteEntry { id: string; label: string; detail: string; keywords?: string; target: PaletteTarget }

const normalized = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
/** All query words must match; exact names precede prefixes and other matches. No result cap. */
export function paletteMatches(entries: PaletteEntry[], query: string): PaletteEntry[] {
  const q = normalized(query.trim());
  const words = q.split(/\s+/).filter(Boolean);
  return entries.map((entry, index) => {
    const label = normalized(entry.label);
    const text = normalized(`${entry.label} ${entry.detail} ${entry.keywords ?? ""} ${entry.target.kind}`);
    return { entry, index, matches: words.every((word) => text.includes(word)), rank: !q ? 3 : label === q ? 0 : label.startsWith(q) ? 1 : label.includes(q) ? 2 : 3 };
  }).filter((x) => x.matches).sort((a, b) => a.rank - b.rank || ["project", "task", "agent", "setting", "action"].indexOf(a.entry.target.kind) - ["project", "task", "agent", "setting", "action"].indexOf(b.entry.target.kind) || a.index - b.index).map((x) => x.entry);
}

export const PALETTE_SETTINGS = [
  ["Autonomy", "approval ask before merging risk autonomous"], ["Guidelines", "instructions preferences"],
  ["Risk levels", "risk low medium high very high"], ["Text replacements", "voice dictation words"],
  ["Agents", "default instructions backend claude codex"], ["Memory", "sparkle api key chat projects"],
  ["Plow", "home folder"], ["Updates", "automatic download restart version"], ["Help", "support report problem"],
  ["Idle agents", "retire delay keep"], ["Tool paths on this Mac", "kitchen bd plow ssh executable"],
  ["Accounts", "claude codex sign in subscription"], ["Your phone", "iphone pair notifications"],
  ["1Password", "vault backup env"], ["AI Enabled", "ai integrations"], ["Stop everything", "emergency resume"],
] as const;
