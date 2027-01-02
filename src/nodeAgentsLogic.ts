// The Agents panel's list of this Mac's node agents: what each one's state reads as.

/** One agent as the node's `agent.list` gives it. */
export interface NodeAgent {
  id: string;
  name: string;
  life: string;
  runtime?: string;
  /** The tag its spawn was started with; none for one saved before each spawn had its own. */
  tag?: string;
  /** Its last Stop left something of it, perhaps suspended. */
  unstopped?: boolean;
  at: number;
}

/** The words and colour for an agent's state. One still running from before the node restarted
 *  is listed as running, so it keeps its Stop, until nothing in its session runs. */
export function nodeLife(life: string): { word: string; color: "green" | "amber" | "gray" } {
  switch (life) {
    case "running":
      return { word: "Running", color: "green" };
    // Running by the node's word, but a Stop that failed may have left it suspended.
    case "unstopped":
      return { word: "Didn't stop: press Stop again", color: "amber" };
    case "starting":
      return { word: "Starting", color: "amber" };
    case "stopped":
      return { word: "Stopped", color: "gray" };
    case "exited":
      return { word: "Ended", color: "gray" };
    case "unconfirmed":
      return { word: "May not have started", color: "gray" };
    // The node didn't answer its last read, so what it said before may no longer hold.
    case "unanswered":
      return { word: "Node not answering", color: "gray" };
    default:
      return { word: "State unknown", color: "gray" };
  }
}

/** Whether the agent ended, by itself or by a Stop. */
export const ended = (a: NodeAgent): boolean => a.life === "exited" || a.life === "stopped";

/** Whether Stop has anything of the agent's to end: one still starting is ended once spawned, and
 *  one that may not have started may have left processes, which Stop finds by their tag. Without
 *  a tag of its own, Stop can't find them. */
export function stoppable(a: NodeAgent): boolean {
  return a.life === "running" || a.life === "starting" || (a.life === "unconfirmed" && !!a.tag);
}

/** What a Stop of `name` did, from the outcome the node gave for it. `cancelled` ended the running
 *  agent, or what it left running, and `already_finished` only what an exited one left behind, or
 *  found nothing left of a running one or of one that may not have started. Any other outcome
 *  ended nothing of an agent
 *  that started, so it may still run. */
export function stopOutcome(name: string, outcome: string): string {
  switch (outcome) {
    case "cancelled":
      return `Stopped ${name} and everything it started.`;
    case "already_finished":
      return `${name} wasn't running.`;
    case "not_found":
      return `This Mac's node has no record of ${name}, so this Stop ended nothing and ${name} may still run.`;
    case "unconfirmed":
      return `This Mac's node lost track of ${name} while starting it, so this Stop ended nothing and ${name} may still run.`;
    default:
      return `This Mac's node didn't say what this Stop did, so ${name} may still run.`;
  }
}

/** How far the work of a project's agents is saved to its git remote, as the node says it. */
export interface NodeBackup {
  /** A remote anyone may read, which the owner hasn't answered about yet. */
  ask?: string | null;
  /** One they said no to. */
  refused?: string | null;
  /** One they said yes to. */
  public?: string | null;
  /** One it goes to with no question: only those let in can read it. Not said by an older node. */
  saved?: string | null;
  not_saved?: { task: string; name: string; why: string }[];
}

/** What the section says about saving agents' work: the question, or the answer with its undo. */
export function backupChoice(b: NodeBackup): { text: string; remote: string; actions: { label: string; allow: boolean }[] } | null {
  if (b.ask) {
    return {
      text: `Save what is committed in agents' folders to ${b.ask} as they work? Check the address: anyone may be able to read it, or an agent may have set it. Any commits of yours it is built on go too. Recommended if it is this project's own and its code is public anyway: another agent can then go on from where one stopped.`,
      remote: b.ask,
      actions: [{ label: "Save them there", allow: true }, { label: "Don't save", allow: false }],
    };
  }
  if (b.refused) {
    return { text: `What is committed in agents' folders isn't saved to ${b.refused}, as you chose.`, remote: b.refused, actions: [{ label: "Save them there", allow: true }] };
  }
  if (b.public) {
    return {
      text: `What is committed in agents' folders is saved to ${b.public}, with any commits of yours it is built on, where anyone may be able to read it.`,
      remote: b.public,
      actions: [{ label: "Stop saving", allow: false }],
    };
  }
  if (b.saved) {
    return {
      text: `What is committed in agents' folders is saved to ${b.saved}, with any commits of yours it is built on.`,
      remote: b.saved,
      actions: [{ label: "Stop saving", allow: false }],
    };
  }
  return null;
}
