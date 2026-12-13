import { describe, expect, it } from "vitest";
import { canBackUp, outcomeText, rowText, type EnvRow, type EnvState } from "./envBackupsLogic";

const row = (state: EnvState, ignored: boolean | null = true): EnvRow => ({ path: ".env", state, ignored, updated_at: null });

describe("a project's .env rows", () => {
  it("say their state and anything that would let git commit the file", () => {
    expect(rowText(row("backed_up"), "repo")).toBe("Backed up.");
    expect(rowText(row("never_backed_up", false), "repo")).toBe("Never backed up; not protected by an ignore rule.");
    expect(rowText(row("changed", null), "not_repo")).toBe("Changed since the last backup; not protected by an ignore rule.");
    expect(rowText(row("never_backed_up", null), "missing")).toContain("git isn't installed");
    expect(rowText(row("tracked_by_git", false), "repo")).toBe("Tracked by git: not backed up.");
    expect(rowText(row("only_in_vault", null), "not_repo")).toBe("Only in 1Password.");
  });

  it("offer Back up only on a file on this Mac that isn't tracked or doubled", () => {
    const offered = (["backed_up", "changed", "never_backed_up", "only_in_vault", "tracked_by_git", "unknown", "two_backups"] as const).filter((s) => canBackUp(row(s)));
    expect(offered).toEqual(["changed", "never_backed_up", "unknown"]);
  });

  it("say what a backup did, and never call an unfinished one done", () => {
    expect(outcomeText({ path: ".env", outcome: { kind: "created", item: "I", version: 2 } })).toBe("Backed up .env.");
    expect(outcomeText({ path: ".env", outcome: { kind: "updated" } })).toContain("1Password keeps the earlier version");
    expect(outcomeText({ path: ".env", outcome: { kind: "unfinished", new_item: true, item: "I" } })).toContain("remove it in 1Password if you don't want it");
    expect(outcomeText({ path: ".env", outcome: { kind: "unfinished", new_item: false, item: null } })).toContain("shows as changed");
    expect(outcomeText({ path: ".env", outcome: { kind: "failed", message: "git tracks it, so it isn't backed up" } })).toBe(".env wasn't backed up: git tracks it, so it isn't backed up");
  });
});
