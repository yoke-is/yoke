import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { check, since, WEB_PATHS } from "./web-live.mjs";

const LIVE = "a".repeat(40);
const NOW = Date.parse("2026-12-23T12:00:00Z");
const commit = (at, title = "Web app: a change") => ({ sha: "b".repeat(40), at: Date.parse(at), title });

describe("whether app.yoke.is has fallen behind main", () => {
  it("passes when nothing that changes it has merged since", () => {
    expect(check({ commit: LIVE }, () => [], NOW)).toEqual({ code: 0, lines: [`app.yoke.is was deployed from ${LIVE}.`, "Nothing merged since then changes it."] });
  });

  it("fails once the oldest change has waited more than two days, however new the rest are", () => {
    const newer = commit("2026-12-23T11:00:00Z", "Web app: another");
    expect(check({ commit: LIVE }, () => [commit("2026-12-21T12:00:00Z"), newer], NOW).code).toBe(0);
    const { code, lines } = check({ commit: LIVE }, () => [commit("2026-12-21T11:59:00Z"), newer], NOW);
    expect(code).toBe(1);
    expect(lines).toContain("  bbbbbbbbbb Web app: a change");
    expect(lines).toContain("  bbbbbbbbbb Web app: another");
  });

  it("can't tell, and doesn't pass, when the live app names no commit on main", () => {
    const never = () => { throw new Error("asked git"); };
    for (const health of [null, {}, { commit: null }, { commit: `${LIVE}-dirty` }, { commit: "main" }]) expect(check(health, never, NOW).code).toBe(2);
    expect(check({ commit: LIVE }, () => null, NOW).code).toBe(2);
  });

  it("reads the commits after the live one that change the web build, oldest first", () => {
    const dir = mkdtempSync(join(tmpdir(), "web-live-"));
    const git = (...args) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    const commits = (file, title) => {
      mkdirSync(join(dir, file, ".."), { recursive: true });
      writeFileSync(join(dir, file), title);
      git("add", "-A");
      git("commit", "-qm", title);
      return git("rev-parse", "HEAD").trim();
    };
    try {
      git("init", "-q");
      const live = commits("src/app.ts", "live");
      commits("relay/src/room.ts", "relay only");
      commits("src/web/main.test.ts", "a test only");
      commits("web/worker.test.mjs", "another test only");
      const one = commits("src/web/main.ts", "one");
      const two = commits("web/worker.mjs", "two\twith a tab");
      expect(since(live, "HEAD", git).map((c) => [c.sha, c.title])).toEqual([[one, "one"], [two, "two\twith a tab"]]);
      expect(since(two, "HEAD", git)).toEqual([]);
      expect(since(two, live, git)).toBeNull();
      expect(since("c".repeat(40), "HEAD", git)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("counts what deploys staging, less the deploy's own tools", () => {
    const yml = readFileSync(".github/workflows/web-staging.yml", "utf8");
    const paths = [...yml.split("    paths:\n")[1].split("workflow_dispatch")[0].matchAll(/- (\S+)/g)].map((m) => m[1].replace(/\/\*\*$/, ""));
    const tools = [".github/workflows/web-staging.yml", "relay/package-lock.json", "relay/package.json", "scripts/check-web-build.mjs"];
    const wide = WEB_PATHS.filter((p) => !p.startsWith("package"));
    expect([...wide, "package*.json", ...tools].sort()).toEqual(paths.sort());
  });
});
