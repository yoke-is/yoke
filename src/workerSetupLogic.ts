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
