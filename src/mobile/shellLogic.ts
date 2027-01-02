// The phone app's shell: its three tabs and what each says before there is anything to show.

import type { Mirror } from "./controlLogic";

export type Tab = "projects" | "waiting" | "settings";

export const TABS: { id: Tab; label: string }[] = [
  { id: "projects", label: "Projects" },
  { id: "waiting", label: "Inbox" },
  { id: "settings", label: "Settings" },
];

/** How far the phone is from its Mac: the app core's link state, as it sends it. */
export type Link =
  | { kind: "unpaired" }
  /** Paired, but no one is signed in on the phone. */
  | { kind: "signed_out"; mac: string }
  | { kind: "connecting"; mac: string }
  | { kind: "incompatible"; mac: string }
  /** In the Mac's control room, and the Mac is there. */
  | { kind: "connected"; mac: string }
  /** In the control room, but the Mac isn't: Yoke is closed there, or it's asleep or offline. */
  | { kind: "away"; mac: string }
  /** Signed in with another account than the Mac's owner's: the relay won't let this phone in. */
  | { kind: "mismatch"; mac: string }
  | { kind: "offline"; mac: string }
  /** The relay no longer recognizes the account signed in on the phone. */
  | { kind: "removed"; mac: string }
  /** The Mac unpaired its phones, so this pairing opens nothing. */
  | { kind: "retired"; mac: string }
  /** The Mac's owner deleted its control room, so this pairing opens nothing. */
  | { kind: "deleted"; mac: string };

export interface Empty {
  title: string;
  body: string;
}

/** Where the Mac shows its code, and what reads it: the Camera app can't pair this phone. */
export const PAIR_HINT = "On your Mac, open Yoke, then Settings, Your phone, Pair iPhone. Scan the code from here, not the Camera app.";

/** What a tab says when it has nothing to list (`control`: what the Mac has said). */
export function emptyState(tab: Tab, link: Link, control: Mirror | null = null): Empty | null {
  if (tab === "settings") return null;
  switch (link.kind) {
    case "unpaired":
      return { title: "Pair with your Mac", body: PAIR_HINT };
    case "signed_out":
      return {
        title: `Log in to reach ${link.mac}`,
        body: `To connect this phone to ${link.mac}, log in from Settings with the same Yoke account as on that Mac. The Mac shows the account's email address in its Settings, under Your phone.`,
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
    case "deleted":
      return {
        title: `${link.mac}'s pairing was deleted`,
        body: "This phone's pairing with the Mac was deleted, so it won't reconnect. In Settings, unpair, then pair again from Yoke on your Mac.",
      };
    case "mismatch":
      return {
        title: "Signed in with a different account",
        body: `This phone is signed in with a different Yoke account from the one ${link.mac} uses. In Settings, sign out, then log in with the account the Mac shows in its Settings, under Your phone. If it shows none, sign in on the Mac. If it still shows none, unpair all phones there and pair again.`,
      };
    case "incompatible":
      return { title: "Update Yoke on both devices", body: `This pairing uses a different message version. Update Yoke on this phone and ${link.mac}, then reconnect.` };
    case "connecting":
      return { title: `Connecting to ${link.mac}…`, body: "This takes a moment." };
    case "offline":
      return { title: `Can't reach ${link.mac}`, body: "Check that the Mac is awake, online and has Yoke open." };
    case "connected":
    case "away":
      return heard(tab, link, control);
  }
}

/** In the room: what the Mac said fills the tab; until it says anything, the link speaks. */
function heard(tab: Tab, link: Extract<Link, { kind: "connected" | "away" }>, control: Mirror | null): Empty | null {
  const projects = control?.projects ?? null;
  if (tab === "projects" && projects?.length) return null;
  if (tab === "waiting" && control?.inbox?.some((i) => i.listed !== false)) return null;
  if (link.kind === "away") {
    return {
      title: `${link.mac} isn't answering`,
      body: "Yoke is closed there, or the Mac is asleep or offline. This phone picks up as soon as it's back.",
    };
  }
  if (tab === "waiting" && !control?.inbox) return {
    title: "Waiting for the Mac's Inbox",
    body: "Update Yoke on the Mac if its Inbox doesn't appear here. The phone can't read a complete Inbox from older versions.",
  };
  if (!projects) {
    return {
      title: `Connected to ${link.mac}`,
      body: tab === "waiting" ? "What waits on you will show here." : "Its projects will show here.",
    };
  }
  if (tab === "waiting") return { title: "Nothing needs you right now.", body: "Your Mac's Inbox items show here." };
  return { title: `No projects on ${link.mac}`, body: "Projects open in Yoke on the Mac show here." };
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
    case "deleted":
      return `Pairing deleted on ${link.mac}`;
    case "removed":
      return `Can't reach ${link.mac}`;
    case "incompatible":
      return `Update Yoke to connect to ${link.mac}`;
    case "connecting":
      return `Connecting to ${link.mac}`;
    case "connected":
      return `Connected to ${link.mac}`;
    case "away":
      return `${link.mac} isn't answering`;
    case "mismatch":
      return "Signed in with a different account";
    case "offline":
      return `Not connected to ${link.mac}`;
  }
}
