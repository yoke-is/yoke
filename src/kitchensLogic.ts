// Words and status colour for a Kitchens view card (the Rust `KitchenCard`).

export interface KitchenCard {
  host: string;
  name: string;
  folder: string | null;
  projects: { id: string; name: string }[];
  concierge: boolean;
  reach: "ok" | "not_running" | "missing" | "unreachable" | "error";
  problem: string | null;
  sous: string | null;
  sous_blocked: boolean;
  cooks_busy: number;
  cooks_blocked: number;
  cooks_total: number;
  unread: number;
}

/** The status colour: green while working, gray when idle, orange when Yoke can't tell,
 *  red when kitchen holds an agent and a person may have to act. */
export type Tone = "ok" | "idle" | "problem" | "blocked";

export interface CardWords {
  title: string;
  place: string;
  /** The Concierge's state, or why it isn't known. */
  state: string;
  tone: Tone;
  /** Agents and reports; absent when the status couldn't be read. */
  agents: string | null;
  reports: string | null;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function cardWords(c: KitchenCard): CardWords {
  const title = c.projects.length ? c.projects.map((p) => p.name).join(", ") : `Not a project: ${c.name}`;
  const where = c.host === "local" ? "on this Mac" : `on ${c.host}`;
  const place = c.folder ? `${c.folder} ${where}` : where;
  const words = (state: string, tone: Tone): CardWords => ({ title, place, state, tone, agents: null, reports: null });
  switch (c.reach) {
    case "not_running":
      return words("Not running", "idle");
    case "missing":
      return words(`Not found ${where}`, "problem");
    case "unreachable":
      return words(`Can't reach ${c.host}`, "problem");
    case "error":
      return words("Its status couldn't be read", "problem");
  }
  let state: string;
  let tone: Tone;
  if (c.sous === null) [state, tone] = ["No Concierge", "problem"];
  else if (c.sous_blocked) [state, tone] = ["Concierge blocked", "blocked"];
  else if (c.sous === "busy") [state, tone] = ["Concierge working", "ok"];
  else if (c.sous === "idle") [state, tone] = ["Concierge idle", "idle"];
  else [state, tone] = [`Concierge ${c.sous}`, "problem"];
  if (c.cooks_blocked) tone = "blocked";
  const held = c.cooks_blocked ? `, ${c.cooks_blocked} blocked` : "";
  const agents = c.cooks_total ? `${c.cooks_busy} of ${plural(c.cooks_total, "agent", "agents")} working${held}` : "No agents";
  const reports = c.unread ? `${plural(c.unread, "report", "reports")} unread` : "No unread reports";
  return { title, place, state, tone, agents, reports };
}
