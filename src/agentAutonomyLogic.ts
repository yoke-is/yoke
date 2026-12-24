// An agent's own autonomy (`agent_autonomy.rs`): its level, and whose requests go ahead without
// its owner's Approve.

export type Level = "intern" | "apprentice" | "teammate" | "senior" | "yolo";

export interface AutonomyPerson { id: string; name: string }

export interface AutonomyView {
  level: Level;
  chosen: Level | null;
  follows: Level;
  approves: AutonomyPerson[];
  version: number;
}

export interface AutonomySetting { level?: Level; approves?: AutonomyPerson[] }

export const LEVELS: { key: Level; name: string }[] = [
  { key: "intern", name: "Intern" },
  { key: "apprentice", name: "Apprentice" },
  { key: "teammate", name: "Teammate" },
  { key: "senior", name: "Senior" },
  { key: "yolo", name: "YOLO" },
];

export const levelName = (l: Level): string => LEVELS.find((x) => x.key === l)?.name ?? l;

/** What the agent does with other people's requests, at the level it is at while Settings is at `follows`. */
export function requestsLine(level: Level, follows: Level, shown: string, approves: AutonomyPerson[]): string {
  const through = approves.map((p) => p.name);
  const but = through.length ? ` Requests from ${through.join(", ")} go ahead.` : "";
  if (level === "yolo" && follows === "yolo") return `${shown} runs Admins' requests without asking you. Team leads' and Collaborators' wait for your Approve in your Inbox.${but} You stay responsible for what it runs.`;
  const until = level === "yolo" ? " while Settings is below YOLO" : "";
  return `Other people's requests to ${shown} wait for your Approve in your Inbox${until}.${but}`;
}

/** The setting to save: `choice` "" follows Settings. */
export function settingFor(choice: Level | "", approves: AutonomyPerson[]): AutonomySetting {
  return { ...(choice ? { level: choice } : {}), ...(approves.length ? { approves } : {}) };
}

/** Turning YOLO on needs the owner's tick; keeping it on doesn't. */
export const needsResponsible = (view: AutonomyView, choice: Level | ""): boolean =>
  choice === "yolo" && view.chosen !== "yolo";
