import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { gitFixtureEnv } from "./git-fixture-env";

const script = fileURLToPath(new URL("../relay/scripts/release-compat.mjs", import.meta.url));
const env = gitFixtureEnv({
  GIT_AUTHOR_NAME: "Tests", GIT_AUTHOR_EMAIL: "test@example.test",
  GIT_COMMITTER_NAME: "Tests", GIT_COMMITTER_EMAIL: "test@example.test",
  LC_ALL: "C", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: "/dev/null",
});
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

// A repo whose relay went live at `deployed`, with release v0.1.1 cut after it.
function repo() {
  const dir = mkdtempSync(join(tmpdir(), "release-compat-"));
  dirs.push(dir);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", env }).trim();
  const commit = (subject: string, changes: Record<string, string>) => {
    for (const [path, data] of Object.entries(changes)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), data);
    }
    git("add", "--", ...Object.keys(changes));
    git("commit", "-qm", subject);
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", "-b", "main");
  const deployed = commit("start", { "relay/src/links.ts": "export const a = 1;\n", "src-tauri/src/links.rs": "fn a() {}\n" });
  commit("v0.1.1", { "README.md": "v0.1.1\n" });
  git("tag", "v0.1.1");
  const run = (...args: string[]) => spawnSync("node", [script, ...args], { cwd: dir, encoding: "utf8", env });
  return { git, commit, deployed, run };
}

const refuse = 'if (!body.level) return error("needs_redaction", 409);\n';

it("holds a relay refusal whose app side the newest release doesn't have", () => {
  const { commit, deployed, run } = repo();
  commit("Links need a level (#7)", { "relay/src/links.ts": `export const a = 1;\n${refuse}`, "src-tauri/src/links.rs": "fn a() { level() }\n" });
  const r = run(deployed);
  expect(r.status).toBe(1);
  expect(r.stdout).toContain("against release v0.1.1");
  expect(r.stdout).toMatch(/^ {2}HOLD {2}[0-9a-f]{9} Links need a level \(#7\)$/m);
  expect(r.stdout).toContain("changes the app too, and v0.1.1 doesn't have it");
  expect(r.stdout).toContain('+ if (!body.level) return error("needs_redaction", 409);');
});

it("holds a refusal made through any helper that takes the status code", () => {
  const { commit, deployed, run } = repo();
  const json = 'if (!body.level) return json({ error: "needs_redaction" }, 409);\n';
  commit("Deploys need a level (#11)", { "relay/src/links.ts": `export const a = 1;\n${json}`, "src-tauri/src/links.rs": "fn a() { level() }\n" });
  const r = run(deployed);
  expect(r.status).toBe(1);
  expect(r.stdout).toMatch(/^ {2}HOLD {2}[0-9a-f]{9} Deploys need a level \(#11\)$/m);
  expect(r.stdout).toContain('+ if (!body.level) return json({ error: "needs_redaction" }, 409);');
});

it("only asks for a read once a release has the app side", () => {
  const { git, commit, deployed, run } = repo();
  commit("Links need a level (#7)", { "relay/src/links.ts": `export const a = 1;\n${refuse}`, "src-tauri/src/links.rs": "fn a() { level() }\n" });
  git("tag", "v0.1.2");
  const r = run(deployed);
  expect(r.status).toBe(0);
  expect(r.stdout).toContain("against release v0.1.2");
  expect(r.stdout).toMatch(/^ {2}CHECK [0-9a-f]{9} Links need a level \(#7\)$/m);
  expect(r.stdout).not.toContain("changes the app too");
});

it("asks for a read, without holding, when an unreleased app change comes with no new refusal", () => {
  const { commit, deployed, run } = repo();
  commit("Darker blur (#10)", { "relay/src/links.ts": "export const a = 2;\n", "src-tauri/src/links.rs": "fn a() { dark() }\n" });
  const r = run(deployed);
  expect(r.status).toBe(0);
  expect(r.stdout).toMatch(/^ {2}CHECK [0-9a-f]{9} Darker blur \(#10\)$/m);
  expect(r.stdout).toContain("changes the app too, and v0.1.1 doesn't have it");
});

it("lists relay-only changes without a mark, and skips commits outside the relay", () => {
  const { commit, deployed, run } = repo();
  commit("Rename a constant (#8)", { "relay/src/links.ts": "export const b = 1;\n" });
  commit("App-only fix (#9)", { "src-tauri/src/links.rs": "fn b() {}\n" });
  const r = run(deployed);
  expect(r.status).toBe(0);
  expect(r.stdout).toMatch(/^ {8}[0-9a-f]{9} Rename a constant \(#8\)$/m);
  expect(r.stdout).not.toContain("App-only fix");
});

it("takes the commit /api/health reports, -dirty included, and refuses one it can't find", () => {
  const { deployed, run } = repo();
  expect(run(`${deployed}-dirty`).stdout).toContain("  none");
  const r = run("0".repeat(40));
  expect(r.status).toBe(2);
  expect(r.stderr).toContain("no such commit here");
});
