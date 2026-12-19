// The Agents panel's list of this Mac's node agents: what each one's state reads as.

/** One agent as the node's `agent.list` gives it. */
export interface NodeAgent {
  id: string;
  name: string;
  life: string;
  runtime?: string;
  at: number;
}

/** The words and colour for an agent's state. One still running from before the node restarted
 *  is listed as running, so it keeps its Stop, until nothing in its session runs. */
export function nodeLife(life: string): { word: string; color: "green" | "amber" | "gray" } {
  switch (life) {
    case "running":
      return { word: "Running", color: "green" };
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

/** Whether Stop has anything of the agent's to end: one still starting is ended once spawned. */
export function stoppable(a: NodeAgent): boolean {
  return a.life === "running" || a.life === "starting";
}

/** What a Stop of `name` did, from the outcome the node gave for it. Only `cancelled` ended
 *  anything; an outcome this app doesn't know isn't taken for one that ended the agent. */
export function stopOutcome(name: string, outcome: string): string {
  switch (outcome) {
    case "cancelled":
      return `Stopped ${name} and everything it started.`;
    case "already_finished":
      return `${name} wasn't running.`;
    case "not_found":
      return `This Mac's node has no record of ${name}, so this Stop ended nothing.`;
    case "unconfirmed":
      return `This Mac's node restarted before it saved that ${name} started, so this Stop ended nothing and ${name} may still run.`;
    default:
      return `This Mac's node didn't say what this Stop did, so ${name} may still run.`;
  }
}
