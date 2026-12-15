import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

// This repository is public and the task tracker is private. A beads workspace
// here makes `bd` write a fresh, empty database into every clone (so `bd ready`
// says there is no work), and its sync remote would push the tracker to this repo.
const root = fileURLToPath(new URL("..", import.meta.url));
const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
const read = (path: string) => (existsSync(root + path) ? readFileSync(root + path, "utf8") : "");

it("tracks no beads workspace", () => {
  expect(git("ls-files", "--", ".beads").trim()).toBe("");
});

it("ignores a .beads folder a stray 'bd init' leaves behind", () => {
  expect(git("check-ignore", "--no-index", ".beads/config.yaml").trim()).toBe(".beads/config.yaml");
});

it("starts no session by running bd, in any agent harness", () => {
  for (const path of [".claude/settings.json", ".codex/hooks.json", ".cursor/hooks.json"]) {
    const commands = [...read(path).matchAll(/"command":\s*"([^"]*)"/g)].map((m) => m[1]);
    expect(commands.filter((c) => /(^|[\s;&|])bd\s/.test(c)), path).toEqual([]);
  }
});

it("tells agents the tracker lives outside this repository", () => {
  const agents = read("AGENTS.md");
  expect(agents).not.toMatch(/sync uses `refs\/dolt\/data` on your git remote/);
  expect(agents).toMatch(/not in this repository/);
  expect(agents).toMatch(/never run `bd init`/i);
});
