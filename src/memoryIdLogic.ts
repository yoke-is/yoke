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
