// What the paired Mac has said, as the app core keeps it: followed through its `control`
// events and read once at the start, so a page that opened late still shows all of it.

import type { PhoneInboxItem } from "../phoneInboxLogic";
import type { Account } from "./accountLogic";

/** One project in the Mac's roster. */
export interface Project {
  id: string;
  name: string;
  /** Null when the Mac couldn't read the project's agents. */
  agents: unknown[] | null;
  error?: string | null;
}

export interface Ask {
  id: string;
  project: string;
  question: string;
  agent?: string;
}

/** The app core's copy (`control_state`, and the `control` event). */
export interface Mirror {
  /** Missing/null on an older Mac or before its Inbox has been read. */
  inbox?: PhoneInboxItem[] | null;
  inbox_owner?: string | null;
  /** Snapshots read by the Mac after these completed commands. */
  inbox_receipts?: string[];
  /** Goes up on every change. */
  version: number;
  /** Null until the Mac has sent its roster. */
  projects: Project[] | null;
  boards: Record<string, unknown>;
  threads: Record<string, unknown[]>;
  asks: Ask[];
}

/** Only the signed-in owner sees this control room's cached Inbox. */
export function inboxFor(account: Account | null, mirror: Mirror | null): PhoneInboxItem[] | null {
  return account?.kind === "signed_in" && mirror?.inbox_owner === account.person.sub ? mirror.inbox ?? null : null;
}

export interface ControlDeps {
  /** Subscribe to the core's `control` events; resolves once subscribed. */
  listen: (on: (m: Mirror) => void) => Promise<unknown>;
  read: () => Promise<Mirror>;
  apply: (m: Mirror) => void;
}

/** Subscribe first, then read; whichever copy is newer wins, whatever order they land in. */
export async function followControl(d: ControlDeps): Promise<void> {
  let shown = -1;
  const take = (m: Mirror) => {
    if (m.version <= shown) return;
    shown = m.version;
    d.apply(m);
  };
  await d.listen(take);
  take(await d.read());
}

/** A project's line: its name and how many agents it has, or why that isn't known. */
export function projectLine(p: Project): { name: string; detail: string } {
  if (!p.agents) return { name: p.name, detail: "Agents couldn't be read" };
  const n = p.agents.length;
  return { name: p.name, detail: n === 0 ? "No agents" : n === 1 ? "1 agent" : `${n} agents` };
}

/** An ask's line: the question, and where it is waiting. */
export function askLine(a: Ask, projects: Project[] | null): { question: string; where: string } {
  const project = projects?.find((p) => p.id === a.project)?.name ?? a.project;
  return { question: a.question, where: a.agent ? `${project}, ${a.agent}` : project };
}
