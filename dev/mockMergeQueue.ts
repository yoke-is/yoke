// The mock page's merge queue: none unless the address has `?queue=1`; `queue=refused|out|unsure|absent|error` show those.
import type { MergeQueue, Queued, QueueJump } from "../src/components/mergeQueueLogic";

const rows: Omit<Queued, "place">[] = [
  { number: 127, title: "Retry failed crawls", author: "sam", state: "checking" },
  { number: 131, title: "Log slow queries", author: "ada", state: "checking" },
  { number: 129, title: "Cache the index", author: "wren", state: "waiting" },
];
const WAIT = 10_000;
let jump: QueueJump | null = null, due = 0;

export function mockMergeQueue(cmd: string, params: URLSearchParams, pr: number): MergeQueue {
  const mode = params.get("queue");
  if (mode === "error") throw { kind: "failed", message: "Couldn't reach GitHub." };
  if (!mode || mode === "absent") return { repository: "hooli/search", queue: null, absent: true, failed: false, jump: null };
  if (cmd === "merge_queue_jump") {
    due = Date.now() + WAIT;
    jump = { number: pr, by: "Andi", at: Date.now(), step: "waiting" };
  } else if (cmd === "merge_queue_undo") jump = null;
  if (jump?.step === "waiting" && Date.now() >= due) {
    const i = rows.findIndex(r => r.number === jump!.number);
    if (mode === "refused") jump = { ...jump, at: Date.now(), step: "refused", why: "It has new commits since Jump queue was pressed, so nothing changed." };
    else {
      const [row] = rows.splice(i, 1);
      const lost = mode === "out" || mode === "unsure" ? mode : null;
      if (!lost) rows.unshift({ ...row, state: "checking" });
      jump = { ...jump, at: Date.now(), step: lost ?? "front" };
    }
  }
  return { repository: "hooli/search", absent: false, failed: false,
    queue: rows.map((r, i) => ({ ...r, place: i + 1 })),
    jump: jump && (jump.step === "waiting" ? { ...jump, left_ms: Math.max(0, due - Date.now()) } : { ...jump }) };
}
