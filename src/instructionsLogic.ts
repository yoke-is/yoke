// What the agent instructions dialog says: editing an agent's own instructions, or resetting
// them to the default from Settings.

/** `agent_instructions`: the agent's own text, or the default to start an edit from. */
export interface AgentInstructions {
  text: string;
  /** The agent has text of its own. */
  own: boolean;
  /** When a saved change reaches the agent. */
  applies: string;
  /** Why this agent's instructions can't be changed here, when they can't. */
  locked: string | null;
}

export interface InstructionsCopy {
  title: string;
  lead: string;
  save: string;
}

export function instructionsCopy(shown: string, reset: boolean, got: AgentInstructions | null): InstructionsCopy {
  if (reset)
    return {
      title: `Reset ${shown}'s instructions`,
      lead: `Replaces ${shown}'s instructions with Settings defaults.`,
      save: "Reset",
    };
  return {
    title: `Instructions for ${shown}`,
    lead: !got || got.own ? `${shown}'s own instructions.` : "No custom instructions; copy of Settings defaults.",
    save: "Save",
  };
}
