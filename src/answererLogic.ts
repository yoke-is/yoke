// Who an answer in the chat is from, when it doesn't say. A message to a project's lead keeps the
// label it was sent with, which is the project's name while its lead has none.
import { conciergeName } from "./agentLogic";
import { HELP, isHelpTurn } from "./help";
import type { Project } from "./logic";
import type { Turn } from "./thread";

type Named = Pick<Project, "id" | "name" | "chief">;

/** The project whose lead answers `t` in `here`'s chat; undefined for an agent, a bot, Help or a project that is gone. */
function leadsProject(t: Turn, here: string, projects: readonly Named[]): Named | undefined {
  if (isHelpTurn(t) || t.bot || t.cook) return undefined;
  return projects.find((p) => p.id === (t.posted ? here : t.to));
}

/** Who answers `t`: the agent or bot it went to, else its project's lead (the label, if that project is gone). */
export function answerer(t: Turn, here: string, projects: readonly Named[]): string {
  const project = leadsProject(t, here, projects);
  return project ? conciergeName(project) : isHelpTurn(t) ? HELP : t.label || "Concierge";
}

/** [`answerer`] where nothing else says which project the answer came from: another project's lead
 *  with no name has its project after it, so two of them can be told apart. */
export function answererApart(t: Turn, here: string, projects: readonly Named[]): string {
  const project = leadsProject(t, here, projects);
  const name = answerer(t, here, projects);
  return project && project.id !== here && !project.chief?.trim() ? `${name} (${project.name})` : name;
}

/** Every name an answer from `t`'s lead may be signed with: today's, and those saved before. None for a bot. */
export function leadNames(t: Turn, here: string, projects: readonly Named[]): string[] {
  if (t.bot) return [];
  const project = projects.find((p) => p.id === (t.posted ? here : t.to));
  return ["Concierge", ...(project ? [conciergeName(project), project.name] : []), ...(t.cook ? [] : [t.label])];
}
