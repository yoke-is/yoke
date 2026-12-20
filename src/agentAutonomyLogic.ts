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

/** The level in the agent's row, and where it comes from. */
export const autonomyLine = (a: { level: Level; inherited: boolean }): string =>
  `Autonomy: ${levelName(a.level)}, ${a.inherited ? "from Settings" : "set for this agent"}`;

/** What the agent does with other people's requests, at the level it is at. */
export function requestsLine(level: Level, shown: string, approves: AutonomyPerson[]): string {
  if (level === "yolo") return `${shown} runs other people's requests without asking you. You stay responsible for what it runs.`;
  const through = approves.map((p) => p.name);
  const but = through.length ? ` Requests from ${through.join(", ")} go ahead.` : "";
  return `Other people's requests to ${shown} wait for your Approve in your Inbox.${but}`;
}

/** The setting to save: `choice` "" follows Settings. */
export function settingFor(choice: Level | "", approves: AutonomyPerson[]): AutonomySetting {
  return { ...(choice ? { level: choice } : {}), ...(approves.length ? { approves } : {}) };
}

/** Turning YOLO on needs the owner's tick; keeping it on doesn't. */
export const needsResponsible = (view: AutonomyView, choice: Level | ""): boolean =>
  choice === "yolo" && view.chosen !== "yolo";
