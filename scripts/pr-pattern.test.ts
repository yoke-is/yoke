import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { gitFixtureEnv } from "./git-fixture-env";

const script = fileURLToPath(new URL("./pr-pattern.py", import.meta.url));
const env = gitFixtureEnv({
  GIT_AUTHOR_NAME: "Tests", GIT_AUTHOR_EMAIL: "test@example.test",
  GIT_COMMITTER_NAME: "Tests", GIT_COMMITTER_EMAIL: "test@example.test",
  GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: "/dev/null",
});

it("names the open PRs that add a pattern, and each one it couldn't read", () => {
  const dir = mkdtempSync(join(tmpdir(), "pr-pattern-"));
  const origin = join(dir, "origin");
  const work = join(dir, "work");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env }).trim();
  const commit = (changes: Record<string, string>) => {
    for (const [path, data] of Object.entries(changes)) {
      mkdirSync(dirname(join(origin, path)), { recursive: true });
      writeFileSync(join(origin, path), data);
    }
    git(origin, "add", "--", ...Object.keys(changes));
    git(origin, "commit", "-qm", "fixture");
    return git(origin, "rev-parse", "HEAD");
  };
  try {
    git(dir, "init", "-q", "-b", "main", origin);
    const old = "one\nwait(async old)\nthree\n";
    const base = commit({ "dev/old.mjs": old, "dev/split.mjs": "wait(\n  plain)\n", "dev/gap.mjs": "wait(\n// why\nasync gap)\n" });
    const main = commit({ "dev/main.mjs": "wait(async main)\n" });
    const pr = (number: number, from: string, changes: Record<string, string>, more = {}) => {
      git(origin, "switch", "-qc", `pr-${number}`, from);
      return {
        number, title: `PR ${number}`, baseRefName: "main", baseRefOid: base, headRefOid: commit(changes),
        headRefName: `pr-${number}`, isCrossRepository: false, ...more,
      };
    };
    const adds = pr(1, base, { "dev/a b.mjs": "x\nwait(async new)\n" });
    const splits = pr(2, base, { "dev/split.mjs": "wait(\n  async now)\n" });
    const joins = pr(3, base, { "dev/gap.mjs": "wait(\nasync gap)\n" });
    const near = pr(4, base, { "dev/old.mjs": old.replace("three", "changed") });
    const merged = pr(5, main, { "src/other.ts": "nothing\n" });
    const elsewhere = pr(6, base, { "src/six.ts": "wait(async src)\n" });
    const stacked = pr(7, adds.headRefOid, { "dev/seven.mjs": "nothing\n" }, { baseRefName: "pr-1", baseRefOid: adds.headRefOid });
    const mine = pr(8, base, { "dev/eight.mjs": "wait(async mine)\n" }, { headRefName: "ours" });
    const blank = pr(10, base, { "dev/old.mjs": old.replace("wait", "\nwait") });
    const spaced = pr(11, base, { "dev/new.mjs": "\n\n  wait(async spaced)\n" });
    const gone = { ...adds, number: 9, headRefOid: "a".repeat(40) };
    git(dir, "clone", "-q", "--no-local", "--single-branch", "-b", "main", origin, work);
    git(work, "switch", "-qc", "ours");
    writeFileSync(join(dir, "gh"), '#!/bin/sh\nprintf "%s\\n" "$FIXTURE_PRS"\n', { mode: 0o755 });
    const run = (rows: unknown, ...args: string[]) => spawnSync("python3", [script, ...args], {
      cwd: join(work, "dev"), encoding: "utf8",
      env: { ...env, PATH: `${dir}:${env.PATH}`, FIXTURE_PRS: typeof rows === "string" ? rows : JSON.stringify(rows) },
    });
    const pattern = "\\bwait\\(\\s*async\\b";
    const readable = [adds, splits, joins, near, merged, elsewhere, stacked, mine];

    const all = run(readable, pattern);
    expect(all.stderr).toBe("");
    expect(all.stdout).toBe([
      "#1 PR 1", "  dev/a b.mjs:2: wait(async new)",
      "#2 PR 2", "  dev/split.mjs:1: wait(",
      "#3 PR 3", "  dev/gap.mjs:1: wait(",
      "#6 PR 6", "  src/six.ts:1: wait(async src)",
      "#8 PR 8", "  dev/eight.mjs:1: wait(async mine)",
      "Read 8 open PRs, 5 add the pattern, 0 not read", "",
    ].join("\n"));
    expect(all.status).toBe(1);
    expect(run(readable, pattern, "src").stdout).toBe("#6 PR 6\n  src/six.ts:1: wait(async src)\nRead 8 open PRs, 1 add the pattern, 0 not read\n");
    expect(run([near, merged, stacked], pattern).status).toBe(0);

    expect(run([blank], "^\\s*wait\\(").status).toBe(0);
    expect(run([spaced], "^\\s*wait\\(").stdout).toContain("  dev/new.mjs:3: wait(async spaced)\n");
    expect(run([blank], "one\\n\\n").stdout).toContain("  dev/old.mjs:1: one\n");
    expect(run([blank], "\\n\\nwait").stdout).toContain("#10 PR 10");

    const partial = run([gone, adds], pattern);
    expect(partial.status).toBe(2);
    expect(partial.stdout).toContain("#9 NOT READ: could not fetch its base or head");
    expect(partial.stdout).toContain("dev/a b.mjs:2");
    expect(run("not JSON", pattern).status).toBe(2);
    expect(run([], "(").stderr).toContain("Scan incomplete");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);
