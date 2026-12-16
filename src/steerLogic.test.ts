import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { STEER_MAX, steerRefusal } from "./steerLogic";
import type { Target } from "./thread";

const cook = (body: string): Target => ({ kind: "cook", project: "p", cook: "eng1", label: "Builder", body });

describe("steerRefusal", () => {
  it("allows the same line length the swarm runtime types", () => {
    const rust = readFileSync(new URL("../src-tauri/src/agents.rs", import.meta.url), "utf8");
    const found = /const MAX_LINE: usize = (\d+);/.exec(rust);
    expect(found, "MAX_LINE in agents.rs").not.toBeNull();
    expect(Number(found![1])).toBe(STEER_MAX);
  });

  it("steers the host's one-line message to a cook, without the @name", () => {
    expect(steerRefusal("host", cook(" use the v2 API "))).toEqual({ project: "p", cook: "eng1", body: "use the v2 API" });
    expect(steerRefusal("host", cook("x".repeat(STEER_MAX)))).toMatchObject({ cook: "eng1" });
  });

  it("lets an Owner or Collaborator guest steer, and refuses other guests and windows in no room", () => {
    for (const access of ["owner", "collaborator"]) expect(steerRefusal("guest", cook("go"), undefined, access)).toEqual({ project: "p", cook: "eng1", body: "go" });
    for (const access of ["viewer", undefined]) expect(steerRefusal("guest", cook("go"), undefined, access)).toMatch(/^Only an Owner or Collaborator can steer/);
    expect(steerRefusal("fresh", cook("go"), undefined, "owner")).toMatch(/^Only an Owner or Collaborator can steer/);
  });

  it("tells each role who may steer in words that name the roles, never the host as a role of its own", () => {
    const refused = "Only an Owner or Collaborator can steer an agent. Press Enter to send it to the Concierge.";
    const said = (role: "host" | "guest" | "fresh", access?: string) => steerRefusal(role, cook("go"), undefined, access);
    expect(said("host")).toMatchObject({ body: "go" });
    expect(said("guest", "owner")).toMatchObject({ body: "go" });
    expect(said("guest", "collaborator")).toMatchObject({ body: "go" });
    expect(said("guest", "viewer")).toBe(refused);
    expect(said("fresh")).toBe(refused);
  });

  it("refuses anything but one cook", () => {
    expect(steerRefusal("host", { kind: "kitchen", project: "p", label: "AD" })).toMatch(/@name/);
    expect(steerRefusal("host", { kind: "bot", alias: "grok", body: "hi" })).toMatch(/@name/);
  });

  it("refuses an empty body, a quote, more than one line or too long a line", () => {
    expect(steerRefusal("host", cook("  "))).toBe("Say something after @eng1.");
    expect(steerRefusal("host", cook("go"), "[quote]")).toMatch(/quote/);
    expect(steerRefusal("host", cook("go"), "  ")).toMatchObject({ body: "go" });
    expect(steerRefusal("host", cook("one\ntwo"))).toMatch(/one line/);
    expect(steerRefusal("host", cook("x".repeat(STEER_MAX + 1)))).toMatch(/one line/);
  });
});
