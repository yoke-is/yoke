// The phone app's shell: its three tabs and what each says before there is anything to show.

export type Tab = "projects" | "waiting" | "settings";

export const TABS: { id: Tab; label: string }[] = [
  { id: "projects", label: "Projects" },
  { id: "waiting", label: "Waiting" },
  { id: "settings", label: "Settings" },
];

/** How far the phone is from its Mac. */
export type Link =
  | { kind: "unpaired" }
  /** Paired by its code, with no connection to the Mac yet. */
  | { kind: "paired"; mac: string | null }
  | { kind: "connecting"; mac: string }
  | { kind: "connected"; mac: string }
  /** Signed in as someone other than the Mac's owner: the relay won't let this phone in. */
  | { kind: "mismatch"; mac: string }
  | { kind: "offline"; mac: string };

export interface Empty {
  title: string;
  body: string;
}

/** What a tab says when it has nothing to list. */
export function emptyState(tab: Tab, link: Link): Empty | null {
  if (tab === "settings") return null;
  switch (link.kind) {
    case "unpaired":
      return {
        title: "Pair with your Mac",
        body: "On your Mac, open Yoke, then Settings, Your phone, Pair iPhone.",
      };
    case "paired":
      return {
        title: `Paired with ${link.mac ?? "your Mac"}`,
        body: `This version of Yoke for iPhone doesn't connect to ${link.mac ?? "your Mac"} yet.`,
      };
    case "mismatch":
      return {
        title: "Signed in as someone else",
        body: `${link.mac} was paired by a different person from the one signed in on this phone. Sign in as the Mac's owner.`,
      };
    case "connecting":
      return { title: `Connecting to ${link.mac}…`, body: "This takes a moment." };
    case "offline":
      return { title: `Can't reach ${link.mac}`, body: "Check that the Mac is awake, online and has Yoke open." };
    case "connected":
      return tab === "waiting"
        ? { title: "Nothing is waiting on you", body: "When an agent needs your answer, it shows here." }
        : { title: "No projects yet", body: `${link.mac} has no projects to show.` };
  }
}

/** The line under the title bar: where this phone is connected to. */
export function linkLine(link: Link): string {
  switch (link.kind) {
    case "unpaired":
      return "Not paired";
    case "paired":
      return `Paired with ${link.mac ?? "your Mac"}`;
    case "connecting":
      return `Connecting to ${link.mac}`;
    case "connected":
      return `Connected to ${link.mac}`;
    case "mismatch":
      return "Signed in as someone else";
    case "offline":
      return `Not connected to ${link.mac}`;
  }
}
