// Another of the person's Macs is listed in the panel of every project this Mac hosts, so what its
// agents open (a live screen, a task, Instructions or Autonomy) can lay over that project's window.
import { state } from "../app";
import { isRemoteAgent, type Project } from "../logic";
import { isGuestIn } from "../role";

/** The Mac `id` names, while it may show over the project on screen; null for any other project. */
export function macOverChat(id: string): Project | null {
  const mac = state.projects.find((p) => p.id === id);
  return mac && isRemoteAgent(mac) && !!state.selected && !isGuestIn(state.selected) ? mac : null;
}
