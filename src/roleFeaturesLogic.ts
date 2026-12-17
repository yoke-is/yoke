// What each role in a project sees beyond Build (Chat and Board): one table, so the sidebar,
// the project's bar and the pages agree on it.

/** Who the viewer is in a project: the Mac that runs it, or an invited person's room role. */
export type Access = "host" | "owner" | "collaborator" | "viewer";

export interface Features {
  deploy: boolean;
  shipped: boolean;
  /** People: who's in the project, their roles and their agents. */
  people: boolean;
  library: boolean;
  memory: boolean;
  invite: boolean;
  addAgents: boolean;
}

const HOST: Features = { deploy: true, shipped: true, people: true, library: true, memory: true, invite: true, addAgents: true };

/** An Owner gets what the host gets, except what only the host's Mac can answer: Memory is kept
 *  there and isn't carried over the room, and agents are added there by the host. */
const FEATURES: Record<Access, Features> = {
  host: HOST,
  owner: { ...HOST, memory: false, addAgents: false },
  collaborator: { deploy: false, shipped: false, people: false, library: true, memory: false, invite: false, addAgents: false },
  viewer: { deploy: false, shipped: false, people: false, library: true, memory: false, invite: false, addAgents: false },
};

export const featuresFor = (access: Access): Features => FEATURES[access];
