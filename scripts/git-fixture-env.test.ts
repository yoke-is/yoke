import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { gitFixtureEnv } from "./git-fixture-env";

const made: string[] = [];
afterEach(() => { for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true }); });

// A repo whose own config asks to sign every commit with a gpg that leaves a mark and fails, as a
// person's global `commit.gpgsign = true` would: a fixture commit must neither call it nor fail.
function signingRepo() {
  const dir = mkdtempSync(join(tmpdir(), "git-fixture-env-"));
  made.push(dir);
  const gpg = join(dir, "gpg");
  writeFileSync(gpg, `#!/bin/sh\ntouch "${join(dir, "gpg-ran")}"\nexit 1\n`);
  chmodSync(gpg, 0o755);
  // Its own setup runs clear of the checkout the tests run in too, so the signing config can only
  // land in this throwaway repo.
  const env = gitFixtureEnv();
  execFileSync("git", ["init", "-q", "-b", "main", join(dir, "repo")], { env });
  const repo = join(dir, "repo");
  for (const [k, v] of [["commit.gpgsign", "true"], ["tag.gpgsign", "true"], ["gpg.format", "openpgp"], ["gpg.program", gpg]]) {
    execFileSync("git", ["config", "--local", k, v], { cwd: repo, env });
  }
  return { dir, repo };
}

const identity = {
  GIT_AUTHOR_NAME: "Tests", GIT_AUTHOR_EMAIL: "test@example.test",
  GIT_COMMITTER_NAME: "Tests", GIT_COMMITTER_EMAIL: "test@example.test",
};

it("never signs a fixture's commits or tags, and keeps the config the caller passes", () => {
  const { dir, repo } = signingRepo();
  const env = gitFixtureEnv({
    ...identity,
    GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "fixture.marker", GIT_CONFIG_VALUE_0: "kept",
  });
  const git = (...args: string[]) => spawnSync("git", args, { cwd: repo, encoding: "utf8", env });
  const commit = git("commit", "-q", "--allow-empty", "-m", "fixture");
  expect(commit.stderr).toBe("");
  expect(commit.status).toBe(0);
  expect(git("tag", "-a", "v1", "-m", "tag").status).toBe(0);
  expect(git("cat-file", "-p", "HEAD").stdout).not.toContain("gpgsig");
  expect(git("cat-file", "-p", "v1").stdout).not.toContain("-----BEGIN");
  expect(existsSync(join(dir, "gpg-ran"))).toBe(false);
  expect(git("config", "--get", "fixture.marker").stdout.trim()).toBe("kept");
});

it("never signs when the caller passes no config of its own", () => {
  const { dir, repo } = signingRepo();
  const env = gitFixtureEnv(identity);
  const git = (...args: string[]) => spawnSync("git", args, { cwd: repo, encoding: "utf8", env });
  expect(git("commit", "-q", "--allow-empty", "-m", "fixture").status).toBe(0);
  expect(git("cat-file", "-p", "HEAD").stdout).not.toContain("gpgsig");
  expect(existsSync(join(dir, "gpg-ran"))).toBe(false);
});

it("runs none of the person's or the repo's own git hooks, only ones the caller names", () => {
  const { dir, repo } = signingRepo();
  const hooks = (name: string) => {
    mkdirSync(join(dir, name));
    writeFileSync(join(dir, name, "post-commit"), `#!/bin/sh\ntouch "${join(dir, `${name}-ran`)}"\n`);
    chmodSync(join(dir, name, "post-commit"), 0o755);
    return join(dir, name);
  };
  writeFileSync(join(dir, "gitconfig"), `[core]\n\thooksPath = "${hooks("global")}"\n`);
  const commit = (config: NodeJS.ProcessEnv) => {
    const env = gitFixtureEnv({ ...identity, GIT_CONFIG_GLOBAL: join(dir, "gitconfig"), ...config });
    expect(spawnSync("git", ["commit", "-q", "--allow-empty", "-m", "fixture"], { cwd: repo, env }).status).toBe(0);
  };
  commit({});
  expect(existsSync(join(dir, "global-ran"))).toBe(false);
  execFileSync("git", ["config", "--local", "core.hooksPath", hooks("local")], { cwd: repo, env: gitFixtureEnv() });
  commit({});
  expect(existsSync(join(dir, "local-ran"))).toBe(false);
  commit({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: hooks("own") });
  expect(existsSync(join(dir, "own-ran"))).toBe(true);
});

it("keeps a fixture out of the checkout the tests run in", () => {
  const foreign = mkdtempSync(join(tmpdir(), "git-fixture-env-foreign-"));
  made.push(foreign);
  mkdirSync(join(foreign, "work"));
  vi.stubEnv("GIT_DIR", join(foreign, "work", ".git"));
  vi.stubEnv("GIT_WORK_TREE", join(foreign, "work"));
  try {
    const { repo } = signingRepo();
    const git = (...args: string[]) => spawnSync("git", args, { cwd: repo, encoding: "utf8", env: gitFixtureEnv(identity) });
    expect(git("commit", "-q", "--allow-empty", "-m", "fixture").status).toBe(0);
    expect(git("rev-parse", "--git-dir").stdout.trim()).toBe(".git");
  } finally {
    vi.unstubAllEnvs();
  }
  expect(readdirSync(join(foreign, "work"))).toEqual([]);
});
