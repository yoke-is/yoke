import { ago } from "../agoLogic";

/** One line of the `products` command: a project's preview, with the relay's word on its state. */
export interface Product {
  project: string;
  name: string;
  url: string;
  /** Who can open it, as the relay answers; null when it can't say. */
  visibility: "public" | "private" | null;
  /** Whether that can be changed now: an older or paused preview has to be deployed again first. */
  can_switch: boolean;
  state: "live" | "paused" | "down" | "unknown";
  description: string | null;
  built_by: string | null;
  /** Seconds since the epoch. */
  deployed_at: number;
}

/** Which tile's panel is open: a product is one deploy of a project. */
export const productKey = (p: Product) => `${p.project}:${p.deployed_at}`;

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

/** Who can open a product, in words. */
export function accessLine(p: Product): string {
  if (p.state === "paused" || p.state === "down") return `No one while it's ${p.state}`;
  switch (p.visibility) {
    case "public": return "Anyone with the link";
    case "private": return "Signed-in project members";
    default: return "Couldn't be read";
  }
}

/** Why a known setting can't be switched now, or nothing when it can. */
export const switchHint = (p: Product) => (p.visibility && !p.can_switch ? "Deploy again to change this" : null);

/** Go to opens a page that is there: not one the relay says is down. */
export const canGo = (p: Product) => p.state !== "down";
