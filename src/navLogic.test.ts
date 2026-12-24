import { describe, expect, it } from "vitest";
import { NavHistory, type Place } from "./navLogic";

const board = (task: string | null = null, project = "a"): Place => ({ project, mode: "view", view: "board", task });
const chat = (project = "a", task: string | null = null): Place => ({ project, mode: "view", view: "chat", task });

/** Back and Forward as the window asks for them: the place to restore. */
const back = (h: NavHistory, now: number, exists: (p: Place) => boolean = () => true) => h.go(-1, exists, now)?.place;
const forward = (h: NavHistory, now: number, exists: (p: Place) => boolean = () => true) => h.go(1, exists, now)?.place;

describe("NavHistory", () => {
  it("goes back to the board card a message was opened from", () => {
    const h = new NavHistory();
    h.visit(board(), 0);
    h.visit(board("t1"), 1);
    h.visit(chat(), 2);
    expect(back(h, 3)).toEqual(board("t1"));
    h.visit(board("t1"), 4);
    expect(back(h, 5)).toEqual(board());
    h.visit(board(), 6);
    expect(back(h, 7)).toBeUndefined();
  });

  it("a card that opens after the restore window doesn't leave the empty Board as an extra step", () => {
    const h = new NavHistory();
    h.visit(chat(), 0);
    h.visit(board(), 1);
    h.visit(board("x"), 2);
    h.visit(chat("a", "x"), 3);
    expect(back(h, 4)).toEqual(board("x"));
    // The Board shows at once, but lists its tasks (and opens the card) only after the window.
    h.visit(board(), 5);
    h.visit(board("x"), 4 + NavHistory.RESTORE_MS + 3000);
    expect(back(h, 4 + NavHistory.RESTORE_MS + 3001)).toEqual(board());
    h.visit(board(), 4 + NavHistory.RESTORE_MS + 3002);
    expect(back(h, 4 + NavHistory.RESTORE_MS + 3003)).toEqual(chat());
  });

  it("records a place once, however often the same screen redraws", () => {
    const h = new NavHistory();
    for (let i = 0; i < 5; i++) h.visit(chat(), i);
    h.visit(board(), 10);
    expect(back(h, 11)).toEqual(chat());
    expect(back(h, 12)).toBeUndefined();
  });

  it("doesn't record the screens a restore passes through on its way back", () => {
    const h = new NavHistory();
    h.visit(board("t1", "a"), 0);
    h.visit(chat("b"), 1);
    expect(back(h, 2)).toEqual(board("t1", "a"));
    // Selecting the project draws its old view before the board and the card come up.
    h.visit(chat("a"), 3);
    h.visit(board(null, "a"), 4);
    h.visit(board("t1", "a"), 5);
    expect(back(h, 6)).toBeUndefined();
    // After arriving, moving on records again.
    h.visit(chat("a"), 7);
    expect(back(h, 8)).toEqual(board("t1", "a"));
  });

  it("stops treating screens as part of a restore that never arrived", () => {
    const h = new NavHistory();
    h.visit(board("gone"), 0);
    h.visit(chat(), 1);
    back(h, 2);
    h.visit(board(), 3); // the card couldn't open
    h.visit(chat(), 3 + NavHistory.RESTORE_MS + 1);
    expect(back(h, 3 + NavHistory.RESTORE_MS + 2)).toEqual(board());
  });

  it("skips places that no longer exist, such as a removed project", () => {
    const h = new NavHistory();
    h.visit(chat("gone"), 0);
    h.visit(chat("a"), 1);
    h.visit(board(), 2);
    expect(back(h, 3, (p) => p.project !== "gone")).toEqual(chat("a"));
    h.visit(chat("a"), 4);
    expect(back(h, 5, (p) => p.project !== "gone")).toBeUndefined();
  });

  it("keeps at most the last 50 places", () => {
    const h = new NavHistory();
    for (let i = 0; i < 80; i++) h.visit(chat(`p${i}`), i);
    const places: string[] = [];
    for (let place = back(h, 100); place; place = back(h, 100)) {
      places.push(place.project!);
      h.visit(place, 100);
    }
    expect(places).toHaveLength(50);
    expect(places[0]).toBe("p78");
    expect(places.at(-1)).toBe("p29");
  });

  it("goes forward again to the places Back left, until the person goes somewhere new", () => {
    const h = new NavHistory();
    const thread = { ...chat(), channel: "launch", thread: "m1" };
    for (const [i, p] of [chat(), thread, board(), board("t1")].entries()) h.visit(p, i);
    expect(forward(h, 5)).toBeUndefined();
    for (const p of [board(), thread]) {
      expect(back(h, 6)).toEqual(p);
      h.visit(p, 7);
    }
    expect(forward(h, 8)).toEqual(board());
    h.visit(board(), 9);
    expect(forward(h, 10)).toEqual(board("t1"));
    h.visit(board("t1"), 11);
    expect(forward(h, 12)).toBeUndefined();
    expect(back(h, 13)).toEqual(board());
    h.visit(board(), 14);
    h.visit(chat("b"), 15);
    expect(h.can(1, () => true)).toBe(false);
    expect(back(h, 16)).toEqual(board());
  });

  it("tells apart the channels and threads of one chat", () => {
    const h = new NavHistory();
    const general = { ...chat(), channel: "general" };
    const launch = { ...chat(), channel: "launch" };
    const thread = { ...launch, thread: "m1" };
    for (const [i, p] of [general, launch, thread, { ...launch, thread: "m2" }].entries()) h.visit(p, i);
    for (const p of [thread, launch, general]) {
      expect(back(h, 10)).toEqual(p);
      h.visit(p, 10);
    }
    expect(h.can(-1, () => true)).toBe(false);
  });

  it("keeps what the person left at each place, read as they leave it", () => {
    const h = new NavHistory<string>();
    h.visit(chat(), 0, () => "never read");
    h.visit(board(), 1, () => "chat at 100");
    expect(h.go(-1, () => true, 2, () => "board at 200")).toEqual({ place: chat(), kept: "chat at 100" });
    h.visit(chat(), 3);
    expect(h.go(1, () => true, 4, () => "chat at 300")).toEqual({ place: board(), kept: "board at 200" });
    // Gone back again before the Board came up: what was kept of it stays.
    expect(h.go(-1, () => true, 5, () => "half drawn")).toEqual({ place: chat(), kept: "chat at 300" });
    h.visit(chat(), 6);
    expect(h.go(1, () => true, 7)?.kept).toBe("board at 200");
  });

  it("leaves Settings in one step, though the view behind it changes first", () => {
    const h = new NavHistory();
    const settings: Place = { project: "a", mode: "settings", view: "chat", task: null };
    for (const [i, p] of [chat(), settings, { ...settings, view: "board" as const }, board()].entries()) h.visit(p, i);
    expect(back(h, 5)?.mode).toBe("settings");
    h.visit(settings, 6);
    expect(back(h, 7)).toEqual(chat());
  });
});
