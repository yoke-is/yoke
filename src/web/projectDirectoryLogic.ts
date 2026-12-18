import { environments, type Environment } from "../registryLogic";
import type { ProjectPlan } from "../serverProjects";

export function registryDefaults(text: string) {
  const lines = text.trim().split(/\r?\n/);
  const id = lines[1]?.match(/^Project ID — ([A-Za-z0-9_-]{1,128})$/)?.[1];
  const environment = (Object.keys(environments) as Environment[]).find(key => lines[3] === "Environment — " + environments[key]);
  const end = lines.findIndex(line => line.startsWith("Repo revision — "));
  if (lines[0] !== "Yoke project registry" || !id || !environment || !lines[7]?.startsWith("GitHub — ") || end < 8) return null;
  const first = lines[7].slice("GitHub — ".length);
  return {
    local_id: id, environment, base_repo: first === "No repositories listed" ? "" : first,
    additional_repos: lines.slice(8, end), sync: lines[4] === "Tasks — Linear" ? "linear" : "github",
  };
}

// A detail response also contains member emails, console addresses and derived fields. Never echo it.
export function planOf(p: ProjectPlan): ProjectPlan {
  const { name, environment, local_id, base_repo, additional_repos, beads_repo, sync, linear_url, plow_server } = p;
  return { name, environment, local_id, base_repo, additional_repos, beads_repo, sync, linear_url, plow_server };
}

const messages: Record<string, string> = {
  invalid_plan: "Check the repository names and service links. Leave out credentials, queries and fragments.",
  invalid_invitation: "Enter a valid email address.",
  verified_email_required: "Verify your primary email address in Yoke and try again.",
  already_invited: "This person already has an invitation or membership.",
  already_linked: "This Mac project ID is already in your directory.",
  unauthorized: "Sign in again to open Yoke Server.",
  not_found: "This entry is unavailable. Refresh the directory.",
  stale_revision: "Someone updated this project. Reopen it before editing.",
  member_limit: "This project has reached its limit of 100 people.",
  project_limit: "You’ve reached the limit of 100 projects.",
  rate_limited: "Wait a minute before trying again.",
};
export function directoryError(error: unknown) {
  return typeof error === "string" && Object.hasOwn(messages, error) ? messages[error] : "Couldn’t reach Yoke Server. Try again.";
}

export type ProjectApi = <T>(method: "GET" | "POST" | "PUT" | "DELETE", path: string, data?: unknown) => Promise<T>;

export function projectApi(relay: string, token: () => Promise<string>): ProjectApi {
  return async (method, path, data) => {
    if (path && !/^\/[0-9a-f]{32}(?:\/(?:members|(?:accept|members)\/[0-9a-f]{32}))?$/.test(path)) throw "not_found";
    const bearer = await token().catch(() => { throw "unauthorized"; });
    const res = await fetch(relay + "/api/projects" + path, {
      method, credentials: "omit", redirect: "error", cache: "no-store",
      headers: { authorization: "Bearer " + bearer, "content-type": "application/json" },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    const result = await res.json();
    if (!res.ok) throw result?.error;
    return result;
  };
}
