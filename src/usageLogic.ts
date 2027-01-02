// Which of Yoke's features a person used, for the anonymous counts (src-tauri/src/usage.rs). Only
// names from these lists are ever passed on: no argument, result or text of a command is.
import type { Mode } from "./app";
import type { Problem } from "./called";
import type { View } from "./context";

export type Page = View | "inbox" | "people" | "settings";

/** What a command that went through counts as, where only the person sets it off and once for each
 *  time; every other command counts as nothing. What else is counted says so itself (`used`). */
const FEATURES: Readonly<Record<string, string>> = {
  dm_send: "direct_message_sent",
  support_dm_send: "direct_message_sent",
  screenshot_take: "screenshot_taken",
  selection_capture: "screenshot_taken",
  short_clip_record: "short_recorded",
  add_project: "project_added",
  agent_hire: "agent_added",
  node_agent_start: "agent_added",
  guest_hire: "agent_added",
  agent_retire: "agent_retired",
  bead_set_priority: "task_changed",
  accountable_set: "task_changed",
  library_add: "library_item_added",
  library_add_attachment: "library_item_added",
  library_add_sketch: "sketch_attached",
  memory_save: "memory_saved",
  room_invite: "person_invited",
  room_invite_email: "person_invited",
  room_link: "person_invited",
  guest_invite: "person_invited",
  item_share_create: "item_link_made",
  site_deploy: "preview_deployed",
  resume_all: "stop_used",
};

const field = (result: unknown, name: string) => (result as Record<string, unknown> | null)?.[name];
/** Commands that also go through when nothing came of them, and which answers say something did. */
const HAPPENED: Readonly<Record<string, (result: unknown) => boolean>> = {
  // Esc in the picker takes nothing, and a sketch already kept adds nothing.
  screenshot_take: Boolean,
  library_add_sketch: Boolean,
  agent_hire: (r) => field(r, "state") === "hired",
  // Otherwise it waits for the project's owner.
  guest_hire: (r) => field(r, "state") === "added" || field(r, "state") === "starting",
  site_deploy: (r) => field(r, "ok") === true,
  accountable_set: (r) => field(r, "changed") !== false,
  // A role that has a live link gets the same one again, with no count of who joined.
  room_link: (r) => field(r, "joined") !== null,
  // The link's address comes first, and the same command then sends the item behind it.
  item_share_create: (r) => field(r, "sending") !== true,
};

export function featureOf(cmd: string, result: unknown): string | null {
  if (Object.hasOwn(HAPPENED, cmd) && !HAPPENED[cmd](result)) return null;
  return Object.hasOwn(FEATURES, cmd) ? FEATURES[cmd] : null;
}

/** What went wrong when a command answered that it did not work. One that threw says so in `call`. */
export const problemOf = (cmd: string, result: unknown): Problem | null => (cmd === "site_deploy" && field(result, "ok") !== true ? "deploy_failed" : null);

/** What picking the section of Settings with this heading counts as. The Mac takes only the ones it knows. */
export const settingsFeature = (heading: string) => `settings_${heading.toLowerCase().replace(/[^a-z0-9]+/g, "_")}`;

/** The page on screen, or none while adding a project, or where a project's page would be and
 *  there is no project (`hasProject`). */
export function pageOf(mode: Mode, view: View, hasProject: boolean): Page | null {
  // A project is renamed in the sidebar, beside the page that is open.
  if (mode.kind === "view" || mode.kind === "rename") return hasProject ? view : null;
  if (mode.kind === "inbox" || (mode.kind === "people" && mode.inbox)) return "inbox";
  return mode.kind === "people" || mode.kind === "settings" ? mode.kind : null;
}

const KINDS = ["claude", "codex", "gemini", "antigravity", "grok"];

/** How many agents the projects list, and which of the known kinds run them. Each status comes with
 *  the Mac its swarm is on: projects that share a swarm each list the same agents, counted once. */
export function agentsSeen(statuses: Iterable<readonly [host: string | undefined, status: unknown]>): { agents: number; agentKinds: string[] } {
  const kinds = new Set<string>();
  const agents = new Set<string>();
  for (const [host, s] of statuses) {
    const swarm = s as { kitchen_id?: string; agents?: { name: string; backend?: string | null }[] } | null;
    if (!Array.isArray(swarm?.agents)) continue;
    for (const a of swarm.agents) {
      agents.add(JSON.stringify([host, swarm.kitchen_id, a.name]));
      if (a.backend && KINDS.includes(a.backend)) kinds.add(a.backend);
    }
  }
  return { agents: agents.size, agentKinds: [...kinds].sort() };
}
