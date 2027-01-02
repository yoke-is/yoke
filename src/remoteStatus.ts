import { isRemote, macName, isUnreachable, problemDetail, SSH_KEY_PROBLEM, SSH_LOGIN_REFUSED, type KitchenStatus, type Project, type UiError } from "./logic";
import { restartOf } from "./kitchenRestartLogic";
import { redactSecrets } from "./secretRedaction";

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

/** A path under someone's home, a mounted disk or a private temp folder: quoted, or up to a colon,
 *  going past a space only when a later part of the path follows it ("Application Support/x"). */
const PRIVATE_ROOT = String.raw`(?:~[\w.-]*|/(?:Users|home|root|private|var/folders|Volumes))/`;
const PRIVATE_PATH = new RegExp(String.raw`(["'\x60])${PRIVATE_ROOT}[^\n]*?\1|${PRIVATE_ROOT}(?:[^\s:"'\x60,)]| (?=[^:\n"'\x60]{0,200}/))*`, "gi");
const CAUSE_MAX = 200;

/** A tool's own error text, safe to show: no keys or private paths, on one line, cut to a few lines' length. */
function causeWords(message: string): string {
  const words = [...redactSecrets(message.replace(PRIVATE_PATH, "[private path]")).replace(/\s+/g, " ").trim()];
  return words.length > CAUSE_MAX ? `${words.slice(0, CAUSE_MAX - 1).join("").trimEnd()}…` : words.join("");
}

export type RemoteAccessHelp = "identity" | "local" | "login" | "access";
/** `detail`: the error's own words, when they carry a command to run (drawn with its copy button) or
 *  when the label alone doesn't name the cause.
 *  `toolText`: Kitchen's own error, for Details alone.
 *  `statusFailed`: reading the agents' status failed, so the time shown is when that last worked. */
export interface RemoteProblem { label: string; action: string; connected?: boolean; help?: RemoteAccessHelp; detail?: string; toolText?: string; statusFailed?: boolean }

export function remoteProblem(p: Project, st: KitchenStatus | UiError | "loading" | undefined): RemoteProblem | null {
  if (!isRemote(p.kitchen.host) || !st || st === "loading") return null;
  const where = macName(p);
  if ("kind" in st) {
    // Reached it: Yoke is starting its agents again, says why it couldn't, or that they aren't running (the agents panel).
    if (restartOf(st)) return null;
    // The host said so: an invited person has no Mac to check.
    if (st.kind === "agents_closed") return null;
    // Not a problem to check: a joined project's agents are still on their way to this browser.
    if (st.kind === "not_ready") return null;
    if (st.kind === "unreachable") {
      if (/host key verification failed|remote host identification has changed|no .+ host key is known|possible dns spoofing|couldn't confirm that the Mac answering/i.test(st.message)) return { label: "Mac identity unverified", action: `Verify the identity of ${where} before reconnecting.`, help: "identity", ...(HAS_CODE.test(st.message) ? { detail: problemDetail(p.kitchen.host, st.message) } : {}) };
      if (/(?:permission denied|operation not permitted)\s*\(os error (?:1|13)\)/i.test(st.message)) return { label: "Local access needs attention", action: "Check SSH setup on this Mac.", help: "local" };
      if (SSH_KEY_PROBLEM.test(st.message)) return { label: "SSH access unavailable", action: "Check SSH access on this Mac.", help: "local" };
      if (SSH_LOGIN_REFUSED.test(st.message)) return { label: "Connection needs attention", action: `Check the account name, this Mac's SSH key and Remote Login access on ${where}.`, help: "login" };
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
    const raw = st.details ?? st.message;
    const cause = { ...(st.details ? { toolText: causeWords(raw) } : { detail: causeWords(raw) }), statusFailed: true };
    if (st.kind === "missing_tool" || /swarm|kitchen|socket/i.test(raw)) return { label: "Swarm unavailable", action: `Check the swarm on ${where}.`, ...cause };
    return { label: "Status unavailable", action: `Check Yoke on ${where}.`, ...cause };
  }
  if (!st.agents.length && !st.without_agents) return { label: "No agents in swarm", connected: true, action: `Check the swarm on ${where}.` };
  return null;
}
