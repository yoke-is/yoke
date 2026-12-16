import { describe, expect, it } from "vitest";
import { macsFrom, type KitchenCard } from "./kitchensLogic";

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

describe("macsFrom", () => {
  it("lists each other Mac once, by name, and leaves this Mac out", () => {
    const macs = macsFrom([card(), card({ host: "imac.local" }), card({ host: "imac.local", name: "site" }), card({ host: "air.local" })]);
    expect(macs).toEqual([{ host: "air.local", problem: null }, { host: "imac.local", problem: null }]);
  });

  it("carries why a Mac can't be reached, from whichever of its swarms said so", () => {
    const macs = macsFrom([
      card({ host: "imac.local" }),
      card({ host: "imac.local", reach: "unreachable", problem: "ssh: Could not resolve hostname imac.local" }),
      card({ host: "imac.local", reach: "unreachable", problem: "second" }),
    ]);
    expect(macs).toEqual([{ host: "imac.local", problem: "ssh: Could not resolve hostname imac.local" }]);
  });

  it("counts a Mac with no reason given as unreachable too", () => {
    expect(macsFrom([card({ host: "imac.local", reach: "unreachable", problem: null })])).toEqual([{ host: "imac.local", problem: "" }]);
  });

  it("a swarm that is stopped or missing on a Mac that answers isn't a reach problem", () => {
    expect(macsFrom([card({ host: "imac.local", reach: "not_running" }), card({ host: "imac.local", reach: "missing" })])).toEqual([{ host: "imac.local", problem: null }]);
  });
});
