// Each project's agents as Yoke last read them. `state.status` holds the error instead once a Mac
// can't be reached.

import type { AgentState, KitchenStatus, UiError } from "./logic";

const read = new Map<string, readonly AgentState[]>();

/** Keep the agents of a status just read; an error, or no status, leaves the ones kept before. */
export function noteAgents(project: string, status: KitchenStatus | UiError | null) {
  if (status && "agents" in status) read.set(project, status.agents);
}

/** The project's agents as last read; none when they never were. */
export const lastAgents = (project: string): readonly AgentState[] => read.get(project) ?? [];
