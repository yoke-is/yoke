export const environments = { local: "Local (dev)", staging: "Staging", prod: "Prod" };
export type Environment = keyof typeof environments;

export interface Registry {
  project_id: string;
  revision: number;
  repositories: string[];
  storage: {
    environment?: Environment;
    tasks: "beads" | "postgres" | "linear";
    memories: "beads" | "markdown" | "postgres" | "memorystack" | "memorycloud";
    chat: "jsonl" | "postgres" | "webdav";
  };
}

const providers = { beads: "Beads", postgres: "Postgres", linear: "Linear", markdown: "Markdown", memorystack: "MemoryStack", memorycloud: "Memory Stack (hosted)", webdav: "WebDAV" };

export function registryRows(r: Registry, room: string | null): [string, string][] {
  const { tasks, memories, chat } = r.storage;
  return [
    ["Project ID", r.project_id],
    ["Room ID", room ?? "No active room"],
    ["Environment", environments[r.storage.environment ?? "local"]],
    ["Tasks", providers[tasks]],
    ["Saved memories", providers[memories]],
    ["Chat", chat === "jsonl" ? "JSONL on the owner's Mac" : `JSONL on the owner's Mac + ${providers[chat]} archive`],
    ["GitHub", r.repositories.join("\n") || "No repositories listed"],
    ["Repo revision", String(r.revision)],
  ];
}

export function agentContext(r: Registry, room: string | null): string {
  return ["Yoke project registry", ...registryRows(r, room).map(([k, v]) => k + " — " + v),
    "Compare the project and room IDs with your Yoke ticket before writing. If they differ or you lack access, stop and tell me."].join("\n");
}

/** Compare a copied registry locally. A matching name, storage plan or repo is insufficient. */
export function compareRegistry(r: Registry, room: string, text: string): string {
  const ids = text.match(/^Project ID — ([A-Za-z0-9_-]+)\r?\nRoom ID — ([A-Za-z0-9_-]+)$/m);
  if (!ids) return "Paste the details copied from a shared project.";
  if (ids[1] !== r.project_id) return "Different project IDs. Check the invite with the owner before working.";
  if (ids[2] !== room) return "Same project, different rooms. Ask the owner for the current invite.";
  if (text.trim().replaceAll("\r\n", "\n") !== agentContext(r, room)) return "The IDs match, but the copied details differ. Refresh both registries.";
  return "Both IDs and the project details match.";
}
