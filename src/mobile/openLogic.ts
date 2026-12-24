// A message link that opened the app: where the page is on the way to that message.

import type { Mirror } from "./controlLogic";
import type { Link } from "./shellLogic";
import { canStop } from "./stopLogic";

/** The two ids a message link names (src-tauri-ios/src/opened.rs). */
export interface MessageLink {
  project: string;
  message: string;
}

export type Step =
  /** The phone has the project: open its chat at the message. */
  | { kind: "open" }
  /** Not there yet; it opens by itself once the phone can. */
  | { kind: "wait"; line: string }
  /** The Mac doesn't have the project. */
  | { kind: "missing"; line: string };

export function nextStep(to: MessageLink, link: Link, control: Mirror | null): Step {
  if (link.kind === "unpaired") return { kind: "wait", line: "To open that message, pair this phone with the Mac it's on." };
  const mac = link.mac;
  // Signed out, someone else's Mac and the like: the page under this line says what to do.
  if (!canStop(link)) return { kind: "wait", line: `That message opens here once this phone can reach ${mac}.` };
  if (control?.projects?.some((p) => p.id === to.project)) return { kind: "open" };
  // Only the Mac's own list says a project isn't there.
  if (!control?.projects || link.kind !== "connected") return { kind: "wait", line: `That message opens here once ${mac} answers.` };
  return { kind: "missing", line: `That message is in a project that isn't in Yoke on ${mac}.` };
}
