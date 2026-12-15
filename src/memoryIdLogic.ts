// Display identifiers never replace the storage identity used to read or edit a memory.
export interface MemoryIdentity {
  project: string;
  source: "saved" | "sparkle";
  storageId: string;
}

/** A deterministic label scoped to the existing project and memory store. Text, title and
 *  project display names are deliberately excluded, so editing them cannot rename a pill. */
export function memoryId({ project, source, storageId }: MemoryIdentity): string {
  const bytes = new TextEncoder().encode(JSON.stringify([project, source, storageId]));
  let hash = 14695981039346656037n;
  for (const byte of bytes) hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 1099511628211n);
  // Eight base-36 digits keep the chip compact without cutting it down to a four-digit space.
  return `mem-${(hash % (36n ** 8n)).toString(36).padStart(8, "0")}`;
}

/** The full reference stays available even though its compact label is what the pill shows. */
export function memoryDetail(identity: MemoryIdentity, text: string): string {
  return [memoryId(identity), identity.storageId, text].filter(Boolean).join("\n");
}

const COMPACT = /(^|[^\w:-])mem-([0-9a-z]{8})(?![\w-]|\.\w)/g;

/** Whether `text` names any memory by a compact id. */
export function hasCompactMemoryId(text: string): boolean {
  return new RegExp(COMPACT.source).test(text);
}

/** `text` with each compact id of one of `project`'s saved memories replaced by `mem-<key>`, the
 *  form agents can look up; the chat still shows it as the same compact pill. */
export function withMemoryKeys(text: string, project: string, keys: string[]): string {
  const byId = new Map(keys.map((k) => [memoryId({ project, source: "saved", storageId: k }), k]));
  return text.replace(COMPACT, (all, lead: string, id: string) => {
    const key = byId.get(`mem-${id}`);
    return key && !keys.includes(id) ? `${lead}mem-${key}` : all;
  });
}
