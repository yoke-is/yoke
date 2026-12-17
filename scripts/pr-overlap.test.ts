import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { gitFixtureEnv } from "./git-fixture-env";

const script = fileURLToPath(new URL("./pr-overlap.py", import.meta.url));
const env = gitFixtureEnv({
  GIT_AUTHOR_NAME: "Tests", GIT_AUTHOR_EMAIL: "test@example.test",
  GIT_COMMITTER_NAME: "Tests", GIT_COMMITTER_EMAIL: "test@example.test",
  GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: "/dev/null",
});

it("trial-merges overlapping PRs and leaves the checkout, refs, and FETCH_HEAD alone", () => {
  const dir = mkdtempSync(join(tmpdir(), "pr-overlap-"));
  const origin = join(dir, "origin");
  const work = join(dir, "work");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env }).trim();
  const commit = (cwd: string, changes: Record<string, string>) => {
    for (const [path, data] of Object.entries(changes)) writeFileSync(join(cwd, path), data);
    git(cwd, "add", "--", ...Object.keys(changes));
    git(cwd, "commit", "-qm", "fixture");
    return git(cwd, "rev-parse", "HEAD");
  };
  try {
    git(dir, "init", "-q", "-b", "main", origin);
    const common = "start\n2\n3\n4\n5\n6\n7\nend\n";
    const base = commit(origin, { "space name.txt": "base\n", baseline: "base\n", clean: common });
    const main = commit(origin, { baseline: "main\n" });
    function pr(number: number, from: string, file: string, text: string) {
      git(origin, "switch", "-qc", `pr-${number}`, from);
      return {
        number, baseRefOid: from, headRefOid: commit(origin, { [file]: text }),
        headRefName: `pr-${number}`, isCrossRepository: false,
      };
    }
    const prs = [
      pr(1, main, "space name.txt", "other\n"),
      pr(2, base, "baseline", "old conflict\n"),
      pr(3, main, "clean", common.replace("end", "new end")),
      pr(4, main, "disjoint", "ignored\n"),
    ];
    const stale = { ...pr(6, main, "space name.txt", "ours before amend\n"), headRefName: "ours" };
    const fork = { ...pr(7, main, "space name.txt", "fork\n"), headRefName: "ours", isCrossRepository: true };
    git(dir, "clone", "-q", "--no-local", "--single-branch", "-b", "main", origin, work);
    git(work, "switch", "-qc", "ours");
    const head = commit(work, {
      "space name.txt": "ours\n", baseline: "ours\n", clean: common.replace("start", "new start"),
    });
    writeFileSync(join(work, "clean"), "uncommitted\n");
    git(work, "add", "clean");
    writeFileSync(join(work, "untracked"), "untracked\n");
    const status = git(work, "status", "--porcelain");
    const refs = git(work, "show-ref");
    const fetchHead = join(work, ".git", "FETCH_HEAD");
    writeFileSync(fetchHead, "previous fetch\n");
    writeFileSync(join(dir, "gh"), '#!/bin/sh\nprintf "%s\\n" "$FIXTURE_PRS"\n', { mode: 0o755 });
    const run = (rows: typeof prs | string, trace = "0") => spawnSync("python3", [script], {
      cwd: work, encoding: "utf8",
      env: {
        ...env, PATH: `${dir}:${env.PATH}`, GIT_TRACE: trace,
        FIXTURE_PRS: typeof rows === "string" ? rows : JSON.stringify(rows),
      },
    });

    const sameHead = { ...stale, number: 5, headRefName: "identical", headRefOid: head };
    const conflicts = run([...prs, sameHead, stale, fork]);
    expect(conflicts.stderr).toBe("");
    expect(conflicts.status).toBe(1);
    expect(conflicts.stdout).toContain('#1 conflicts in "space name.txt" (main merges cleanly)');
    expect(conflicts.stdout).toContain('#2 conflicts in "baseline" (main also conflicts in "baseline")');
    expect(conflicts.stdout).toContain("#3 clean");
    expect(conflicts.stdout).toContain('#7 conflicts in "space name.txt" (main merges cleanly)');
    expect(conflicts.stdout).not.toContain("#6");
    expect(conflicts.stdout).toContain("Checked 4 overlapping PRs, 3 with conflicts");
    expect(run(prs.slice(2)).status).toBe(0);
    const empty = run([]);
    expect(empty.status).toBe(0);
    expect(empty.stdout).toContain("Checked 0 overlapping PRs");
    const incomplete = run("not JSON");
    expect(incomplete.status).toBe(2);
    expect(incomplete.stderr).toContain("Trial merge incomplete");

    const late = pr(8, main, "space name.txt", "another conflict\n");
    git(origin, "switch", "-q", "main");
    const advanced = commit(origin, { disjoint: "main advanced\n" });
    const trace = join(dir, "git-trace.log");
    const partial = run([late, { ...late, number: 9, headRefOid: "a".repeat(40) }], trace);
    expect(partial.status).toBe(2);
    expect(partial.stdout).toContain("HEAD is behind current main");
    expect(partial.stdout).toContain('#8 conflicts in "space name.txt"');
    expect(partial.stdout).toContain("#9 skipped");
    const firstFetch = readFileSync(trace, "utf8").split("\n").find(line => line.includes("built-in: git fetch "));
    expect(firstFetch).toContain(advanced);
    expect(firstFetch).not.toContain(late.headRefOid);
    expect(git(work, "status", "--porcelain")).toBe(status);
    expect(git(work, "show-ref")).toBe(refs);
    expect(readFileSync(fetchHead, "utf8")).toBe("previous fetch\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 25_000);
