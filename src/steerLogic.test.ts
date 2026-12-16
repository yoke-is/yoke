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

  it("lets an Owner guest steer, and refuses other guests and windows in no room", () => {
    expect(steerRefusal("guest", cook("go"), undefined, "owner")).toEqual({ project: "p", cook: "eng1", body: "go" });
    for (const access of ["collaborator", "viewer", undefined]) expect(steerRefusal("guest", cook("go"), undefined, access)).toMatch(/^Only the host or an Owner/);
    expect(steerRefusal("fresh", cook("go"), undefined, "owner")).toMatch(/^Only the host or an Owner/);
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
