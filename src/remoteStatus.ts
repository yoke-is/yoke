import { isRemote, isUnreachable, type KitchenStatus, type Project, type UiError } from "./logic";

const KEY = "yoke.remote-last-seen";
const seen = new Map<string, number>();
const keyOf = (p: Project) => `${p.id}:${p.kitchen.host}`;

function loadSeen() {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    if (!stored || typeof stored !== "object" || Array.isArray(stored)) return;
    for (const [key, value] of Object.entries(stored)) {
      if (typeof value === "number" && Number.isFinite(value) && value > 0 && value <= Date.now()) seen.set(key, Math.max(seen.get(key) ?? 0, value));
    }
  } catch { /* unavailable history is unknown, never invented */ }
}

/** Only an accepted status response is evidence that this destination was reached. */
export function rememberRemote(p: Project, at = Date.now()) {
  if (!isRemote(p.kitchen.host) || !Number.isFinite(at) || at <= 0 || at > Date.now()) return;
  loadSeen();
  seen.set(keyOf(p), Math.max(seen.get(keyOf(p)) ?? 0, at));
  try { localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(seen))); } catch { /* memory still works */ }
}

export function lastSeenRemote(p: Project): number | undefined {
  loadSeen();
  return seen.get(keyOf(p));
}

export interface RemoteProblem { label: string; action: string; connected?: boolean }

export function remoteProblem(p: Project, st: KitchenStatus | UiError | "loading" | undefined): RemoteProblem | null {
  if (!isRemote(p.kitchen.host) || !st || st === "loading") return null;
  if ("kind" in st) {
    if (/permission denied|authentication|host key/i.test(st.message)) return { label: "Connection needs attention", action: `Check Remote Login access on ${p.name}.` };
    if (isUnreachable(st)) {
      if (/connection refused|could not resolve|name or service|nodename/i.test(st.message)) return { label: "Connection unavailable", action: `Check the connection to ${p.name}.` };
      return { label: "Offline · Mac unreachable", action: `Check that ${p.name} is awake and online.` };
    }
    if (st.kind === "missing_tool" || /swarm|kitchen|socket/i.test(st.message)) return { label: "Swarm unavailable", action: `Check the swarm on ${p.name}.` };
    return { label: "Status unavailable", action: `Check Yoke on ${p.name}.` };
  }
  if (!st.agents.length) return { label: "No agents in swarm", connected: true, action: `Check the swarm on ${p.name}.` };
  return null;
}
