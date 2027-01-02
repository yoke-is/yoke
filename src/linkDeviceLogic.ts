// The words of the Link a device window, from what the Mac's side of the link reports
// (src-tauri/src/device/link/screen.rs). It keeps nothing of its own about a project.

export type LinkSide = "new" | "old";

export type LinkRowState =
  | "unlisted" | "waiting" | "copying" | "copied" | "held" | "failed" | "unsaved"
  | "ask_host" | "removed" | "not_member" | "other_server";

export interface LinkRow {
  /** Null until the name is known. */
  name: string | null;
  state: LinkRowState;
  /** Parts received, of how many: only on the new Mac. */
  chunks: [number, number] | null;
}

export interface LinkView {
  side: LinkSide;
  /** The code to compare, until both Macs have confirmed or the link ends. */
  code: string | null;
  confirmed: boolean;
  rows: LinkRow[];
  copied: number;
  no_list: boolean;
  /** The other Mac has confirmed too. */
  met: boolean;
  list_failed: boolean;
  waiting: boolean;
  unreached: boolean;
  over: string | null;
  /** When a locked link can be tried again, in ms. */
  until: number | null;
  link_again: boolean;
}

export const WAITING = "Waiting for your other Mac";
export const LIST_FAILED = "Couldn't get the whole list";

export const spacedCode = (code: string) => `${code.slice(0, 3)} ${code.slice(3)}`;

export const projectName = (rows: readonly LinkRow[], i: number) => rows[i].name ?? `Project ${i + 1} of ${rows.length}`;

/** How a project stands, as `side` says it, and whether a try can be made again: only from the new Mac. */
export function rowWords(r: LinkRow, over: boolean, side: LinkSide): { text: string; tone: "ok" | "warn" | "muted"; retry: boolean } {
  const [newMac, NewMac, oldMac] = side === "new" ? ["this Mac", "This Mac", "your other Mac"] : ["your new Mac", "Your new Mac", "this Mac"];
  const retry = !over && side === "new";
  const muted = (text: string) => ({ text, tone: "muted" as const, retry: false });
  const cant = (why: string) => ({ text: `Can't be copied. ${why}`, tone: "warn" as const, retry: false });
  switch (r.state) {
    case "unlisted":
    case "waiting": return muted(over ? "Not copied" : "Waiting");
    case "copying": return muted(over ? "Not copied" : r.chunks ? `Copying, ${r.chunks[0]} of ${r.chunks[1]}` : "Copying");
    case "copied": return { text: "Copied", tone: "ok", retry: false };
    case "held": return { text: `Already on ${newMac}`, tone: "ok", retry: false };
    case "failed": return { text: "Didn't finish", tone: "warn", retry };
    case "unsaved": return { text: `Didn't finish. It couldn't be saved on ${newMac}`, tone: "warn", retry };
    case "ask_host": return cant(`Ask the project's Owner to confirm ${newMac}. Older messages may stay on ${oldMac} only`);
    case "removed": return cant(`${NewMac} was removed from the project`);
    case "not_member": return cant("Yoke's server says you're no longer in this project");
    case "other_server": return cant(`This project is on a server ${newMac} doesn't use`);
  }
}

/** "1 of 2 projects copied", or null while there is no list to count. */
export function countWords(v: LinkView): string | null {
  if (v.no_list || !v.rows.length) return null;
  return `${v.copied} of ${v.rows.length} ${v.rows.length === 1 ? "project" : "projects"} copied`;
}

const time = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

/** The window's title and line once a link has ended. */
export function overWords(v: LinkView): { title: string; say: string } {
  const stopped = (say: string) => ({ title: "Linking stopped", say });
  switch (v.over) {
    case "finished": return !v.rows.length ? { title: "Nothing to copy", say: `${v.side === "new" ? "Your other" : "This"} Mac has no projects you were invited to.` }
      : { title: "Your Macs are linked", say: "" };
    case "mismatch": return stopped("The codes don't match. Someone may be in the way.");
    case "by_other": return stopped("Your other Mac ended it.");
    case "not_confirmed": return stopped("The code wasn't confirmed within 5 minutes.");
    case "replaced": return { title: "The code changed", say: "Press Link again, then compare the new code on both Macs." };
    case "no_answer": return stopped("Your other Mac didn't answer in time.");
    case "no_open": return stopped("The two Macs didn't reach each other in time.");
    case "expired": return stopped("A link lasts 30 minutes, and this one's time is up.");
    case "too_many_tries": return stopped("Too many tries. Try again in half an hour.");
    case "too_many_projects": return stopped("You're in more projects than one link can copy.");
    case "unreadable": return stopped("Yoke couldn't read the projects on this Mac.");
    case "locked": return stopped(`3 codes didn't match or weren't confirmed. Try again${v.until ? ` after ${time(v.until)}` : " in an hour"}.`);
    case "count_unreadable": return stopped("Yoke couldn't read your Keychain, so it can't link safely now.");
    case "too_many_codes": return stopped("Too many codes. Close this and start again.");
    case "broken": return stopped("What came from the other Mac couldn't be read.");
    default: return stopped("It was cancelled.");
  }
}
