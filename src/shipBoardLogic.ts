// The Ship board as `ship_board` answers it, and which of the project's tasks each pull request
// carries. Pure: no DOM, no Tauri.
import { beadReferences } from "./beadReferenceLogic";
import { shippedIn } from "./shipStageLogic";

/** What a column follows: published releases, or a deployment environment by name. */
export interface ShipTarget { kind: "releases" | "environment"; name: string | null }

/** How much of the comparison with the default branch was read. */
export type Compared = "all" | "cut" | "unread";

export interface Shipped {
  state: "known" | "ask" | "nothing" | "failed" | "unread" | "no_repo" | "choice_unread" | "none";
  target: ShipTarget | null;
  chosen: boolean | null;
  tag: string | null;
  sha: string | null;
  at: number | null;
  compared: Compared | null;
}

export interface ShipStage {
  state: "known" | "failed" | "unread";
  name: string;
  sha: string | null;
  at: number | null;
  compared: Compared | null;
}

export interface ShipPr {
  number: number;
  title: string;
  url: string;
  draft: boolean;
  changed_at: number;
  merged_at: number | null;
  column: "open" | "merged" | "stage" | "delivered";
  /** The checks that couldn't be made for a merged one. */
  unknown: ("delivered" | "stage")[];
  /** Every word shaped like a task id, whether or not the project has that task. */
  tasks: { id: string; from: "commit" | "branch" | "description" }[];
  commits_all_read: boolean;
}

export interface ShipBoard {
  /** The repository the board follows; none in `no_repo`. */
  repo: string | null;
  /** The other GitHub repositories found in the project's folder. */
  other_repos: string[];
  read_at: number;
  shipped: Shipped;
  stage: ShipStage | null;
  choices: (ShipTarget & { at: number | null; recommended: boolean })[];
  merged_limit: number | null;
  prs: ShipPr[];
}

/** A task a pull request carries, and where the pull request, or the task, says so. */
export interface PrTask { id: string; from: "commit" | "branch" | "description" | "close_reason" }

/** The project's tasks each pull request carries, by its number, each task once: those it names,
 *  then those whose close reason names it. A word that is no task of the project's is dropped. */
export function prTasks(
  board: Pick<ShipBoard, "repo" | "prs">,
  tasks: readonly { id: string; close_reason?: string | null }[],
): Map<number, PrTask[]> {
  const known = new Set(tasks.map((t) => t.id));
  const carried = new Map(board.prs.map((pr) => [pr.number, new Map<string, PrTask["from"]>()]));
  for (const pr of board.prs) {
    const found = carried.get(pr.number)!;
    for (const word of pr.tasks) {
      const id = beadReferences(word.id, known)[0]?.id;
      if (id && !found.has(id)) found.set(id, word.from);
    }
  }
  const [owner, name] = (board.repo ?? "/").toLowerCase().split("/");
  for (const t of tasks) {
    for (const ref of shippedIn(t.close_reason)) {
      const repo = ref.repo?.toLowerCase();
      if (repo && repo !== name && repo !== `${owner}/${name}`) continue;
      const found = carried.get(ref.number);
      if (found && !found.has(t.id)) found.set(t.id, "close_reason");
    }
  }
  return new Map([...carried].map(([number, found]) => [number, [...found].map(([id, from]) => ({ id, from }))]));
}
