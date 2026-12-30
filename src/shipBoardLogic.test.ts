import { describe, expect, it } from "vitest";
import fixture from "../test-fixtures/ship-board.json";
import { prTasks, type ShipBoard } from "./shipBoardLogic";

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
