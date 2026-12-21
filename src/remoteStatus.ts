import { isRemote, isRemoteAgent, isUnreachable, problemDetail, type KitchenStatus, type Project, type UiError } from "./logic";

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

/** Inline `code` in an error: a command the person can copy (\x60 is a backtick). */
const HAS_CODE = /\x60[^\x60\n]+\x60/;

export type RemoteAccessHelp = "identity" | "local" | "login" | "access";
/** `detail`: the error's own words when they carry a command to run, drawn with its copy button. */
export interface RemoteProblem { label: string; action: string; connected?: boolean; help?: RemoteAccessHelp; detail?: string }

export function remoteProblem(p: Project, st: KitchenStatus | UiError | "loading" | undefined): RemoteProblem | null {
  if (!isRemote(p.kitchen.host) || !st || st === "loading") return null;
  const where = isRemoteAgent(p) ? p.name : p.kitchen.host;
  if ("kind" in st) {
    // Reached it: Yoke is starting its agents again, or says why it couldn't (the agents panel).
    if (st.kind === "restarting" || st.kind === "restart_failed") return null;
    if (st.kind === "unreachable") {
      if (/host key verification failed|remote host identification has changed|no .+ host key is known|possible dns spoofing|couldn't confirm that the Mac answering/i.test(st.message)) return { label: "Mac identity unverified", action: `Verify the identity of ${where} before reconnecting.`, help: "identity", ...(HAS_CODE.test(st.message) ? { detail: problemDetail(p.kitchen.host, st.message) } : {}) };
      if (/(?:permission denied|operation not permitted)\s*\(os error (?:1|13)\)/i.test(st.message)) return { label: "Local access needs attention", action: "Check SSH setup on this Mac.", help: "local" };
      if (/load key\b|bad (?:owner|permissions)|unprotected private key file|are too open|sign_and_send_pubkey: signing failed|no such identity|identity file .+ not accessible/i.test(st.message)) return { label: "SSH access unavailable", action: "Check SSH access on this Mac.", help: "local" };
      if (/permission denied\s*\([a-z][a-z0-9@._-]*(?:,[a-z][a-z0-9@._-]*)*\)|permission denied, please try again|too many authentication failures|authentication failed/i.test(st.message)) return { label: "Connection needs attention", action: `Check Remote Login access on ${where}.`, help: "login" };
    }
    if (isUnreachable(st)) {
      if (/connection refused/i.test(st.message)) return { label: "Connection unavailable", action: `Check Remote Login on ${where}.` };
      // The core's advice when a Mac's Bonjour name found nothing (`not_found_advice`).
      if (/isn't online on your tailnet/i.test(st.message)) return { label: "Address not found", action: `This Mac may be on another network. Check that ${where} is awake and signed in to Tailscale.` };
      if (/may be on another network/i.test(st.message)) return { label: "Address not found", action: `This Mac may be on another network than ${where}. Join the same network, or turn on Tailscale on both Macs.` };
      if (/could not resolve|name or service|nodename/i.test(st.message)) return { label: "Address not found", action: `Check the saved address for ${where}.` };
      if (st.kind === "timeout" || /timed out/i.test(st.message)) return { label: "Connection timed out", action: `Check that ${where} is awake and online.` };
      if (/no route to host|host is down|network is unreachable/i.test(st.message)) return { label: "Offline · Mac unreachable", action: `Check that ${where} is awake and online.` };
      return { label: "Connection unavailable", action: `Check SSH access from this Mac to ${where}.`, help: "access" };
    }
    if (st.kind === "missing_tool" || /swarm|kitchen|socket/i.test(st.message)) return { label: "Swarm unavailable", action: `Check the swarm on ${where}.` };
    return { label: "Status unavailable", action: `Check Yoke on ${where}.` };
  }
  if (!st.agents.length) return { label: "No agents in swarm", connected: true, action: `Check the swarm on ${where}.` };
  return null;
}
