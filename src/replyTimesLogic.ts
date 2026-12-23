/** `message_timing_read`: how long the last day's messages took to reach each stage. */
export interface ReplyTimes {
  messages: number;
  stages: { stage: string; count: number; median_ms: number; p95_ms: number }[];
  stand_in: number;
  raced: number;
}

const NAMES: Record<string, string> = {
  received: "Received",
  given: "Front line has it",
  first_words: "First reply",
  decided: "Decided",
  handoff_saved: "Handed off",
  picked_up: "Picked up",
  answered: "Full answer",
};

/** A wait, short enough for the panel's narrow table: tenths under ten seconds, where they matter. */
export function wait(ms: number): string {
  if (ms < 9_950) return `${(ms / 1000).toFixed(1)}s`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

export function stageRows(times: ReplyTimes) {
  return times.stages.filter((s) => NAMES[s.stage]).map((s) => ({ name: NAMES[s.stage], median: wait(s.median_ms), p95: wait(s.p95_ms), count: s.count }));
}
