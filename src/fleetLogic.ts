// What the fleet read (`fleet_read`, src-tauri/src/fleet.rs) says about each Mac, as lines a
// person reads. Unknown stays unknown, never a zero or a missing Mac.

import { beadLabel } from "./boardLogic";

export interface FleetMac {
  host: string;
  problem: string | null;
  agents: { working: number; idle: number; blocked: number; other: number } | null;
  queued: number | null;
  room: number | null;
  capacity: number | null;
  free_memory_percent: number | null;
  idle_cpu_percent: number | null;
  /** Free disk, and what a task that builds wants, in GB; null when it couldn't be read. */
  free_disk_gib: number | null;
  build_disk_gib: number | null;
  /** Tasks, never epics (fleet.rs `in_progress`), its agents hold. */
  claimed: { agent: string; id: string; title: string }[] | null;
  claims_problem: string | null;
}

export interface MacView {
  name: string;
  lines: string[];
  /** Tasks its agents hold, "agent task-id: title". */
  claims: string[];
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** Why a Mac's agents weren't read: fleet.rs's own timeout sentence, else plain words, since the
 *  rest carry the bridge's or ssh's own error text. */
const agentsWhy = (problem: string | null) =>
  problem && /didn't answer within \d+ s$/.test(problem) ? problem : "Yoke couldn't read this Mac's agents";

export function macView(m: FleetMac): MacView {
  const name = m.host === "local" ? "This Mac" : m.host;
  const room = m.room === null
    ? "Room unknown: its load couldn't be read"
    : `Room for about ${m.room} more${m.capacity === null ? "" : ` (runs about ${m.capacity})`}`;
  const load = m.free_memory_percent !== null && m.idle_cpu_percent !== null
    ? `; memory ${Math.round(m.free_memory_percent)}% free, CPU ${Math.round(m.idle_cpu_percent)}% idle`
    : "";
  const lines = [room + load];
  if (m.free_disk_gib !== null && m.build_disk_gib !== null && m.free_disk_gib < m.build_disk_gib) {
    lines.push(`Disk: ${m.free_disk_gib} GB free, needs ${m.build_disk_gib} GB to build`);
  }
  if (!m.agents) {
    lines.push(`Agents unknown: ${agentsWhy(m.problem)}`, "Tasks claimed unknown");
    return { name, lines, claims: [] };
  }
  const c = m.agents;
  const parts = [`${c.working} working`, `${c.idle} idle`, ...(c.blocked ? [`${c.blocked} blocked`] : []), ...(c.other ? [`${c.other} paused or other`] : [])];
  lines.push(`Agents: ${parts.join(", ")}; ${m.queued === null ? "queue unknown" : `${plural(m.queued, "ticket")} queued`}`);
  if (m.claimed === null) {
    lines.push("Tasks claimed unknown: Yoke couldn't read this Mac's tasks");
    return { name, lines, claims: [] };
  }
  lines.push(m.claimed.length ? `Tasks claimed: ${m.claimed.length}` : "Tasks claimed: none");
  return { name, lines, claims: m.claimed.map((t) => `${t.agent} ${beadLabel(t.id, false)}: ${t.title}`) };
}
