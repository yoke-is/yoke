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

/** Whose Concierge `p` shares: the other project on its kitchen, else the kitchen's name. */
export function sharer(p: Project, projects: Project[]): string {
  const o = projects.find((x) => x.id !== p.id && x.kitchen.host === p.kitchen.host && x.kitchen.name === p.kitchen.name);
  return o?.name ?? p.kitchen.name;
}

export function offerText(p: Project, projects: Project[]): string {
  return `${p.name} shares ${sharer(p, projects)}'s Concierge. With its own, it gets its own agents, beads and thread.`;
}

/** The confirm sheet: everything the action does, and what it leaves. */
export function confirmText(p: Project, projects: Project[]): string {
  return `This starts a new Concierge for ${p.name} in ${p.folder}, and sets up beads there if it has none. Your thread stays. Work already filed in ${sharer(p, projects)}'s beads stays there.`;
}

/** What Undo will do, so the person knows before pressing it. */
export function undoHint(a: ProjectAction, projects: Project[]): string {
  if (a.kind === "added") return "Undo removes it from Yoke. Its folder, Concierge and beads stay.";
  const was = projects.find((x) => x.id !== a.project && a.before && x.kitchen.host === a.before.host && x.kitchen.name === a.before.name);
  return `Undo moves it back to ${was?.name ?? a.before?.name ?? "the shared"}'s Concierge. The new one keeps running.`;
}

/** The projects' kitchens, as one string: when it changes, whether each project shares
 *  a Concierge may have changed too. */
export function projectsKey(projects: Project[]): string {
  return projects.map((p) => `${p.id}=${p.kitchen.host}/${p.kitchen.name}`).join(",");
}
