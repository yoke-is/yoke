import type { KitchenStatus } from "./logic";
import { hasWork, restartsItself } from "./agentLogic";

/** A snapshot explanation, never a claim that Kitchen accepted or refused a task.
 *  Busy agents may queue work and the Concierge may add an agent, so this does not
 *  disable requests or change the task's status. */
export function taskStartReason(status: unknown): string | null {
  if (!status || typeof status !== "object" || !("agents" in status) || !Array.isArray(status.agents)) {
    return "Agent availability is unknown. Check the agents panel or ask the Concierge.";
  }
  const cooks = (status as KitchenStatus).agents.filter((a) => a.role !== "sous");
  if (!cooks.length) return "This project has no agents yet. Ask the Concierge to add an agent.";
  if (cooks.some((a) => a.state === "idle" && !a.blocked && !hasWork(a))) return null;
  if (cooks.every((a) => a.state === "stopped")) return "All agents are stopped. Resume the swarm before starting work.";
  if (cooks.every((a) => !!a.blocked && !restartsItself(a))) return "All agents are blocked right now. Check the agents panel for what they need.";
  if (cooks.every(hasWork)) return "All agents are busy right now. The Concierge can queue the start request.";
  return "No agent is free right now. Check the agents panel or ask the Concierge to queue this task.";
}
