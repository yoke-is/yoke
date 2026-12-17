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
  // Whoever has the name now, as memberForIdentity and the host's notifier read it; an earlier
  // name only while no one has it and one person had it.
  const now = choices.filter((p) => named(arciName(p)));
  if (now.length) return now.length === 1 ? now[0] : undefined;
  // Everyone who had it counts, people who have since left included, as on the host's Mac.
  const had = Object.entries(priorNames ?? {}).filter(([, names]) => names.some(named)).map(([id]) => id);
  return had.length === 1 ? choices.find((p) => typeof p !== "string" && p.id === had[0]) : undefined;
}

/** What a picker shows for each entry: its name, and for a person whose name another choice
 *  shares, a hint (`hint`, such as their role), then the end of their id, as long as it takes to
 *  differ, when that hint is shared too. */
export function arciLabeller(choices: readonly ArciEntry[], hint: (entry: ArciEntry) => string | undefined): (entry: ArciEntry) => string {
  const key = (entry: ArciEntry) => arciName(entry).trim().toLowerCase();
  return (entry) => {
    const name = arciName(entry);
    const same = choices.filter((c) => key(c) === key(entry));
    if (same.length < 2) return name;
    const said = hint(entry);
    let tail = "";
    if (typeof entry !== "string") {
      const ids = same.flatMap((c) => (typeof c !== "string" && c.id !== entry.id && hint(c) === said ? [c.id] : []));
      let n = 4;
      while (n < entry.id.length && ids.some((id) => id.endsWith(entry.id.slice(-n)))) n++;
      if (ids.length) tail = n < entry.id.length ? `…${entry.id.slice(-n)}` : entry.id;
    }
    const parts = [said, tail].filter(Boolean);
    return parts.length ? `${name} (${parts.join(", ")})` : name;
  };
}
