import { ago } from "../agoLogic";
import { spelled } from "../spelledName";

/** One line of `deploys.jsonl`, as the Mac logs it (`site_deploy::Entry`). */
export interface DeployEntry {
  at: number;
  project: string;
  action: "deploy" | "roll_back" | "take_down";
  url?: string;
  ok: boolean;
  stopped?: boolean; reason?: string;
  undo?: string;
  skipped?: string[];
  by?: string;
  commit?: string;
}

const DID: Record<DeployEntry["action"], string> = {
  deploy: "Deployed",
  roll_back: "Rolled back to the upload before",
  take_down: "Taken down",
};

/** Whether the rollback at `history[i]` (newest first) is on the older upload. Rolling back again
 * returns to the newer upload, so in a run of rollbacks the first goes back, the second returns,
 * and so on. */
function onOlder(history: DeployEntry[], i: number): boolean {
  let run = 0;
  while (history[i + run]?.action === "roll_back") run++;
  return run % 2 === 1;
}

/** Whether Roll back would now undo a rollback, returning to the newer upload. */
export function undoesRollBack(history: DeployEntry[]): boolean {
  return onOlder(history, 0);
}

/** Each line of a history listed newest first. */
export function historyLines(history: DeployEntry[], now: number): string[] {
  return history.map((e, i) => historyLine(e, now, e.action === "roll_back" && !onOlder(history, i) ? "Back to the newer upload" : undefined));
}

/** "Deployed 3f2a9c4 · Ada · 5 min ago · ydp-….workers.dev": what, at which commit, who, when, where. */
export function historyLine(e: DeployEntry, now: number, did = DID[e.action]): string {
  const what = e.commit ? `${did} ${e.commit}` : did;
  return [what, spelled(e.by ?? ""), ago(now - e.at * 1000), e.url?.replace(/^https:\/\//, "")].filter(Boolean).join(" · ");
}
