// Pure logic for the agent-sessions line in Settings. No DOM, no Tauri.

/** What one round did for a project, as the core reports it. */
export interface SessionTick {
  lines: number;
  sent: number;
  found: number;
  sent_today: number;
  day_cap: number;
  errors: string[];
  dropped?: number;
}

/** "312 of 600 reads reserved today." plus the first error, or that sending stopped for the day. */
export function sessionsLine(t: SessionTick): string {
  const parts = t.day_cap > 0 ? [`${t.sent_today} of ${t.day_cap} reads reserved today.`] : [];
  if (t.day_cap > 0 && t.sent_today >= t.day_cap) parts.push("The rest wait until tomorrow (UTC).");
  if (t.dropped) parts.push(`${t.dropped} lines were discarded; those lines will not be sent again.`);
  if (t.errors.length) parts.push(`The last round hit ${t.errors.length === 1 ? "a problem" : `${t.errors.length} problems`}: ${t.errors[0]}`);
  return parts.join(" ");
}
