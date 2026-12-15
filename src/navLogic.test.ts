import { describe, expect, it } from "vitest";
import { NavHistory, type Place } from "./navLogic";

const board = (task: string | null = null, project = "a"): Place => ({ project, mode: "view", view: "board", task });
const chat = (project = "a", task: string | null = null): Place => ({ project, mode: "view", view: "chat", task });

describe("NavHistory", () => {
  it("goes back to the board card a message was opened from", () => {
    const h = new NavHistory();
    h.visit(board(), 0);
    h.visit(board("t1"), 1);
    h.visit(chat(), 2);
    expect(h.back(() => true, 3)).toEqual(board("t1"));
    h.visit(board("t1"), 4);
    expect(h.back(() => true, 5)).toEqual(board());
    h.visit(board(), 6);
    expect(h.back(() => true, 7)).toBeUndefined();
  });

  it("a card that opens after the restore window doesn't leave the empty Board as an extra step", () => {
    const h = new NavHistory();
    h.visit(chat(), 0);
    h.visit(board(), 1);
    h.visit(board("x"), 2);
    h.visit(chat("a", "x"), 3);
    expect(h.back(() => true, 4)).toEqual(board("x"));
    // The Board shows at once, but lists its tasks (and opens the card) only after the window.
    h.visit(board(), 5);
    h.visit(board("x"), 4 + NavHistory.RESTORE_MS + 3000);
    expect(h.back(() => true, 4 + NavHistory.RESTORE_MS + 3001)).toEqual(board());
    h.visit(board(), 4 + NavHistory.RESTORE_MS + 3002);
    expect(h.back(() => true, 4 + NavHistory.RESTORE_MS + 3003)).toEqual(chat());
  });

  it("records a place once, however often the same screen redraws", () => {
    const h = new NavHistory();
    for (let i = 0; i < 5; i++) h.visit(chat(), i);
    h.visit(board(), 10);
    expect(h.back(() => true, 11)).toEqual(chat());
    expect(h.back(() => true, 12)).toBeUndefined();
  });

  it("doesn't record the screens a restore passes through on its way back", () => {
    const h = new NavHistory();
    h.visit(board("t1", "a"), 0);
    h.visit(chat("b"), 1);
    expect(h.back(() => true, 2)).toEqual(board("t1", "a"));
    // Selecting the project draws its old view before the board and the card come up.
    h.visit(chat("a"), 3);
    h.visit(board(null, "a"), 4);
    h.visit(board("t1", "a"), 5);
    expect(h.back(() => true, 6)).toBeUndefined();
    // After arriving, moving on records again.
    h.visit(chat("a"), 7);
    expect(h.back(() => true, 8)).toEqual(board("t1", "a"));
  });

  it("stops treating screens as part of a restore that never arrived", () => {
    const h = new NavHistory();
    h.visit(board("gone"), 0);
    h.visit(chat(), 1);
    h.back(() => true, 2);
    h.visit(board(), 3); // the card couldn't open
    h.visit(chat(), 3 + NavHistory.RESTORE_MS + 1);
    expect(h.back(() => true, 3 + NavHistory.RESTORE_MS + 2)).toEqual(board());
  });

  it("skips places that no longer exist, such as a removed project", () => {
    const h = new NavHistory();
    h.visit(chat("gone"), 0);
    h.visit(chat("a"), 1);
    h.visit(board(), 2);
    expect(h.back((p) => p.project !== "gone", 3)).toEqual(chat("a"));
    h.visit(chat("a"), 4);
    expect(h.back((p) => p.project !== "gone", 5)).toBeUndefined();
  });

  it("keeps at most the last 50 places", () => {
    const h = new NavHistory();
    for (let i = 0; i < 80; i++) h.visit(chat(`p${i}`), i);
    const back: string[] = [];
    for (let place = h.back(() => true, 100); place; place = h.back(() => true, 100)) {
      back.push(place.project!);
      h.visit(place, 100);
    }
    expect(back).toHaveLength(50);
    expect(back[0]).toBe("p78");
    expect(back.at(-1)).toBe("p29");
  });
});
