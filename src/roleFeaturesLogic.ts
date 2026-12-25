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

/** An Owner gets what the host gets. Their Memory is what the host's Memory found, read from the
 *  host's app over the room; an Owner's new agent is started by the host's app, on the host's Mac.
 *  A Collaborator's or Viewer's People is read-only, from the names and roles the host's app sends. */
const FEATURES: Record<Access, Features> = {
  host: HOST,
  owner: HOST,
  collaborator: { deploy: false, shipped: false, people: true, library: true, memory: false, invite: false, addAgents: false },
  viewer: { deploy: false, shipped: false, people: true, library: true, memory: false, invite: false, addAgents: false },
};

/** A project on the server has its chat, channels and Board there; the rest is kept on a Mac so far. */
export const ON_SERVER: Features = { deploy: false, shipped: false, people: false, library: false, memory: false, invite: false, addAgents: false };

export const featuresFor = (access: Access): Features => FEATURES[access];
