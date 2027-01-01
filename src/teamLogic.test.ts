import { describe, expect, it } from "vitest";
import type { Project } from "./logic";
import { undoHint, type ProjectAction } from "./teamLogic";

const p = (id: string, name: string, kitchen: string, folder = `/p/${id}`): Project => ({ id, name, folder, kitchen: { host: "local", name: kitchen } });
const all = [p("y", "Yoke", "yoke"), p("d", "Orchard", "yoke", "/Users/me/Projects/orchard-website"), p("s", "Site", "site")];

describe("project action words", () => {
  it("say what Undo does for each kind", () => {
    const own: ProjectAction = { id: "a", at: 0, project: "d", kind: "own_team", summary: "", before: { host: "local", name: "yoke" }, after: { host: "local", name: "orchard-website" }, undone: false };
    expect(undoHint(own, all)).toBe("Undo moves it back to Yoke's Concierge. The new one keeps running.");
    expect(undoHint({ ...own, kind: "added", before: undefined }, all)).toBe("Undo removes it from Yoke. Its folder, swarm and beads stay.");
    expect(undoHint({ ...own, kind: "claude_pointer", before: undefined }, all)).toBe("Undo deletes that CLAUDE.md while it still holds just that line.");
    expect(undoHint({ ...own, kind: "codex_hooks", before: undefined }, all)).toBe("Undo puts it back, and Yoke leaves it there.");
  });
});
