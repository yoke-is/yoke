// Words for moving a project to its own kitchen ("its own team"), and for undoing it.
import { withoutAgents, type KitchenRef, type Project } from "./logic";

/** What Yoke did to a project on the person's behalf (the Rust `ProjectAction`). */
export interface ProjectAction {
  id: string;
  at: number;
  project: string;
  kind: "added" | "own_team" | "claude_pointer" | "codex_hooks";
  summary: string;
  before?: KitchenRef;
  after: KitchenRef;
  /** The file it wrote or removed, for an action that did. */
  file?: string;
  undone: boolean;
  dismissed?: boolean;
}

/** Whether it changed one file in the folder: closed or undone, it gives an earlier action's Undo the slot back. */
export const changedOneFile = (a: Pick<ProjectAction, "kind">): boolean => a.kind === "claude_pointer" || a.kind === "codex_hooks";

/** What Undo will do, so the person knows before pressing it. */
export function undoHint(a: ProjectAction, projects: Project[]): string {
  if (a.kind === "added") return "Undo removes it from Yoke. Its folder, swarm and beads stay.";
  if (a.kind === "claude_pointer") return "Undo deletes that CLAUDE.md while it still holds just that line.";
  if (a.kind === "codex_hooks") return "Undo puts it back, and Yoke leaves it there.";
  if (a.before && withoutAgents({ kitchen: a.before })) return "Undo leaves the project without agents. The ones that started keep running.";
  const was = projects.find((x) => x.id !== a.project && a.before && x.kitchen.host === a.before.host && x.kitchen.name === a.before.name);
  return `Undo moves it back to ${was?.name ?? a.before?.name ?? "the shared"}'s Concierge. The new one keeps running.`;
}

/** The line for a project whose separation the person undid, so it shares that swarm by choice. */
export function sharingNote(a: ProjectAction, projects: Project[]): string {
  const was = projects.find((x) => x.id !== a.project && a.before && x.kitchen.host === a.before.host && x.kitchen.name === a.before.name);
  return `Shares ${was?.name ?? a.before?.name ?? "another project"}'s swarm.`;
}

/** Add agent's offer, for a Claude agent in a project whose folder has AGENTS.md and no CLAUDE.md. */
export const CLAUDE_POINTER = {
  why: "Claude agents read CLAUDE.md, not AGENTS.md, and this project's folder has only AGENTS.md.",
  button: "Point CLAUDE.md at AGENTS.md",
  busy: "Writing…",
  done: "Wrote CLAUDE.md with one line, @AGENTS.md. Undo is at the top of the project's chat.",
};
