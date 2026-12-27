import { select, setMode, setView, state } from "../app";
import { setOpen } from "../agentOpen";
import { setAgentsPanelCollapsed } from "./panes";
import { closeThreadLeft } from "../threadOpen";

/** Go to an agent: its project's chat, with the agent's row open in the agents panel. */
export function openAgent(project: string, name: string) {
  setOpen(project, name, true);
  // The row it opens is in the agents panel: a folded panel opens with it.
  setAgentsPanelCollapsed(false);
  closeThreadLeft();
  setMode({ kind: "view" });
  select(project);
  setView("chat");
}

/** Go to a person's page in a project's People, by their `personKey`. */
export function openPerson(project: string, key: string) {
  if (state.selected !== project) select(project);
  setMode({ kind: "people", person: key });
}

/** Go to a person's inbox in a project's People: Yoke › People › Name › Inbox. */
export function openPersonInbox(project: string, key: string) {
  if (state.selected !== project) select(project);
  setMode({ kind: "people", person: key, inbox: true });
}
