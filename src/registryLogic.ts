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
