import type { ProjectPlan } from "./serverProjects";

type Fields = Record<string, unknown>;
export function fields(value: unknown, keys: string[]): value is Fields {
  return !!value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).every(k => keys.includes(k));
}

function repository(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/.test(value)
    && !/(?:-\/|\.git$|\/\.{1,2}$)/i.test(value);
}

// Only a service origin. Never accept login info, signed links, paths, or URL parser repairs.
export function serverOrigin(value: unknown, protocol: "https" | "wss"): string | null {
  if (typeof value !== "string" || value.length > 256 || !value.startsWith(protocol + "://")
      || !/^(?:https|wss):\/\/[a-z0-9.-]+(?::[0-9]{1,5})?\/?$/i.test(value)) return null;
  try {
    const url = new URL(value);
    if (!url.hostname.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return null;
    return url.origin;
  } catch { return null; }
}

const linear = /^https:\/\/linear\.app\/[a-z0-9_-]+\/(?:project\/[a-z0-9_-]+(?:\/(?:overview|issues))?|team\/[a-z0-9_-]+(?:\/(?:active|all|backlog))?)\/?$/i;

export function readPlan(value: unknown, editing = false): ProjectPlan | null {
  if (!fields(value, ["name", "environment", "local_id", "base_repo", "additional_repos", "beads_repo",
    "sync", "linear_url", "plow_server", ...(editing ? ["revision"] : [])])) return null;
  const { name, environment = "local", local_id = null, base_repo, additional_repos = [],
    beads_repo = null, sync = "github", linear_url = null, plow_server = null } = value;
  if (typeof name !== "string" || !name.trim() || name.length > 100 || /[\p{C}\/\\]/u.test(name)
      || (environment !== "local" && environment !== "staging" && environment !== "prod")
      || (local_id !== null && (typeof local_id !== "string" || !/^[a-z0-9_-]{1,128}$/i.test(local_id)))
      || !repository(base_repo) || !Array.isArray(additional_repos) || additional_repos.length > 63
      || !additional_repos.every(repository)
      || new Set([base_repo, ...additional_repos].map(r => r.toLowerCase())).size !== additional_repos.length + 1
      || (beads_repo !== null && !repository(beads_repo))
      || (sync !== "github" && sync !== "linear")
      || (linear_url !== null && (typeof linear_url !== "string" || linear_url.length > 512 || !linear_url.startsWith("https://") || !linear.test(linear_url)))
      || (sync === "linear") !== (linear_url !== null)) return null;
  const plow = serverOrigin(plow_server, "https");
  if (plow_server !== null && !plow) return null;
  return { name: name.trim(), environment, local_id, base_repo, additional_repos, beads_repo, sync, linear_url, plow_server: plow };
}
