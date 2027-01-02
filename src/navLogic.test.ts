import { describe, expect, it } from "vitest";
import { NavHistory, type Place } from "./navLogic";

const board = (task: string | null = null, project = "a"): Place => ({ project, mode: "view", view: "board", task });
const chat = (project = "a", task: string | null = null): Place => ({ project, mode: "view", view: "chat", task });

/** Back and Forward as the window asks for them: the place to restore. */
const back = (h: NavHistory, exists: (p: Place) => boolean = () => true) => h.go(-1, exists)?.place;
const forward = (h: NavHistory, exists: (p: Place) => boolean = () => true) => h.go(1, exists)?.place;

describe("NavHistory", () => {
  it("goes back to the board card a message was opened from", () => {
    const h = new NavHistory();
    h.visit(board());
    h.visit(board("t1"));
    h.visit(chat());
    expect(back(h)).toEqual(board("t1"));
    h.visit(board("t1"));
    expect(back(h)).toEqual(board());
    h.visit(board());
    expect(back(h)).toBeUndefined();
  });

  it("a card that opens late doesn't leave the empty Board as an extra step", () => {
    const h = new NavHistory();
    h.visit(chat());
    h.visit(board());
    h.visit(board("x"));
    h.visit(chat("a", "x"));
    expect(back(h)).toEqual(board("x"));
    // The Board shows at once, but opens the card only once it lists its tasks.
    h.visit(board());
    h.visit(board("x"));
    expect(back(h)).toEqual(board());
    h.visit(board());
    expect(back(h)).toEqual(chat());
  });

  it("records a place once, however often the same screen redraws", () => {
    const h = new NavHistory();
    for (let i = 0; i < 5; i++) h.visit(chat());
    h.visit(board());
    expect(back(h)).toEqual(chat());
    expect(back(h)).toBeUndefined();
  });

  it("doesn't record the screens a restore passes through on its way back", () => {
    const h = new NavHistory();
    h.visit(board("t1", "a"));
    h.visit(chat("b"));
    expect(back(h)).toEqual(board("t1", "a"));
    // Selecting the project draws its old view before the board and the card come up.
    h.visit(chat("a"));
    h.visit(board(null, "a"));
    h.visit(board("t1", "a"));
    expect(back(h)).toBeUndefined();
    // After arriving, moving on records again.
    h.visit(chat("a"));
    expect(back(h)).toEqual(board("t1", "a"));
  });

  it("takes a screen that isn't on the way as the person going elsewhere, at once", () => {
    const h = new NavHistory<string>();
    h.visit(board("t1"));
    h.visit(chat(), () => "card at 100");
    h.go(-1, () => true);
    h.visit(board()); // the card isn't open yet
    const settings: Place = { project: "a", mode: "settings", view: "board", task: null };
    expect(h.visit(settings, () => "half drawn")).toBe(true);
    expect(h.can(1, () => true)).toBe(false);
    // Back goes to the card they were on their way to, with what was kept of it.
    expect(h.go(-1, () => true)).toEqual({ place: board("t1"), kept: "card at 100" });
  });

  it("stays at the Board when the card it was going to is gone", () => {
    const h = new NavHistory<string>();
    for (const p of [chat("b"), board(), board("gone"), chat()]) h.visit(p, () => "before");
    h.go(-1, () => true);
    h.visit(board());
    h.settle(board());
    h.visit(chat(), () => "scrolled on the Board");
    expect(h.go(-1, () => true)).toEqual({ place: board(), kept: "scrolled on the Board" });
    h.visit(board());
    // The whole Board before the card is where they are already.
    expect(h.go(-1, () => true)?.place).toEqual(chat("b"));
  });

  it("tells apart the labels a Board is narrowed to", () => {
    const h = new NavHistory();
    for (const p of [board(), { ...board(), label: "voice" }, chat()]) h.visit(p);
    expect(back(h)).toEqual({ ...board(), label: "voice" });
    h.visit({ ...board(), label: "voice" });
    expect(back(h)).toEqual(board());
  });

  it("skips places that no longer exist, such as a removed project", () => {
    const h = new NavHistory();
    h.visit(chat("gone"));
    h.visit(chat("a"));
    h.visit(board());
    expect(back(h, (p) => p.project !== "gone")).toEqual(chat("a"));
    h.visit(chat("a"));
    expect(back(h, (p) => p.project !== "gone")).toBeUndefined();
  });

  it("keeps at most the last 50 places", () => {
    const h = new NavHistory();
    for (let i = 0; i < 80; i++) h.visit(chat(`p${i}`));
    const places: string[] = [];
    for (let place = back(h); place; place = back(h)) {
      places.push(place.project!);
      h.visit(place);
    }
    expect(places).toHaveLength(50);
    expect(places[0]).toBe("p78");
    expect(places.at(-1)).toBe("p29");
  });

  it("goes forward again to the places Back left, until the person goes somewhere new", () => {
    const h = new NavHistory();
    const thread = { ...chat(), channel: "launch", thread: "m1" };
    for (const p of [chat(), thread, board(), board("t1")]) h.visit(p);
    expect(forward(h)).toBeUndefined();
    for (const p of [board(), thread]) {
      expect(back(h)).toEqual(p);
      h.visit(p);
    }
    expect(forward(h)).toEqual(board());
    h.visit(board());
    expect(forward(h)).toEqual(board("t1"));
    h.visit(board("t1"));
    expect(forward(h)).toBeUndefined();
    expect(back(h)).toEqual(board());
    h.visit(board());
    h.visit(chat("b"));
    expect(h.can(1, () => true)).toBe(false);
    expect(back(h)).toEqual(board());
  });

  it("puts a place in the step before it when that was only on the way there", () => {
    const h = new NavHistory<string>();
    h.visit(chat("a"));
    h.visit(chat("b"), () => "a at 10");
    expect(h.visit(board(null, "b"), () => "never on screen", true)).toBe(true);
    expect(h.go(-1, () => true, () => "board")).toEqual({ place: chat("a"), kept: "a at 10" });
    h.visit(chat("a"));
    // Back at the place it left: no step at all.
    h.visit(chat("c"));
    h.visit(chat("a"), undefined, true);
    expect(h.can(-1, () => true)).toBe(false);
    // Going on from there in the same turn leaves that place behind, as any step does.
    h.visit(board(), undefined, true);
    expect(h.go(-1, () => true)?.place).toEqual(chat("a"));
  });

  it("tells apart the channels and threads of one chat", () => {
    const h = new NavHistory();
    const general = { ...chat(), channel: "general" };
    const launch = { ...chat(), channel: "launch" };
    const thread = { ...launch, thread: "m1" };
    for (const p of [general, launch, thread, { ...launch, thread: "m2" }]) h.visit(p);
    for (const p of [thread, launch, general]) {
      expect(back(h)).toEqual(p);
      h.visit(p);
    }
    expect(h.can(-1, () => true)).toBe(false);
  });

  it("keeps what the person left at each place, read as they leave it", () => {
    const h = new NavHistory<string>();
    h.visit(chat(), () => "never read");
    h.visit(board(), () => "chat at 100");
    expect(h.go(-1, () => true, () => "board at 200")).toEqual({ place: chat(), kept: "chat at 100" });
    h.visit(chat());
    expect(h.go(1, () => true, () => "chat at 300")).toEqual({ place: board(), kept: "board at 200" });
    // Gone back again before the Board came up: what was kept of it stays.
    expect(h.go(-1, () => true, () => "half drawn")).toEqual({ place: chat(), kept: "chat at 300" });
    h.visit(chat());
    expect(h.go(1, () => true)?.kept).toBe("board at 200");
  });

  it("leaves Settings in one step, though the view behind it changes first", () => {
    const h = new NavHistory();
    const settings: Place = { project: "a", mode: "settings", view: "chat", task: null };
    for (const p of [chat(), settings, { ...settings, view: "board" as const }, board()]) h.visit(p);
    expect(back(h)?.mode).toBe("settings");
    h.visit(settings);
    expect(back(h)).toEqual(chat());
  });
});
