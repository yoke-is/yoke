// The phone app's shell: its three tabs and what each says before there is anything to show.

export type Tab = "projects" | "waiting" | "settings";

export const TABS: { id: Tab; label: string }[] = [
  { id: "projects", label: "Projects" },
  { id: "waiting", label: "Waiting" },
  { id: "settings", label: "Settings" },
];

/** How far the phone is from its Mac: the app core's link state, as it sends it. */
export type Link =
  | { kind: "unpaired" }
  /** Paired, but no one is signed in on the phone. */
  | { kind: "signed_out"; mac: string }
  | { kind: "connecting"; mac: string }
  | { kind: "connected"; mac: string }
  /** Signed in as someone other than the Mac's owner: the relay won't let this phone in. */
  | { kind: "mismatch"; mac: string }
  | { kind: "offline"; mac: string }
  /** The relay no longer recognizes the account signed in on the phone. */
  | { kind: "removed"; mac: string }
  /** The Mac unpaired its phones, so this pairing opens nothing. */
  | { kind: "retired"; mac: string };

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
    case "signed_out":
      return {
        title: `Sign in to reach ${link.mac}`,
        body: "In Settings, sign in as the person who paired this phone.",
      };
    case "removed":
      return {
        title: `This account can't reach ${link.mac}`,
        body: "Yoke no longer counts the account signed in here as a member. Ask the Mac's owner to add you back, then open Yoke again.",
      };
    case "retired":
      return {
        title: `${link.mac} unpaired this phone`,
        body: "In Settings, unpair, then scan the new code on your Mac.",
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
      // The connection is up; showing what the Mac sends comes in a later version.
      return {
        title: `Connected to ${link.mac}`,
        body: tab === "waiting" ? "What waits on you will show here." : "Its projects will show here.",
      };
  }
}

/** The line under the title bar: where this phone is connected to. */
export function linkLine(link: Link): string {
  switch (link.kind) {
    case "unpaired":
      return "Not paired";
    case "signed_out":
      return `Signed out, paired with ${link.mac}`;
    case "retired":
      return `Unpaired by ${link.mac}`;
    case "removed":
      return `Can't reach ${link.mac}`;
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
