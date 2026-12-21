// What Settings → Paired Macs says about each Mac the person paired with Yoke's server (the Rust
// `node_server::Mac`, from `node_macs`).
import { ago } from "./agoLogic";

export interface NodeMac {
  id: string;
  name: string;
  online: boolean;
  /** When it last pinged or connected, in ms, if ever. */
  seen: number | null;
  /** Whether it is this Mac's node. */
  this_mac: boolean;
  /** Set once the server stopped accepting its key; sent only for this Mac, while it still holds
   *  that pairing (an unpair that didn't finish here, or a revoke from elsewhere). */
  revoked?: unknown;
}

/** This Mac's status while the server no longer accepts its key. */
export const REVOKED = "Yoke's server no longer accepts this Mac's key. Unpair this Mac, then pair it again.";

export interface YourMacRow {
  id: string;
  name: string;
  thisMac: boolean;
  status: string;
  tone: "ok" | "warn" | "muted";
}

/** "Online", "Last seen 3 h ago", or "Not seen yet" for a Mac that never connected. */
export function seenText(m: NodeMac, now: number): string {
  if (m.online) return "Online";
  if (m.seen === null || m.seen === undefined) return "Not seen yet";
  return `Last seen ${ago(Math.max(0, now - m.seen))}`;
}

/** The rows: this Mac first, then the ones online, then by name. */
export function yourMacRows(macs: NodeMac[], now: number): YourMacRow[] {
  return [...macs]
    .sort((a, b) => Number(b.this_mac) - Number(a.this_mac) || Number(b.online) - Number(a.online) || a.name.localeCompare(b.name))
    .map((m) => ({
      id: m.id,
      name: m.name,
      thisMac: m.this_mac,
      ...(m.revoked ? { status: REVOKED, tone: "warn" } : { status: seenText(m, now), tone: m.online ? "ok" : "muted" }),
    }));
}

/** Remove's words when the account signed in now isn't the one its confirm was given for (the
 *  backend's are the same). */
export const ACCOUNT_CHANGED = "You're signed in to a different account than when you chose Remove, so nothing was removed.";

/** What Remove asks before it removes another Mac: there is no undo on the server, which never
 *  takes a removed Mac's key again. */
export function removeDetail(name: string): string {
  return `${name} stops receiving your projects and can't connect to Yoke's server again with its current key. What it already saved stays on it. To use it again, unpair and pair it from that Mac's Settings.`;
}

/** Pair is offered once the list was read and this Mac isn't on it: one whose key was revoked has
 *  to be unpaired first, as the server never takes that key again. Unpair is only on this Mac's
 *  row, since the app can unpair only its own node; other Macs' rows have Remove. */
export function offersPair(macs: NodeMac[] | null): boolean {
  return macs !== null && !macs.some((m) => m.this_mac);
}

/** The words of a refused command: the backend's fixed words, or a plain fallback. */
export function refusalText(e: unknown): string {
  if (typeof e === "string" && e) return e;
  const message = (e as { message?: unknown } | null)?.message;
  return typeof message === "string" && message ? message : "That didn't work. Try again.";
}
