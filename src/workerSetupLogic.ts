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
  /** `for_yoke`: it runs from the copy setup installed for Yoke, off the person's own PATH.
   *  `kept`: why setup leaves Yoke's own copy there as it is. */
  tools: { id: string; ready: boolean; for_yoke?: boolean; kept?: string }[];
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
/** Where a worker Mac stands before setup can check it (`first_contact.rs`). */
export interface WorkerContact {
  step: "ready" | "trust" | "changed" | "revoked" | "login" | "own_key" | "proxied" | "unreachable";
  /** Why Yoke won't use a password for this Mac, at `own_key`. */
  no_password?: "proxied" | "not_own_key" | "lists_apart" | "known_hosts_command" | "keys_unread" | { cant_check: string } | { folder: string } | null;
  address: string;
  fingerprint: string | null;
  key_type: string | null;
  /** The shown key is already trusted here under another name (`known_as`: a host name, else a
   *  pattern such as `*.lan`, null when hashed):
   *  the host trusted under that name answers, which may or may not be the Mac picked. */
  known_key: boolean;
  known_as: string | null;
  undo: ("trust" | "authorize")[];
}
/** The one-time step a Mac needs before setup goes on, worded for the person; null when none. */
export function contactStep(c: WorkerContact, mac: string): { title: string; say: string } | null {
  if (c.step === "trust" && c.known_key) return {
    title: `Is this your ${mac}?`,
    say: c.known_as && /[*?]/.test(c.known_as)
      ? `The key ${mac} (${c.address}) offers is already trusted here for addresses matching ${c.known_as}. To be sure it's this Mac, run the command below on ${mac}: it shows the same key. Then trust it under this name too, once.`
      : c.known_as
      ? `The key ${mac} (${c.address}) offers is already trusted here as ${c.known_as}. If ${c.known_as} is this same Mac, trust it under this name too, once. If you're not sure, run the command below on ${mac}: it shows the same key.`
      : `The key ${mac} (${c.address}) offers is already trusted here, under a name ssh keeps hashed. To be sure it's this Mac, run the command below on ${mac}: it shows the same key. Then trust it under this name too, once.`,
  };
  if (c.step === "trust") return {
    title: `Is this your ${mac}?`,
    say: `Yoke hasn't connected to ${mac} (${c.address}) before. It offers the key below. To be sure it's your Mac and not another one answering in its name, open Terminal on ${mac} and run the command below: it shows the same key. Then trust it, once.`,
  };
  if (c.step === "changed") return {
    title: `${mac} doesn't match the Mac Yoke knows`,
    say: `The key ${mac} (${c.address}) offers isn't the one saved for it. That happens after reinstalling macOS, or when another machine answers in its name. Yoke won't connect until you check why.`,
  };
  if (c.step === "revoked") return {
    title: `${mac}'s key is revoked on this Mac`,
    say: `A key ${mac} (${c.address}) offers is marked revoked on this Mac, which means someone took it out of trust, for example after it leaked. Yoke won't trust that Mac's keys or send it your password. Find out why it was revoked before you connect it.`,
  };
  if (c.step === "proxied") return {
    title: `Connect to ${mac} once yourself`,
    say: `Your ssh config reaches ${mac} through another machine, so Yoke can't read the key it offers. Run this in Terminal, check the key ssh shows, and answer yes; then check this Mac again.`,
  };
  if (c.step === "login") return {
    title: `Let this Mac connect to ${mac}`,
    say: `Type the password of your account on ${mac}. Yoke uses it once to add this Mac's SSH key there, so setup never asks again. The password isn't saved. If this Mac has no SSH key yet, Yoke first makes one here, in ~/.ssh, without a passphrase, as Terminal's ssh-keygen would; it stays after an undo. If that Mac doesn't take passwords over SSH, set up the key yourself instead.`,
  };
  if (c.step === "own_key") return {
    title: `Set up this Mac's key on ${mac} yourself`,
    say: c.no_password === "proxied"
      ? `Your ssh config reaches ${mac} through another machine, so Yoke won't send your password there. Put this Mac's SSH key on ${mac} yourself (ssh-copy-id in Terminal does it), then go on.`
      : c.no_password === "lists_apart"
      ? `Your ssh config names several lists of revoked keys (RevokedHostKeys) for ${mac} that Yoke can't check together, so it won't send your password there. Make sure of ${mac}'s key yourself, put this Mac's SSH key on ${mac} (ssh-copy-id in Terminal does it), then go on.`
      : c.no_password === "known_hosts_command"
      ? `Your ssh config gets host keys from a command (KnownHostsCommand), which Yoke doesn't run, so it can't tell whether ${mac}'s key was revoked, and won't send your password there. Make sure of the key yourself, put this Mac's SSH key on ${mac} (ssh-copy-id in Terminal does it), then go on.`
      : c.no_password === "keys_unread"
      ? `Yoke couldn't read every key ${mac} offers, so it can't tell whether one was revoked, and won't send your password there. Check this Mac again. Or make sure of ${mac}'s key yourself, put this Mac's SSH key on ${mac} (ssh-copy-id in Terminal does it), then go on.`
      : typeof c.no_password === "object" && c.no_password && "folder" in c.no_password
      ? `${c.no_password.folder} is a folder, but ssh on this Mac expects a file of host keys there, so Yoke can't tell whether ${mac}'s key was revoked, and won't send your password there. Move that folder or change your ssh config, and check this Mac again. Or make sure of the key yourself, put this Mac's SSH key on ${mac} (ssh-copy-id in Terminal does it), then go on.`
      : typeof c.no_password === "object" && c.no_password
      ? `Yoke can't read ${c.no_password.cant_check}, one of the files ssh uses on this Mac, so it can't tell whether ${mac}'s key was revoked, and won't send your password there. Make that file readable and check this Mac again. Or make sure of the key yourself, put this Mac's SSH key on ${mac} (ssh-copy-id in Terminal does it), then go on.`
      : `Yoke sends your password only to a Mac whose key is in your own known_hosts file, and ${mac}'s isn't there; it may be only in this Mac's shared list. Put this Mac's SSH key on ${mac} yourself (ssh-copy-id in Terminal does it), then go on.`,
  };
  return null;
}
/** The one command that lets ssh itself ask the person to confirm a proxied Mac's key. */
export function firstSshCommand(address: string): string {
  return /^[\w.@:%-]+$/.test(address) ? `ssh -- ${address} true` : `ssh -- '${address.replace(/'/g, "'\\''")}' true`;
}
/** What Undo takes back for a step Yoke did. */
export const CONTACT_UNDO: Record<"trust" | "authorize", string> = {
  trust: "Forget this Mac's key",
  authorize: "Remove this Mac's key there",
};
/** The read-only command that prints, on the worker Mac itself, the fingerprint of the key it offers. */
export function hostKeyCommand(keyType: string | null): string {
  const kind = keyType === "ssh-rsa" ? "rsa" : keyType?.startsWith("ecdsa") ? "ecdsa" : "ed25519";
  return `ssh-keygen -lf /etc/ssh/ssh_host_${kind}_key.pub`;
}

/** Where setup installs the tools it adds on a worker Mac (worker/install.sh's `$root`). */
export const WORKER_FOLDER = "~/.local/share/yoke-worker";
