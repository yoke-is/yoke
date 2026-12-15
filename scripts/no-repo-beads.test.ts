import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

// This repository is public and the task tracker is private. A beads workspace
// here makes `bd` write a fresh, empty database into every clone (so `bd ready`
// says there is no work), and its sync remote would push the tracker to this repo.
const root = fileURLToPath(new URL("..", import.meta.url));
// A person's global gitignore must not decide these answers.
const git = (...args: string[]) =>
  execFileSync("git", ["-c", "core.excludesFile=/dev/null", ...args], { cwd: root, encoding: "utf8" });
const read = (path: string) => (existsSync(root + path) ? readFileSync(root + path, "utf8") : "");

function commands(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(commands);
  if (value && typeof value === "object") {
    return Object.entries(value).flatMap(([key, v]) => (key === "command" && typeof v === "string" ? [v] : commands(v)));
  }
  return [];
}

it("tracks no beads workspace", () => {
  expect(git("ls-files", "--", ".beads").trim()).toBe("");
});

it("ignores a .beads folder a stray 'bd init' leaves behind", () => {
  expect(git("check-ignore", "--no-index", ".beads/config.yaml").trim()).toBe(".beads/config.yaml");
});

it("starts no session by running bd, in any agent harness", () => {
  for (const path of [".claude/settings.json", ".codex/hooks.json", ".cursor/hooks.json"]) {
    const text = read(path);
    const runsBd = commands(text ? JSON.parse(text) : {}).filter((c) => /(^|[\s;&|/])bd(\s|$)/.test(c));
    expect(runsBd, path).toEqual([]);
  }
});

it("tells agents the tracker lives outside this repository", () => {
  const agents = read("AGENTS.md");
  expect(agents).not.toMatch(/sync uses `refs\/dolt\/data` on your git remote/);
  for (const path of ["AGENTS.md", ".cursor/rules/beads.mdc", ".agents/skills/beads/SKILL.md"]) {
    const text = read(path);
    expect(text, path).toMatch(/not in this repository/);
    expect(text, path).toMatch(/never run `bd init`/i);
    // A public file names no one's home folder.
    expect(text, path).not.toMatch(/\/(Users|home)\/[^/\s`]+/);
  }
});
