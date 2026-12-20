/** One of the person's Macs that accepts SSH: on this network as Bonjour names it, or on their tailnet as Tailscale names it. */
export interface NearbyMac { name: string; host: string; via?: "network" | "tailscale" }
/** One folder on a worker Mac and the folders inside it. */
export interface WorkerFolders { path: string; folders: string[] }
/** ~/Projects on a worker Mac, and whether Yoke just made it there. */
export interface WorkerDefaultFolder { path: string; made: boolean }
/** The folder that holds `path`, or null at the top. */
export function parentFolder(path: string): string | null { return path === "/" ? null : path.replace(/\/[^/]+\/?$/, "") || "/"; }
export interface WorkerTarget { host: string; folder: string; name: string; signin_code?: string }
export interface WorkerCheck {
  phase: "missing" | "signin" | "ready" | "running" | "blocked";
  /** `for_yoke`: it runs from the copy setup installed for Yoke, off the person's own PATH. */
  tools: { id: string; ready: boolean; for_yoke?: boolean }[];
  free_gb: number;
  detail: string;
  cleanup_pending?: boolean;
  project?: string;
  provider?: "claude" | "codex";
  code?: string;
  url?: string;
  demo?: boolean;
}
export function workerProblem(t: WorkerTarget): string | null {
  const address = t.host.split("@").at(-1)!.toLowerCase();
  if (!/^[A-Za-z0-9][A-Za-z0-9_.@-]{0,252}$/.test(t.host) || ["local", "localhost", "0.0.0.0", "127.1"].includes(address) || address === "" || /^\d+$/.test(address) || address.startsWith("0x") || address.startsWith("127.")) return "Enter the other Mac's SSH address.";
  if (!t.folder.startsWith("/") || /[\r\n\0]/.test(t.folder)) return "Use the full project folder path on that Mac, starting with /.";
  if (!t.name.trim()) return "Name this swarm.";
  return null;
}
/** Setup history Yoke couldn't parse: offered a repair that keeps the original bytes. */
export function unreadableHistory(text: string | null | undefined): boolean { return /history couldn't be read/.test(text ?? ""); }
/** What the person calls the worker Mac: the name they picked it by, else the address they typed. */
export function macLabel(host: string, picked: NearbyMac | null): string {
  return picked?.host === host ? picked.name : host.split("@").at(-1)!;
}
export type SigninStage = "start" | "waiting" | "paste" | "exchanging" | "timedOut";
/** The words for one sign-in step: which app, on which Mac, and what the person does next. */
export function signinStep(c: WorkerCheck, mac: string, at: { exchanging: boolean; timedOut: boolean }): { stage: SigninStage; title: string; say: string } {
  const claude = c.provider === "claude";
  const app = claude ? "Claude" : "Codex";
  // "for", not "on": the person signs in from this Mac; nothing is done on the worker itself.
  const title = `Sign in to ${app} for ${mac}`;
  const here = `You do it all here, in your browser on this Mac; there's nothing to do on ${mac}.`;
  const who = claude
    ? `The agent that runs the swarm on ${mac} works under your Claude account. If the worker agents need a Codex sign-in too, Yoke asks for it after this one.`
    : `The worker agents on ${mac} work under your ChatGPT account, through Codex.`;
  if (!c.url) return { stage: "start", title, say: `${who} Yoke opens the sign-in page in your browser on this Mac; there's nothing to do on ${mac}.` };
  if (at.timedOut && (!claude || at.exchanging)) return { stage: "timedOut", title, say: "Yoke stopped checking for your sign-in. If you finished signing in, keep checking; if not, start it again." };
  if (claude && at.exchanging) return { stage: "exchanging", title: `Finishing your Claude sign-in for ${mac}`, say: "Yoke checks on its own and goes on when it's done." };
  if (claude) return { stage: "paste", title, say: `Sign in on the page that opened. Claude then shows a code: paste it here. ${here}` };
  return {
    stage: "waiting",
    title,
    say: (c.code ? "On the page that opened, sign in and type this code." : "Sign in on the page that opened.") + ` ${here} Yoke checks on its own and goes on when you're done.`,
  };
}

/** Where setup installs the tools it adds on a worker Mac (worker/install.sh's `$root`). */
export const WORKER_FOLDER = "~/.local/share/yoke-worker";
