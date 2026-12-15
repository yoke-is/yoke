// Words for moving a project to its own kitchen ("its own team"), and for undoing it.
import type { KitchenRef, Project } from "./logic";

/** What Yoke did to a project on the person's behalf (the Rust `ProjectAction`). */
export interface ProjectAction {
  id: string;
  at: number;
  project: string;
  kind: "added" | "own_team";
  summary: string;
  before?: KitchenRef;
  after: KitchenRef;
  undone: boolean;
  dismissed?: boolean;
}

/** What Undo will do, so the person knows before pressing it. */
export function undoHint(a: ProjectAction, projects: Project[]): string {
  if (a.kind === "added") return "Undo removes it from Yoke. Its folder, swarm and beads stay.";
  const was = projects.find((x) => x.id !== a.project && a.before && x.kitchen.host === a.before.host && x.kitchen.name === a.before.name);
  return `Undo moves it back to ${was?.name ?? a.before?.name ?? "the shared"}'s Concierge. The new one keeps running.`;
}

/** The line for a project whose separation the person undid, so it shares that swarm by choice. */
export function sharingNote(a: ProjectAction, projects: Project[]): string {
  const was = projects.find((x) => x.id !== a.project && a.before && x.kitchen.host === a.before.host && x.kitchen.name === a.before.name);
  return `Shares ${was?.name ?? a.before?.name ?? "another project"}'s swarm.`;
}
