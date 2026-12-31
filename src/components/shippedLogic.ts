import { ago } from "../agoLogic";

/** A preview returned by `products`, with the relay's word on its state. */
export interface Product {
  id: string;
  project: string;
  name: string;
  url: string;
  /** Who can open it, as the relay answers; null when it can't say. */
  visibility: "public" | "private" | null;
  /** A private one that, of the project's people, only its owner and Admins can open. */
  admins_only?: boolean;
  /** Whether that can be changed now: an older or paused preview has to be deployed again first. */
  can_switch: boolean;
  state: "live" | "paused" | "down" | "unknown";
  description: string | null;
  built_by: string | null;
  /** Seconds since the epoch. */
  deployed_at: number;
}

/** A link that lets one person outside the project open a private product. */
export interface ProductLink {
  id: string;
  /** When someone first opened the product with it, in ms. */
  used: number | null;
  /** Who it was made for; null when this Mac's log doesn't say. */
  name: string | null;
}

/** A tile and its screenshot show one deploy of a preview. */
export const productKey = (p: Product) => `${p.id}:${p.deployed_at}`;

/** The tile's status word; amber only for a pause, which waits on credits. */
export function stateLabel(s: Product["state"]): { text: string; tone: "plain" | "waiting" | "idle" } {
  switch (s) {
    case "live": return { text: "Live", tone: "plain" };
    case "paused": return { text: "Paused", tone: "waiting" };
    case "down": return { text: "Down", tone: "idle" };
    default: return { text: "Status unknown", tone: "idle" };
  }
}

/** "Deployed 2 h ago". */
export const deployedLine = (p: Product, now: number) => `Deployed ${ago(now - p.deployed_at * 1000)}`;

/** Who can open a product, in words. `links` are a private one's: undefined while they're read,
 *  null when they couldn't be. */
export function accessLine(p: Product, links?: ProductLink[] | null): string {
  if (p.state === "paused" || p.state === "down") return `No one while it's ${p.state}`;
  switch (p.visibility) {
    case "public": return "Anyone with the link";
    case "private":
      if (links === undefined) return "Checking…";
      return `${p.admins_only ? "The project's owner and signed-in Admins" : "Signed-in project members"}${links === null ? ", and anyone you gave a link" : links.length ? ", and anyone who used a link below" : ""}`;
    default: return "Couldn't be read";
  }
}

/** "For Ada · used Dec 16". */
export function linkLine(l: ProductLink, now = new Date()): string {
  const on = new Date(l.used ?? 0);
  const year = on.getFullYear() === now.getFullYear() ? undefined : "numeric";
  const used = l.used === null ? "not used yet" : `used ${on.toLocaleDateString(undefined, { month: "short", day: "numeric", year })}`;
  return `${l.name ? `For ${l.name}` : "Unnamed link"} · ${used}`;
}

/** Why a known setting can't be switched now, or nothing when it can. */
export const switchHint = (p: Product) => (p.visibility && !p.can_switch ? "Deploy again to change this" : null);

/** Go to opens a page that is there: not one the relay says is down. */
export const canGo = (p: Product) => p.state !== "down";
