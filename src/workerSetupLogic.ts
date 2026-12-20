/** A Mac on this network that accepts SSH, as Bonjour names it. */
export interface NearbyMac { name: string; host: string }
/** One folder on a worker Mac and the folders inside it. */
export interface WorkerFolders { path: string; folders: string[] }
/** The folder that holds `path`, or null at the top. */
export function parentFolder(path: string): string | null { return path === "/" ? null : path.replace(/\/[^/]+\/?$/, "") || "/"; }
export interface WorkerTarget { host: string; folder: string; name: string; signin_code?: string }
export interface WorkerCheck {
  phase: "missing" | "signin" | "ready" | "running" | "blocked";
  tools: { id: string; ready: boolean }[];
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
/** The fix a worker refusal comes with: turning on Remote Login, or putting this Mac's key on that
 *  Mac. Matched by the openings of `WORKER_REMOTE_LOGIN_OFF` and the two sign-in sentences in
 *  src-tauri/src/bridge.rs. */
export function workerFix(message: string | null | undefined): "remote_login" | "key" | null {
  if (message?.startsWith("Remote Login is off on that Mac.")) return "remote_login";
  if (message?.startsWith("That Mac turned down the sign-in.")) return "key";
  return null;
}
/** The one line, run on this Mac, that makes this Mac a key if it has none and puts it on `host`.
 *  Only for a plain name@address: none for anything else, nor for a part starting with "-", which
 *  ssh-copy-id would read as an option. */
export function keyCopyCommand(host: string): string | null {
  if (!/^[A-Za-z0-9_.@-]+$/.test(host) || host.split("@").some((part) => part.startsWith("-"))) return null;
  return `test -f ~/.ssh/id_ed25519 || ssh-keygen -q -t ed25519 -N '' -f ~/.ssh/id_ed25519; ssh-copy-id -i ~/.ssh/id_ed25519.pub ${host}`;
}
/** What turns Remote Login on from Terminal on the worker Mac. */
export const REMOTE_LOGIN_COMMAND = "sudo systemsetup -setremotelogin on";
