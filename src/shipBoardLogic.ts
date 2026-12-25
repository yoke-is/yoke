// The Ship board as `ship_board` answers it, and which of the project's tasks each pull request
// carries. Pure: no DOM, no Tauri.
import { beadNamed } from "./beadReferenceLogic";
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
      const id = beadNamed(word.id, known);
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

/** The columns drawn. A pull request that reached only an added stage is merged and not delivered,
 *  so it is under Merged. */
export type ShipColumn = "open" | "merged" | "delivered";
export const SHIP_COLUMNS: { key: ShipColumn; title: string }[] = [
  { key: "open", title: "Open pull request" },
  { key: "merged", title: "Merged pull request" },
  { key: "delivered", title: "Delivered to production" },
];

/** Each column's pull requests, newest change first. */
export function shipColumns(prs: readonly ShipPr[]): Record<ShipColumn, ShipPr[]> {
  const columns: Record<ShipColumn, ShipPr[]> = { open: [], merged: [], delivered: [] };
  for (const pr of prs) columns[pr.column === "stage" ? "merged" : pr.column].push(pr);
  for (const key of Object.keys(columns) as ShipColumn[]) columns[key].sort((a, b) => b.changed_at - a.changed_at || b.number - a.number);
  return columns;
}

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
export const taskCount = (n: number) => count(n, "task");

/** "3 PRs, 4 tasks": a task in two of them counts once. Without its tasks while they aren't read. */
export function columnCount(prs: readonly ShipPr[], carried: ReadonlyMap<number, readonly PrTask[]> | null): string {
  const tasks = new Set(prs.flatMap((pr) => (carried?.get(pr.number) ?? []).map((t) => t.id)));
  return carried ? `${count(prs.length, "PR")}, ${taskCount(tasks.size)}` : count(prs.length, "PR");
}

/** For each task in several pull requests on the board, how many of them there are and how many merged. */
export function sharedTasks(prs: readonly ShipPr[], carried: ReadonlyMap<number, readonly PrTask[]>): Map<string, { of: number; merged: number }> {
  const all = new Map<string, { of: number; merged: number }>();
  for (const pr of prs) {
    for (const { id } of carried.get(pr.number) ?? []) {
      const at = all.get(id) ?? { of: 0, merged: 0 };
      all.set(id, { of: at.of + 1, merged: at.merged + (pr.column === "open" ? 0 : 1) });
    }
  }
  return new Map([...all].filter(([, at]) => at.of > 1));
}

/** The most delivered pull requests an answer holds; older ones aren't in it. */
export const MOST_DELIVERED = 100;

/** Whether the answer has every pull request merged into the default branch. */
export const allMerged = (board: ShipBoard): boolean =>
  board.merged_limit === null && board.prs.filter((pr) => pr.column === "delivered").length < MOST_DELIVERED;

/** "1 of its 2 PRs is merged", on the card under the open one; under the merged one of two, "its
 *  other PR is open". When older merged ones weren't read, only what the board shows: "in 2 PRs
 *  here, 1 merged". */
export function sharedWords({ of, merged }: { of: number; merged: number }, here: ShipPr["column"], all = true): string {
  if (!all) return `in ${of} PRs here, ${merged} merged`;
  if (merged === of) return `all ${of} of its PRs are merged`;
  if (merged === 0) return `none of its ${of} PRs is merged`;
  if (of === 2 && here !== "open") return "its other PR is open";
  return `${merged} of its ${of} PRs ${merged === 1 ? "is" : "are"} merged`;
}

/** What Delivered follows, in words: "release v1.8.0", "the production deployment of Dec 22". */
function followed(shipped: Shipped): string | null {
  if (shipped.state !== "known" || !shipped.target) return null;
  if (shipped.target.kind === "releases") return shipped.tag ? `release ${shipped.tag}` : "the latest release";
  const day = shipped.at === null ? "" : ` of ${new Date(shipped.at).toLocaleDateString("en-US", { month: "short", day: "numeric" })}`;
  return `the ${shipped.target.name ?? "production"} deployment${day}`;
}

const NAMED: Record<PrTask["from"], string> = {
  commit: "Named in a commit", branch: "Named in the branch", description: "Named in the description", close_reason: "Named in its close reason",
};
/** Where a task and its pull request are tied together, for the task pill's hover. */
export const namedIn = (from: PrTask["from"]): string => NAMED[from];

const CANT_TELL = "Can't tell what's in production";

/** The second line of Delivered: what it follows, or why it follows nothing. */
export function deliveredLine(shipped: Shipped): string {
  const in_ = followed(shipped);
  if (in_) return `In ${in_}`;
  if (shipped.state === "nothing") return "GitHub has no record of a deployment or release here";
  if (shipped.state === "none") return "Not following a deployment or release";
  if (shipped.state === "choice_unread") return "Couldn't read this project's saved choice on this Mac";
  return CANT_TELL;
}

/** Why Delivered can be short of what shipped, though what it follows is known. */
export function comparedLine(shipped: Shipped): string | null {
  if (shipped.state !== "known") return null;
  if (shipped.compared === "cut") return "Too many commits since then to check every PR";
  if (shipped.compared === "unread") return "Couldn't compare it with the default branch";
  return null;
}

/** The second line of Merged, only once it is so for every pull request there. */
export function mergedLine(shipped: Shipped, merged: readonly ShipPr[]): string | null {
  const in_ = followed(shipped);
  return in_ && merged.length && merged.every((pr) => !pr.unknown.includes("delivered")) ? `Not in ${in_}` : null;
}

/** Why a merged pull request isn't known to be delivered or not, though what shipped is known. */
export function unknownWhy(shipped: Shipped, pr: ShipPr): string | null {
  const in_ = followed(shipped);
  if (!in_ || !pr.unknown.includes("delivered")) return null;
  const why = shipped.compared === "cut" ? "there are too many commits since then to check them all"
    : shipped.compared === "unread" ? "the comparison couldn't be read from GitHub"
    : "it merged while this was read, or GitHub names no merge commit for it";
  return `Can't tell if it's in ${in_}: ${why}`;
}

/** The headings' notice when a limit cut the read of merged pull requests off. */
export const limitLine = (limit: number | null): string | null => (limit === null ? null : `From the latest ${limit} merged PRs`);

/** "Read from GitHub 1 minute ago". */
export function readLine(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  const when = minutes < 1 ? "just now" : minutes < 60 ? `${count(minutes, "minute")} ago` : `${count(Math.floor(minutes / 60), "hour")} ago`;
  return `Read from GitHub ${when}`;
}

/** What the header says of the repositories: the one the board follows, and those it leaves out. */
export function repoLines(board: Pick<ShipBoard, "repo" | "other_repos">): { repo: string | null; others: string | null } {
  return { repo: board.repo, others: board.repo && board.other_repos.length ? `Not shown: ${board.other_repos.join(", ")}` : null };
}

/** The message that replaces the columns when no repository could be chosen; its names follow it. */
export function noRepoLine(board: Pick<ShipBoard, "other_repos">): string {
  return board.other_repos.length
    ? "This folder has several repositories and Yoke can't tell which to show"
    : "No GitHub repository in this project's folder";
}
