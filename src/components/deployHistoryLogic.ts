import { ago } from "../agoLogic";

/** One line of `deploys.jsonl`, as the Mac logs it (`site_deploy::Entry`). */
export interface DeployEntry {
  at: number;
  project: string;
  action: "deploy" | "roll_back" | "take_down";
  url?: string;
  ok: boolean;
  reason?: string;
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

/** "Deployed 3f2a9c4 · Ada · 5 min ago · ydp-….workers.dev": what, at which commit, who, when, where. */
export function historyLine(e: DeployEntry, now: number): string {
  const what = e.commit ? `${DID[e.action]} ${e.commit}` : DID[e.action];
  return [what, e.by, ago(now - e.at * 1000), e.url?.replace(/^https:\/\//, "")].filter(Boolean).join(" · ");
}
