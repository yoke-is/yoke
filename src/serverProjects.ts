// Yoke Server's public contract. Keep this independent of stored Mac projects and room secrets.
import type { Environment } from "./registryLogic";

export type ConsoleAccess = "none" | "view" | "type";
export interface ProjectPlan {
  name: string;
  environment: Environment;
  local_id: string | null;
  base_repo: string;
  additional_repos: string[];
  beads_repo: string | null;
  sync: "github" | "linear";
  linear_url: string | null;
  plow_server: string | null;
}
export interface ProjectLink {
  id: string;
  name: string;
  environment: Environment;
  membership: string;
  role: "owner" | "member";
  status: "invited" | "accepted";
  owner_email: string;
}
export interface ProjectDirectory {
  user: { name: string; email: string };
  projects: ProjectLink[];
}
export interface ProjectDetails extends ProjectPlan {
  id: string;
  revision: number;
  role: ProjectLink["role"];
  effective_beads_repo: string;
  members?: {
    membership: string; email: string; status: ProjectLink["status"]; console_access: ConsoleAccess;
  }[];
  consoles: { agent: string; view: string; type?: string; expires: number }[];
}
