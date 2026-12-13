import { describe, expect, it } from "vitest";
import { cardWords, type KitchenCard } from "./kitchensLogic";

const card = (over: Partial<KitchenCard> = {}): KitchenCard => ({
  host: "local",
  name: "yoke",
  folder: "/Users/me/agents/yoke",
  projects: [{ id: "y", name: "Yoke" }],
  concierge: true,
  reach: "ok",
  problem: null,
  sous: "busy",
  sous_blocked: false,
  cooks_busy: 2,
  cooks_blocked: 0,
  cooks_total: 3,
  unread: 1,
  ...over,
});

describe("cardWords", () => {
  it("names the projects, the place, the Concierge, agents and reports", () => {
    expect(cardWords(card())).toEqual({
      title: "Yoke",
      place: "/Users/me/agents/yoke on this Mac",
      state: "Concierge working",
      tone: "ok",
      agents: "2 of 3 agents working",
      reports: "1 report unread",
    });
    expect(cardWords(card({ projects: [{ id: "y", name: "Yoke" }, { id: "d", name: "DROdio" }] })).title).toBe("Yoke, DROdio");
    expect(cardWords(card({ projects: [], name: "stray" })).title).toBe("Not a project: stray");
    expect(cardWords(card({ cooks_total: 1, cooks_busy: 0, unread: 0 }))).toMatchObject({ agents: "0 of 1 agent working", reports: "No unread reports" });
    expect(cardWords(card({ cooks_total: 0, cooks_busy: 0 })).agents).toBe("No agents");
  });

  it("never shows green for a blocked Concierge", () => {
    expect(cardWords(card({ sous_blocked: true }))).toMatchObject({ state: "Concierge blocked", tone: "blocked" });
    expect(cardWords(card({ sous: "idle" }))).toMatchObject({ state: "Concierge idle", tone: "idle" });
    expect(cardWords(card({ sous: null }))).toMatchObject({ state: "No Concierge", tone: "problem" });
    expect(cardWords(card({ cooks_blocked: 1 }))).toMatchObject({ tone: "blocked", agents: "2 of 3 agents working, 1 blocked" });
  });

  it("shows no counts for a kitchen whose status wasn't read", () => {
    for (const [reach, state] of [
      ["not_running", "Not running"],
      ["missing", "Not found on this Mac"],
      ["error", "Its status couldn't be read"],
    ] as const) {
      expect(cardWords(card({ reach }))).toMatchObject({ state, agents: null, reports: null });
    }
    expect(cardWords(card({ reach: "unreachable", host: "imac", folder: null }))).toMatchObject({ state: "Can't reach imac", place: "on imac", agents: null });
  });
});
