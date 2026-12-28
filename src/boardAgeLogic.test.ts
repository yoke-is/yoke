import { describe, expect, it } from "vitest";
import { keptByStale, lastMoved, lastUpdateText, readStaleFilter, staleAfter } from "./boardAgeLogic";
import type { Bead } from "./boardLogic";

const S = 1000;
const MIN = 60 * S;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const bead = (updated_at: string | null) => ({ id: "t-1", updated_at }) as Bead;

describe("Last update text", () => {
  it("says seconds, minutes, hours or days ago, singular for one", () => {
    expect(lastUpdateText(17 * S)).toBe("Last update 17 seconds ago");
    expect(lastUpdateText(1 * S)).toBe("Last update 1 second ago");
    expect(lastUpdateText(0)).toBe("Last update 0 seconds ago");
    expect(lastUpdateText(21 * MIN + 40 * S)).toBe("Last update 21 minutes ago");
    expect(lastUpdateText(1 * MIN)).toBe("Last update 1 minute ago");
    expect(lastUpdateText(3 * HOUR + 59 * MIN)).toBe("Last update 3 hours ago");
    expect(lastUpdateText(2 * DAY + 5 * HOUR)).toBe("Last update 2 days ago");
    expect(lastUpdateText(-5 * S), "a clock a little ahead never says negative").toBe("Last update 0 seconds ago");
  });
});

describe("when a task last moved", () => {
  it("is the later of bd's updated_at and its newest comment", () => {
    const at = (s: string) => Date.parse(s);
    expect(lastMoved(bead("2026-12-17T10:00:00Z"))).toBe(at("2026-12-17T10:00:00Z"));
    expect(lastMoved(bead("2026-12-17T10:00:00Z"), "2026-12-17T12:00:00Z")).toBe(at("2026-12-17T12:00:00Z"));
    expect(lastMoved(bead("2026-12-17T12:00:00Z"), "2026-12-17T10:00:00Z")).toBe(at("2026-12-17T12:00:00Z"));
    expect(lastMoved(bead(null), "2026-12-17T10:00:00Z")).toBe(at("2026-12-17T10:00:00Z"));
    expect(lastMoved(bead(null))).toBeNull();
    expect(lastMoved(bead("not a time"))).toBeNull();
  });
});

describe("the Not updated in filter", () => {
  const now = Date.parse("2026-12-17T20:00:00Z");
  const hourAgo = now - HOUR;
  const twoDaysAgo = now - 2 * DAY;

  it("over 1 day hides a task updated an hour ago and keeps one two days old", () => {
    expect(keptByStale(hourAgo, now, { key: "day" })).toBe(false);
    expect(keptByStale(twoDaysAgo, now, { key: "day" })).toBe(true);
  });

  it("over 1 hour and over 1 week draw their lines where they say", () => {
    expect(keptByStale(now - 59 * MIN, now, { key: "hour" })).toBe(false);
    expect(keptByStale(now - 61 * MIN, now, { key: "hour" })).toBe(true);
    expect(keptByStale(now - 6 * DAY, now, { key: "week" })).toBe(false);
    expect(keptByStale(now - 8 * DAY, now, { key: "week" })).toBe(true);
  });

  it("any time keeps everything, and a task with no time is kept: nothing says it moved", () => {
    expect(keptByStale(now - S, now, { key: "any" })).toBe(true);
    expect(keptByStale(null, now, { key: "day" })).toBe(true);
  });

  it("a chosen time is an amount of minutes, hours or days", () => {
    expect(staleAfter({ key: "custom", amount: 3, unit: "hours" })).toBe(3 * HOUR);
    expect(staleAfter({ key: "custom", amount: 30, unit: "minutes" })).toBe(30 * MIN);
    expect(keptByStale(now - 4 * HOUR, now, { key: "custom", amount: 3, unit: "hours" })).toBe(true);
    expect(keptByStale(now - 2 * HOUR, now, { key: "custom", amount: 3, unit: "hours" })).toBe(false);
    expect(staleAfter({ key: "custom", amount: 0, unit: "hours" }), "no amount filters nothing").toBeNull();
    expect(staleAfter({ key: "custom", amount: 1.5, unit: "hours" }), "whole numbers only, as the field says").toBeNull();
  });

  it("reads back what was saved, and anything else as any time", () => {
    expect(readStaleFilter({ key: "day" })).toEqual({ key: "day" });
    expect(readStaleFilter({ key: "custom", amount: 5, unit: "days" })).toEqual({ key: "custom", amount: 5, unit: "days" });
    expect(readStaleFilter({ key: "custom", amount: -1, unit: "years" })).toEqual({ key: "custom", amount: 1, unit: "hours" });
    for (const amount of [1.5, 0, -2]) expect(readStaleFilter({ key: "custom", amount, unit: "days" })).toEqual({ key: "custom", amount: 1, unit: "days" });
    expect(readStaleFilter({ key: "month" })).toEqual({ key: "any" });
    expect(readStaleFilter(null)).toEqual({ key: "any" });
  });
});
