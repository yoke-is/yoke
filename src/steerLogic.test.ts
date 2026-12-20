import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { STEER_MAX, mayCancel, steerRefusal, OWNER_STEER_HELD } from "./steerLogic";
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

  it("refuses every guest, an Owner because the host approves their requests first, and windows in no room", () => {
    expect(steerRefusal("guest", cook("go"), undefined, "owner")).toBe(OWNER_STEER_HELD);
    for (const access of ["collaborator", "viewer", undefined]) expect(steerRefusal("guest", cook("go"), undefined, access)).toMatch(/^Only an Owner can steer/);
    expect(steerRefusal("fresh", cook("go"), undefined, "owner")).toMatch(/^Only an Owner can steer/);
  });

  it("tells each role who may steer in words that name Owners, never the host as a role of its own", () => {
    const refused = "Only an Owner can steer an agent. Press Enter to send it to the Concierge.";
    const said = (role: "host" | "guest" | "fresh", access?: string) => steerRefusal(role, cook("go"), undefined, access);
    expect(said("host")).toMatchObject({ body: "go" });
    expect(said("guest", "owner")).toBe(OWNER_STEER_HELD);
    expect(said("guest", "collaborator")).toBe(refused);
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

describe("mayCancel", () => {
  const room = { access: "collaborator", admitted: true, removed: false, deleted: false, left_org: false };
  it("offers Cancel in a project this Mac runs", () => {
    expect(mayCancel("host", null)).toBe(true);
  });
  it.each(["owner", "lead", "collaborator"])("offers it to an admitted %s in a joined project", (access) => {
    expect(mayCancel("guest", { ...room, access })).toBe(true);
  });
  it.each([
    ["a Viewer", { access: "viewer" }],
    ["someone without a role from an older Yoke", { access: undefined }],
    ["someone not let in yet", { admitted: false }],
    ["someone removed", { removed: true }],
    ["someone out of the organization", { removed: true, left_org: true }],
    ["someone whose project stopped being shared", { removed: true, deleted: true }],
  ])("doesn't offer it to %s", (_, change) => {
    expect(mayCancel("guest", { ...room, ...change })).toBe(false);
  });
  it("doesn't offer it in the browser, which can't ask the project owner's Yoke yet", () => {
    expect(mayCancel("guest", room, true)).toBe(false);
  });
  it("doesn't offer it before the Mac has chosen to host or join", () => {
    expect(mayCancel("fresh", room)).toBe(false);
  });
});
