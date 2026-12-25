import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import fixture from "../test-fixtures/ship-board.json";
import {
  allMerged, columnCount, comparedLine, deliveredLine, limitLine, mergedLine, noRepoLine, prTasks, readLine, repoLines, sharedTasks,
  sharedWords, shipColumns, unknownWhy, type ShipBoard, type ShipPr,
} from "./shipBoardLogic";

// The same file `ship_board`'s Rust test reads and writes back.
const board = fixture as ShipBoard;
const pr = (number: number, ...tasks: string[]): ShipBoard["prs"][number] => ({ ...board.prs[0], number, tasks: tasks.map((id) => ({ id, from: "commit" as const })) });

describe("the tasks a pull request carries", () => {
  it("are the project's own, by either way of writing one, from the shared answer", () => {
    const tasks = [{ id: "notes-a1b2" }, { id: "notes-a1b2.3" }, { id: "notes-p9rt" }, { id: "notes-zzzz" }];
    expect([...prTasks(board, tasks)]).toEqual([
      [412, [{ id: "notes-a1b2", from: "commit" }, { id: "notes-a1b2.3", from: "branch" }]],
      [398, []],
      [395, [{ id: "notes-p9rt", from: "description" }]],
      // It names task-d4rk, which this project doesn't have.
      [390, []],
    ]);
  });

  it("show once, however often and by whatever name they are found", () => {
    const found = prTasks({ repo: "acme/notes", prs: [pr(7, "task-a1b2", "notes-a1b2")] }, [{ id: "notes-a1b2", close_reason: "Merged in #7" }]);
    expect(found.get(7)).toEqual([{ id: "notes-a1b2", from: "commit" }]);
  });

  it("include a task whose close reason names it, in this repository only", () => {
    const tasks = [
      { id: "notes-aa", close_reason: "Merged in #7" },
      { id: "notes-bb", close_reason: "https://github.com/Acme/Notes/pull/7" },
      { id: "notes-cc", close_reason: "https://github.com/acme/site/pull/7" },
      { id: "notes-dd", close_reason: "Merged in #8" },
      { id: "notes-ee", close_reason: null },
    ];
    expect(prTasks({ repo: "acme/notes", prs: [pr(7)] }, tasks).get(7)).toEqual([
      { id: "notes-aa", from: "close_reason" },
      { id: "notes-bb", from: "close_reason" },
    ]);
  });

  it("can be in two pull requests", () => {
    const found = prTasks({ repo: "acme/notes", prs: [pr(7, "notes-aa"), pr(8, "notes-aa")] }, [{ id: "notes-aa" }]);
    expect([...found.values()].map((t) => t.length)).toEqual([1, 1]);
  });
});

const known = board.shipped;
const merged = (more: Partial<ShipPr>): ShipPr => ({ ...board.prs[1], ...more });

describe("the columns", () => {
  const prs = [
    { ...board.prs[0], number: 1, column: "open", changed_at: 10 },
    { ...board.prs[0], number: 2, column: "open", changed_at: 30 },
    { ...board.prs[0], number: 3, column: "stage", changed_at: 20 },
    { ...board.prs[0], number: 4, column: "delivered", changed_at: 5 },
  ] as ShipPr[];

  it("hold every pull request once, newest change first, with one only on a stage under Merged", () => {
    const by = shipColumns(prs);
    expect([by.open, by.merged, by.delivered].map((c) => c.map((p) => p.number))).toEqual([[2, 1], [3], [4]]);
    // Two that changed at once keep one order, the newer number first.
    expect(shipColumns([{ ...prs[0], number: 7 }, { ...prs[0], number: 8 }]).open.map((p) => p.number)).toEqual([8, 7]);
    expect(Object.values(shipColumns(board.prs)).map((c) => c.map((p) => p.number))).toEqual([[412], [398, 395], [390]]);
  });

  it("count their pull requests and tasks, a task in two of them once", () => {
    const carried = new Map([[1, [{ id: "a", from: "commit" as const }]], [2, [{ id: "a", from: "commit" as const }, { id: "b", from: "branch" as const }]]]);
    expect(columnCount(prs.slice(0, 2), carried)).toBe("2 PRs, 2 tasks");
    expect(columnCount(prs.slice(0, 1), carried)).toBe("1 PR, 1 task");
    expect(columnCount([], carried)).toBe("0 PRs, 0 tasks");
    // Before the project's tasks are read, no count of them is made up.
    expect(columnCount(prs.slice(0, 2), null)).toBe("2 PRs");
  });

  it("say on a task's card how many of its pull requests merged", () => {
    const one = (id: string) => [{ id, from: "commit" as const }];
    const shared = sharedTasks(prs, new Map([[1, one("a")], [3, one("a")], [4, one("b")]]));
    expect([...shared]).toEqual([["a", { of: 2, merged: 1 }]]);
    expect(sharedWords({ of: 2, merged: 1 }, "open")).toBe("1 of its 2 PRs is merged");
    expect(sharedWords({ of: 2, merged: 1 }, "merged")).toBe("its other PR is open");
    expect(sharedWords({ of: 3, merged: 2 }, "merged")).toBe("2 of its 3 PRs are merged");
    expect(sharedWords({ of: 2, merged: 0 }, "open")).toBe("none of its 2 PRs is merged");
    expect(sharedWords({ of: 2, merged: 2 }, "delivered")).toBe("all 2 of its PRs are merged");
    // Older merged ones may carry it too when they weren't read.
    expect(sharedWords({ of: 2, merged: 0 }, "open", false)).toBe("in 2 PRs here, 0 merged");
    expect(sharedWords({ of: 2, merged: 1 }, "merged", false)).toBe("in 2 PRs here, 1 merged");
    expect(allMerged(board)).toBe(true);
    expect(allMerged({ ...board, merged_limit: 500 })).toBe(false);
    const delivered = (n: number) => Array.from({ length: n }, () => board.prs[3]);
    expect([99, 100].map((n) => allMerged({ ...board, prs: delivered(n) }))).toEqual([true, false]);
  });
});

