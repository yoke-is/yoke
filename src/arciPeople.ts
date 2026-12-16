import type { MemberNames } from "./accountableLogic";

/** A person chosen by ID, or the name of an agent or an older selection. */
export type ArciEntry = string | { id: string; name: string };

export const arciName = (entry: ArciEntry): string => typeof entry === "string" ? entry : entry.name;

export function arciPerson(name: string, id?: string | null): ArciEntry {
  return id ? { id, name: name.trim() } : name.trim();
}

/** One key per selection: a person's ID, or the name of anyone chosen by name. */
export const arciKey = (entry: ArciEntry): string => typeof entry === "string" ? `name:${entry.trim().toLowerCase()}` : `id:${entry.id}`;

/** Only name-only selections can be matched by name, and only to one current identity. The host
 *  (`host`) keeps their own name, even when a member shares it. */
export function resolveArci(entry: ArciEntry, choices: readonly ArciEntry[], priorNames?: MemberNames, host?: ArciEntry): ArciEntry | undefined {
  if (typeof entry !== "string") return choices.find((p) => typeof p !== "string" && p.id === entry.id);
  const key = entry.trim().toLowerCase();
  if (!key) return undefined;
  const named = (name: string) => name.trim().toLowerCase() === key;
  if (host && named(arciName(host))) return host;
  const matches = choices.filter((p) => named(arciName(p)) || (typeof p !== "string" && priorNames?.[p.id]?.some(named)));
  return matches.length === 1 ? matches[0] : undefined;
}