describe("the lines under the headings", () => {
  it("say what Delivered follows, or why it follows nothing", () => {
    expect(deliveredLine(known)).toBe("In release v1.8.0");
    const at = new Date(2026, 11, 22, 12).getTime();
    expect(deliveredLine({ ...known, target: { kind: "environment", name: "production" }, tag: null, at })).toBe("In the production deployment of Dec 22");
    const said = (["ask", "failed", "unread", "nothing", "none", "choice_unread"] as const).map((state) => deliveredLine({ ...known, state, target: null }));
    expect(said).toEqual([
      "Can't tell what's in production", "Can't tell what's in production", "Can't tell what's in production",
      "GitHub has no record of a deployment or release here", "Not following a deployment or release",
      "Couldn't read this project's saved choice on this Mac",
    ]);
  });

  it("say Merged isn't in the release only when that is known of every one there", () => {
    expect(mergedLine(known, [merged({})])).toBe("Not in release v1.8.0");
    expect(mergedLine(known, [merged({}), merged({ unknown: ["delivered"] })])).toBeNull();
    expect(mergedLine(known, [])).toBeNull();
    expect(mergedLine({ ...known, state: "ask", target: null }, [merged({})])).toBeNull();
  });

  it("say when the comparison was cut short or couldn't be read", () => {
    expect([known, { ...known, compared: "cut" as const }, { ...known, compared: "unread" as const }].map(comparedLine)).toEqual([
      null, "Too many commits since then to check every PR", "Couldn't compare it with the default branch",
    ]);
  });

  it("name the limit the merged ones were read to, and none when all were", () => {
    expect([100, 500, null].map(limitLine)).toEqual(["From the latest 100 merged PRs", "From the latest 500 merged PRs", null]);
  });
});

it("says on its own row why a merged pull request can't be told delivered, once what shipped is known", () => {
  const pr = merged({ unknown: ["delivered"] });
  expect(unknownWhy({ ...known, compared: "cut" }, pr)).toBe("Can't tell if it's in release v1.8.0: there are too many commits since then to check them all");
  expect(unknownWhy({ ...known, compared: "unread" }, pr)).toBe("Can't tell if it's in release v1.8.0: the comparison couldn't be read from GitHub");
  expect(unknownWhy(known, pr)).toBe("Can't tell if it's in release v1.8.0: it merged while this was read, or GitHub names no merge commit for it");
  expect(unknownWhy(known, merged({}))).toBeNull();
  // Delivered says it once for them all.
  expect(unknownWhy({ ...known, state: "ask", target: null }, pr)).toBeNull();
});

it("names the repository, the ones left out, and why there is none to show", () => {
  expect(repoLines(board)).toEqual({ repo: "acme/notes", others: "Not shown: acme/notes-site" });
  expect(repoLines({ repo: "acme/notes", other_repos: [] })).toEqual({ repo: "acme/notes", others: null });
  expect(repoLines({ repo: "acme/notes", other_repos: ["acme/site", "acme/docs"] }).others).toBe("Not shown: acme/site, acme/docs");
  expect(noRepoLine({ other_repos: ["acme/site"] })).toBe("This folder has several repositories and Yoke can't tell which to show");
  expect(noRepoLine({ other_repos: [] })).toBe("No GitHub repository in this project's folder");
  expect([0, 59_000, 60_000, 119_000, 3_600_000, 7_200_000].map(readLine)).toEqual([
    "Read from GitHub just now", "Read from GitHub just now", "Read from GitHub 1 minute ago", "Read from GitHub 1 minute ago",
    "Read from GitHub 1 hour ago", "Read from GitHub 2 hours ago",
  ]);
});

it("counts delivered ones against the limit the Mac's reader keeps", () => {
  // `allMerged` is wrong as soon as the two differ.
  const reader = readFileSync(new URL("../src-tauri/src/pull_requests/ship_board.rs", import.meta.url), "utf8");
  expect(reader).toMatch(/^const MOST_DELIVERED: usize = 100;$/m);
});
