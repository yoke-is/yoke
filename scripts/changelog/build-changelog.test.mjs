import { describe, expect, it } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gitFixtureEnv } from "../git-fixture-env";
import { mkdtempSync } from "../temp-folder";
import { beadIds, callCli, CATEGORIES, choreReason, chunks, curate, lateCommits, leak, onlyShas, partition, prompt, readCommits, runInEmptyFolder, MODEL, sync, SYSTEM, withDescriptions } from "./build-changelog.mjs";

const c = (o = {}) => ({ sha: "a".repeat(40), date: "2026-12-12T10:40:00-08:00", subject: "Board: drag cards (#42)", body: "", pr: 42, files: ["src/board.ts"], ...o });

describe("choreReason", () => {
  it("skips chores by subject and version bumps", () => {
    expect(choreReason(c({ subject: "chore: bump deps" }))).toBe("chore");
    expect(choreReason(c({ subject: "CI: cancel superseded runs" }))).toBe("chore");
    expect(choreReason(c({ subject: "docs(readme): typo" }))).toBe("chore");
    expect(choreReason(c({ subject: "Release 0.1.6 (#89)" }))).toBe("version bump");
    expect(choreReason(c({ subject: "Release v0.1.46: version, notes and pictures (#3542)" }))).toBe("version bump");
    expect(choreReason(c({ subject: "Release videos play in the changelog (#90)" }))).toBeNull();
  });
  it("skips commits that touch no product file", () => {
    expect(choreReason(c({ files: [".github/workflows/ci.yml", "README.md", "src/x.test.ts", "scripts/tests/a.sh"] }))).toBe("no product files");
  });
  it("counts markdown inside the app as product, and leaves style or build subjects to the model", () => {
    expect(choreReason(c({ files: ["src-tauri/preamble/v1.md"] }))).toBeNull();
    expect(choreReason(c({ subject: "Style: tighter rail spacing" }))).toBeNull();
    expect(choreReason(c({ subject: "Build: ship the voice model" }))).toBeNull();
  });
  it("keeps product changes, whatever the subject says", () => {
    expect(choreReason(c())).toBeNull();
    expect(choreReason(c({ subject: "Merge polled threads instead of overwriting lines" }))).toBeNull();
    expect(choreReason(c({ files: ["README.md", "src-tauri/src/lib.rs"] }))).toBeNull();
    expect(choreReason(c({ files: [] }))).toBeNull();
  });
});

describe("readCommits", () => {
  it("reads sha, date, subject, body, PR number and files from git log", () => {
    const log = "\x1e" + "b".repeat(40) + "\x1f2026-12-12T10:40:00-08:00\x1fBoard: drag cards (#42)\x1fLine one\nLine two\n\x1f\n\nsrc/board.ts\nsrc/board.test.ts\n" +
      "\x1e" + "c".repeat(40) + "\x1f2026-12-11T09:00:00-08:00\x1fFirst commit\x1f\x1f\n\nREADME.md\n";
    let args;
    const out = readCommits((a) => { args = a; return log; }, 10);
    expect(args).toContain("-n10");
    expect(out).toEqual([
      { sha: "b".repeat(40), date: "2026-12-12T10:40:00-08:00", subject: "Board: drag cards (#42)", body: "Line one\nLine two", pr: 42, files: ["src/board.ts", "src/board.test.ts"] },
      { sha: "c".repeat(40), date: "2026-12-11T09:00:00-08:00", subject: "First commit", body: "", pr: null, files: ["README.md"] },
    ]);
  });
});

describe("--only", () => {
  const a = "a".repeat(40), b = "b".repeat(40);
  it("reads just the named commits, however deep in history, instead of the newest ones", () => {
    let args;
    readCommits((x) => { args = x; return ""; }, 10, [a, b]);
    expect(args).toEqual(expect.arrayContaining(["--no-walk=unsorted", a, b]));
    expect(args.some((x) => /^-n/.test(x))).toBe(false);
  });
  it("takes full shas separated by spaces or commas, and nothing else", () => {
    expect(onlyShas(["--only", `${a}, ${b}`])).toEqual([a, b]);
    expect(onlyShas(["--limit", "3"])).toEqual([]);
    expect(() => onlyShas(["--only", "abc123"])).toThrow(/full/);
    expect(() => onlyShas(["--only", `${a} --backfill`])).toThrow(/full/);
    expect(() => onlyShas(["--only"])).toThrow(/full/);
  });
});

describe("partition", () => {
  const batch = [c(), c({ sha: "b".repeat(40), pr: null })];
  it("turns the reply into entries and skips, keeping only known areas and types", () => {
    const text = `Here you go: [
      {"commit":"aaaaaaaaaa","title":" Drag cards ","summary":"Move cards.","bullets":["a","b","c","d","e",1],"changeType":"odd","categories":["board","nope","chat","voice","agents"]},
      {"commit":"bbbbbbbbbb","skip":true},
      {"commit":"cccccccccc","title":"stray"}
    ]`;
    const { entries, skipped } = partition(text, batch);
    expect(skipped).toEqual([{ sha: "b".repeat(40), reason: "not user-facing" }]);
    expect(entries).toEqual([{
      sha: "a".repeat(40), pr: 42, shippedAt: "2026-12-12T10:40:00-08:00", title: "Drag cards", summary: "Move cards.",
      bullets: ["a", "b", "c", "d"], changeType: "enhancement", categories: ["board", "chat", "voice"],
    }]);
  });
  it("leaves a commit the reply doesn't name for the next run, and counts a repeat once", () => {
    const { entries, skipped } = partition('[{"commit":"aaaaaaaaaa","title":"x","summary":"y"},{"commit":"aaaaaaaaaa","skip":true}]', batch);
    expect(entries.map((e) => e.sha)).toEqual(["a".repeat(40)]);
    expect(skipped).toEqual([]);
  });
  it("holds an entry that repeats a bead id its commit named", () => {
    const named = [c({ subject: "Board: drag", body: "Cards move between columns (yoke-dqq)." })];
    const r = partition('[{"commit":"aaaaaaaaaa","title":"Drag","summary":"Closes yoke-dqq."}]', named);
    expect(r.held).toEqual([{ sha: "a".repeat(40), why: "a bead id" }]);
  });
  it("holds an entry that calls the swarm a kitchen, in any form", () => {
    for (const text of ["Each project gets its own kitchen", "Kitchens restart faster", "The KITCHEN view"]) {
      const r = partition(JSON.stringify([{ commit: "aaaaaaaaaa", title: "Swarms", summary: text }]), batch);
      expect(r.held, text).toEqual([{ sha: "a".repeat(40), why: "the word kitchen" }]);
    }
    const bullet = partition('[{"commit":"aaaaaaaaaa","title":"Swarms","summary":"Faster.","bullets":["A kitchen starts at once."]}]', batch);
    expect(bullet.held).toEqual([{ sha: "a".repeat(40), why: "the word kitchen" }]);
    const ok = partition('[{"commit":"aaaaaaaaaa","title":"Swarms","summary":"Each project gets its own swarm."}]', batch);
    expect(ok.held).toEqual([]);
  });
  it("ignores a commit id under 7 characters rather than guess", () => {
    const { entries, skipped } = partition('[{"commit":"a","title":"x","summary":"y"},{"commit":"bbbbbb","skip":true}]', batch);
    expect([entries, skipped]).toEqual([[], []]);
  });
  it("holds back an entry that names a person, a key, a path, a PR or a bead", () => {
    const r = partition('[{"commit":"aaaaaaaaaa","title":"Fix","summary":"Thanks to dana@example.com"},{"commit":"bbbbbbbbbb","title":"Ok","summary":"Cards drag."}]', batch);
    expect(r.held).toEqual([{ sha: "a".repeat(40), why: "an email address" }]);
    expect(r.entries.map((e) => e.sha)).toEqual(["b".repeat(40)]);
  });
});

describe("withDescriptions", () => {
  const read = (answer) => {
    const asked = [], warned = [];
    const fetcher = async (url, o) => { asked.push([url, o.headers.authorization]); return answer(url); };
    return { asked, warned, o: { token: "t", fetcher, warn: (m) => warned.push(m) } };
  };
  it("gives the model the pull request's own words", async () => {
    const r = read(() => ({ ok: true, json: async () => ({ body: "Groundwork.\n\nNothing in the app calls it yet." }) }));
    const batch = await withDescriptions([c(), c({ sha: "b".repeat(40), pr: null })], r.o);
    expect(r.asked).toEqual([["https://api.github.com/repos/yoke-is/yoke/pulls/42", "Bearer t"]]);
    expect(prompt(batch)).toContain("description: Groundwork. Nothing in the app calls it yet.");
    expect(prompt(batch).match(/description:/g)).toHaveLength(1);
    expect(r.warned).toEqual([]);
  });
  it("writes from the commit alone, with a warning, when the description can't be read", async () => {
    for (const answer of [() => ({ ok: false, status: 403 }), () => { throw new Error("offline"); }]) {
      const r = read(answer);
      expect(await withDescriptions([c()], r.o)).toEqual([c()]);
      expect(r.warned).toHaveLength(1);
    }
  });
});

describe("leak", () => {
  const e = (summary) => ({ title: "Title", summary, bullets: [] });
  const none = new Set();
  it.each([
    ["Uses sk-ant-abcdefgh12345", "a key"],
    ["Commit 4329116aa0bb12cd changed it", "a long hex string"],
    ["Fixed in src/board.ts today", "a file path"],
    ["Shipped in #85", "a PR number"],
  ])("%s → %s", (summary, why) => expect(leak(e(summary), none)).toBe(why));
  it("passes plain language, including numbers and slashes in prose", () => {
    expect(leak(e("Voice sends after 3 s, and on/off toggles work. Up to 40 agents."), none)).toBeNull();
    expect(leak({ title: "Drag cards", summary: "Move cards between columns.", bullets: ["Works with 2 or more boards"] }, none)).toBeNull();
    expect(leak(e("A Yoke-like flow, Yoke-wide settings, and yoke-wide defaults."), none)).toBeNull();
    expect(leak(e("Agents can read/write/edit/delete/rename/move files and folders."), none)).toBeNull();
    expect(leak(e("Undo/redo works everywhere, including drag-and-drop-between-columns-and-boards."), none)).toBeNull();
    expect(leak(e("Adds one-click-setup-for-2-or-more-agents and 3-column-drag-and-drop-between-boards."), none)).toBeNull();
    expect(leak(e("Served from cdn-images-2-for-every-mac-and-every-team-member.example"), none)).toBeNull();
    expect(leak(e("Runs in the yoke-app window, Yoke-v2 and Yoke-2025 style words pass."), none)).toBeNull();
  });
  it.each([
    ["Token aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3z", "a long token"],
    ["Base64 QWxhZGRpbjpvcGVuIHNlc2FtZQ+/aBcD1234xyZ", "a long token"],
    ["Token 3f9k2m8q1z7x4c6v0b5n8m2l4k6j9h1g3f5d7s9a", "a long token"],
    ["Fixes yoke-9m2", "a bead id"],
    ["Closes yoke-xlr.34", "a bead id"],
  ])("still catches %s", (summary, why) => {
    expect(leak(e(summary), none)).toBe(why);
  });
  it("holds an entry that names a bead id from its own commits, whatever its shape", () => {
    const ids = beadIds([c({ subject: "Remote agents: rename (yoke-xlr.34) (#85)", body: "Also fixes the yoke-desktop window (yoke-dqq, bd-a3f8.2)" })]);
    expect([...ids]).toEqual(["yoke-xlr.34", "yoke-dqq", "bd-a3f8.2"]);
    expect(leak(e("The yoke-desktop window opens faster"), ids)).toBeNull();
    for (const summary of ["Closes Yoke-DQQ", "Fixes yoke-xlr.34", "See bd-a3f8.2"]) expect(leak(e(summary), ids)).toBe("a bead id");
    expect(leak(e("Works in the yoke-app window"), ids)).toBeNull();
    expect([...beadIds([c({ subject: "x", body: "", files: ["src/yoke-server.ts"] })])]).toEqual([]);
    expect(leak(e("Fixes bd-2fa"), none)).toBe("a bead id");
    expect(leak(e("Closes yoke-xyz"), none)).toBeNull();   // a letters-only id no commit named: left to the prompt
  });
});

describe("sync", () => {
  const NOW = Date.parse("2026-12-12T20:00:00Z");
  const reply = (batch) => JSON.stringify(batch.map((b) => ({ commit: b.sha.slice(0, 10), title: `T ${b.sha[0]}`, summary: "S", changeType: "feature", categories: ["board"] })));
  const run = async (fresh, opts = {}) => {
    const posts = [];
    const r = await sync({ fresh, llm: async (b) => reply(b), post: async (p) => { posts.push(p); return p.entries.length; }, limit: 40, now: NOW, log: () => {}, ...opts });
    return { r, posts };
  };
  it("emails only recent entries; older ones and chores are stored as history", async () => {
    const { r, posts } = await run([
      c({ sha: "a".repeat(40), date: "2026-12-12T10:00:00Z" }),
      c({ sha: "b".repeat(40), date: "2026-12-01T10:00:00Z" }),
      c({ sha: "d".repeat(40), subject: "CI: faster", files: [".github/workflows/ci.yml"] }),
    ]);
    expect(posts.map((p) => [p.backfill, p.entries.map((e) => e.sha[0]), p.skipped.map((s) => s.sha[0])]))
      .toEqual([[true, ["b"], ["d"]], [false, ["a"], []]]);
    expect(r).toMatchObject({ inserted: 2, news: 1, skipped: 1, allFailed: false });
  });
  it("emails at most 10 entries from one run, the newest; an entry with no readable date is never emailed", async () => {
    const fresh = Array.from({ length: 12 }, (_, i) => c({ sha: (i + 1).toString(16).repeat(40), date: new Date(NOW - (i + 1) * 60_000).toISOString() }));
    const warned = [];
    const { posts } = await run(fresh, { warn: (m) => warned.push(m) });
    const mailed = posts.filter((p) => !p.backfill).flatMap((p) => p.entries.map((e) => e.sha[0]));
    expect(mailed).toEqual(["1", "2", "3", "4", "5", "6", "7", "8", "9", "a"]);
    expect(warned).toEqual(["2 recent entries over this run's limit of 10 emails are stored without an email."]);
    const undated = await run([c({ date: "not a date" })]);
    expect(undated.posts.map((p) => p.backfill)).toEqual([true]);
  });
  it("warns about a held-back entry and leaves its commit for the next run", async () => {
    const warned = [];
    const { posts } = await run([c({ date: "2026-12-12T10:00:00Z" })], { llm: async (b) => JSON.stringify([{ commit: b[0].sha.slice(0, 10), title: "x", summary: "see #12" }]), warn: (m) => warned.push(m) });
    expect(warned).toEqual(["aaaaaaaaaa held back: its entry contained a PR number; written again next run."]);
    expect(posts.flatMap((p) => [...p.entries, ...p.skipped])).toEqual([]);
  });
  it("fails the run when yoke.is refuses a post", async () => {
    await expect(run([c()], { post: async () => { throw new Error("HTTP 422"); } })).rejects.toThrow("HTTP 422");
  });
  it("on a backfill, nothing is emailed", async () => {
    const { posts } = await run([c({ date: "2026-12-12T10:00:00Z" })], { backfill: true });
    expect(posts.every((p) => p.backfill)).toBe(true);
  });
  it("still stores chores when every model batch fails, and says so", async () => {
    const { r, posts } = await run([c(), c({ sha: "d".repeat(40), subject: "chore: x" })], { llm: async () => { throw new Error("529"); } });
    expect(r.allFailed).toBe(true);
    expect(posts[0].skipped.map((s) => s.sha[0])).toEqual(["d"]);
  });
  it("sends at most `limit` commits to the model", async () => {
    const seen = [];
    await run(Array.from({ length: 12 }, (_, i) => c({ sha: i.toString(16).repeat(40) })), { limit: 9, llm: async (b) => { seen.push(b.length); return reply(b); } });
    expect(seen).toEqual([8, 1]);
  });
});

// Each case starts node processes, up to six, which can pass 5 s on a busy machine.
describe("callCli", { timeout: 30_000 }, () => {
  const script = fileURLToPath(new URL("./build-changelog.mjs", import.meta.url));
  // A stand-in `claude`. FAKE_MODE "ok" answers with its arguments, its input, the auth variables it was
  // given and its call count; "fail" exits 1 on stderr; "is_error" reports an error the way --output-format json
  // does; "auth" is the CLI's rejected-token exit; "garbled" isn't JSON; "flaky" fails twice, then answers;
  // "hang" never answers.
  const fake = () => {
    const dir = mkdtempSync(join(tmpdir(), "fake-claude-"));
    const bin = join(dir, "claude");
    writeFileSync(bin, `#!/usr/bin/env node
const fs = require("node:fs");
const mode = process.env.FAKE_MODE;
const env = {};
for (const k of ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_API", "ANTHROPIC_AUTH_TOKEN", "CHANGELOG_TOKEN", "GH_TOKEN"]) env[k] = process.env[k] ?? null;
const count = ${JSON.stringify(join(dir, "count"))};
const n = fs.existsSync(count) ? Number(fs.readFileSync(count, "utf8")) : 0;
fs.writeFileSync(count, String(n + 1));
if (mode === "hang") { setInterval(() => {}, 1000); return; }
if (mode === "auth") { process.stdout.write(JSON.stringify({ is_error: true, result: "Failed to authenticate. API Error: 401 OAuth access token is invalid." })); process.exit(1); }
if (mode === "fail" || (mode === "flaky" && n < 2)) { process.stderr.write("API Error: 529 Overloaded"); process.exit(1); }
if (mode === "is_error") { process.stdout.write(JSON.stringify({ is_error: true, result: "API Error: 500 Internal server error" })); process.exit(0); }
if (mode === "limit") { process.stdout.write(JSON.stringify({ is_error: true, result: process.env.FAKE_SAYS })); process.exit(0); }
if (mode === "garbled") { process.stdout.write("not json"); process.exit(0); }
process.stdout.write(JSON.stringify({ is_error: false, result: JSON.stringify({ args: process.argv.slice(2), env, calls: n + 1, input: fs.readFileSync(0, "utf8") }) }));
`);
    chmodSync(bin, 0o755);
    return bin;
  };
  const withEnv = async (own, fn) => {
    // The call's folder goes inside the stand-in's, which is removed even when this run is stopped.
    const vars = { TMPDIR: dirname(own.CLAUDE_BIN), ...own };
    const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
    Object.assign(process.env, vars);
    try {
      return await fn();
    } finally {
      for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  };
  const noWait = async () => {};

  it("runs on the subscription token: passes CLAUDE_CODE_OAUTH_TOKEN, never an API key or the yoke.is token", async () => {
    const vars = { FAKE_MODE: "ok", CLAUDE_BIN: fake(), CLAUDE_CODE_OAUTH_TOKEN: "oauth", ANTHROPIC_API_KEY: "key", ANTHROPIC_API: "key", ANTHROPIC_AUTH_TOKEN: "key", CHANGELOG_TOKEN: "site", GH_TOKEN: "gh" };
    const out = JSON.parse(await withEnv(vars, () => callCli([c()], { wait: noWait })));
    expect(out.env).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: "oauth", ANTHROPIC_API_KEY: null, ANTHROPIC_API: null, ANTHROPIC_AUTH_TOKEN: null, CHANGELOG_TOKEN: null, GH_TOKEN: null });
    expect(out.args.slice(0, 3)).toEqual(["-p", "--model", MODEL]);
  });
  it("curates a batch from its pull requests' descriptions too, however late in one the news comes", async () => {
    const body = `${"Checks and tables. ".repeat(300)}\n\nNothing in the app calls it yet.`;
    const fetcher = async () => ({ ok: true, json: async () => ({ body }) });
    const out = JSON.parse(await withEnv({ FAKE_MODE: "ok", CLAUDE_BIN: fake() }, () => curate([c()], { fetcher })));
    expect(out.input).toContain("description: Checks and tables.");
    expect(out.input).toContain("Nothing in the app calls it yet.");
  });
  it("runs with no tools, settings or MCP servers", async () => {
    const { args } = JSON.parse(await withEnv({ FAKE_MODE: "ok", CLAUDE_BIN: fake() }, () => callCli([c()], { wait: noWait })));
    const after = (flag) => args[args.indexOf(flag) + 1];
    expect(after("--tools")).toBe("");
    expect(after("--setting-sources")).toBe("");
    expect(after("--mcp-config")).toBe('{"mcpServers":{}}');
    expect(args).toContain("--strict-mcp-config");
  });
  // A stand-in and a temporary folder of its own, so another run's folders don't count.
  const alone = () => {
    const bin = fake();
    const temp = join(dirname(bin), "temp");
    mkdirSync(temp);
    return { bin, temp };
  };
  it("removes the folder it runs in, after an answer and after a failure", async () => {
    for (const mode of ["ok", "fail", "missing"]) {
      const { bin, temp } = alone();
      const vars = { FAKE_MODE: mode, CLAUDE_BIN: mode === "missing" ? join(temp, "none") : bin, TMPDIR: temp };
      const call = withEnv(vars, () => callCli([c()], { wait: noWait }));
      if (mode === "ok") await call;
      else await expect(call).rejects.toThrow(mode === "fail" ? "claude: exit 1" : "ENOENT");
      expect(readdirSync(temp), mode).toEqual([]);
    }
  });
  it("says a call got no answer in time, also when the command then exits as if all were well", async () => {
    const stays = 'process.on("SIGTERM", () => process.exit(0)); setInterval(() => {}, 1000);';
    const { status, error } = await withEnv({ CLAUDE_BIN: fake() }, () => runInEmptyFolder(process.execPath, ["-e", stays], { input: "", env: process.env, timeout: 1500 }));
    expect({ status, said: error.message }).toEqual({ status: null, said: "no answer after 1.5 s" });
  });
  it("doesn't wait for a late command's own child, which still holds its output open", async () => {
    const start = Date.now();
    const { error } = await withEnv({ CLAUDE_BIN: fake() }, () => runInEmptyFolder("sh", ["-c", "sleep 25 & wait"], { input: "", env: process.env, timeout: 500 }));
    expect(error.message).toBe("no answer after 0.5 s");
    expect(Date.now() - start).toBeLessThan(15_000);
  });
  it("still gives the answer when the folder can't be removed", async () => {
    const { bin, temp } = alone();
    const { stdout } = await withEnv({ CLAUDE_BIN: bin, TMPDIR: temp }, () => runInEmptyFolder("sh", ["-c", "mkdir d; touch d/f; chmod 555 d; echo answer"], { input: "", env: process.env }));
    for (const dir of readdirSync(temp)) chmodSync(join(temp, dir, "d"), 0o755);
    expect(stdout).toBe("answer\n");
  });
  it("removes it when the run is stopped during a call", async () => {
    const { bin, temp } = alone();
    const repo = join(dirname(bin), "repo");
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(join(repo, "src/board.ts"), "");
    const gitEnv = gitFixtureEnv({ GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" });
    for (const args of [["init", "-q"], ["add", "."], ["commit", "-qm", "Board: drag cards"]]) execFileSync("git", args, { cwd: repo, env: gitEnv });
    const site = createServer((_req, res) => res.end('{"shas":[]}'));
    await new Promise((resolve) => site.listen(0, "127.0.0.1", resolve));
    try {
      const env = { ...gitEnv, FAKE_MODE: "hang", CLAUDE_BIN: bin, TMPDIR: temp, CHANGELOG_TOKEN: "site", CHANGELOG_URL: `http://127.0.0.1:${site.address().port}` };
      const sync = spawn(process.execPath, [script], { cwd: repo, env, stdio: "ignore" });
      const ended = new Promise((resolve) => sync.on("close", resolve));
      await expect.poll(() => existsSync(join(dirname(bin), "count")), { timeout: 20_000 }).toBe(true);
      expect(readdirSync(temp)).toHaveLength(1);
      sync.kill("SIGTERM");
      expect(await ended).toBe(143);
      expect(readdirSync(temp)).toEqual([]);
    } finally {
      site.close();
    }
  });
  it("tries a failed call 3 times, waiting longer each time", async () => {
    const waits = [];
    const out = JSON.parse(await withEnv({ FAKE_MODE: "flaky", CLAUDE_BIN: fake() }, () => callCli([c()], { wait: async (ms) => waits.push(ms) })));
    expect(out.calls).toBe(3);
    expect(waits).toEqual([15000, 30000]);
  });
  it("gives up after 3 tries, saying what the CLI said", async () => {
    for (const [mode, said] of [["fail", "claude: exit 1: API Error: 529 Overloaded"], ["is_error", "claude: API Error: 500 Internal server error"], ["garbled", "claude: output isn't JSON: not json"]]) {
      const waits = [];
      await withEnv({ FAKE_MODE: mode, CLAUDE_BIN: fake() }, () => expect(callCli([c()], { wait: async (ms) => waits.push(ms) })).rejects.toThrow(said));
      expect(waits, mode).toEqual([15000, 30000]);
    }
  });
  it("doesn't retry a usage limit, which resets in hours", async () => {
    for (const says of ["Claude AI usage limit reached|1765600000", "You've hit your limit · resets 3pm (America/Los_Angeles)", "You've hit your weekly limit · resets 2am (UTC)"]) {
      const waits = [];
      await withEnv({ FAKE_MODE: "limit", FAKE_SAYS: says, CLAUDE_BIN: fake() }, () => expect(callCli([c()], { wait: async (ms) => waits.push(ms) })).rejects.toThrow(says));
      expect(waits, says).toEqual([]);
    }
  });
  it("still retries a rate limit that clears in seconds", async () => {
    for (const says of ["API Error: 429 Rate limit reached", "You've hit your rate limit, retry in 30s"]) {
      const waits = [];
      await withEnv({ FAKE_MODE: "limit", FAKE_SAYS: says, CLAUDE_BIN: fake() }, () => expect(callCli([c()], { wait: async (ms) => waits.push(ms) })).rejects.toThrow(says));
      expect(waits, says).toEqual([15000, 30000]);
    }
  });
  it("doesn't retry a rejected token, and quotes the CLI's reason", async () => {
    const waits = [];
    await withEnv({ FAKE_MODE: "auth", CLAUDE_BIN: fake() }, () =>
      expect(callCli([c()], { wait: async (ms) => waits.push(ms) })).rejects.toThrow("claude: exit 1: Failed to authenticate. API Error: 401 OAuth access token is invalid."));
    expect(waits).toEqual([]);
  });
});

describe("lateCommits", () => {
  it("flags commits older than 2 hours only", () => {
    const now = Date.parse("2026-12-12T20:00:00Z");
    const fresh = [c({ sha: "1".repeat(40), date: "2026-12-12T17:59:00Z" }), c({ sha: "2".repeat(40), date: "2026-12-12T18:01:00Z" })];
    expect(lateCommits(fresh, now).map((x) => x.sha[0])).toEqual(["1"]);
  });
});

describe("errors", () => {
  it("throws on a reply with no JSON array, so the batch is retried", () => {
    expect(() => partition("sorry", [c()])).toThrow(SyntaxError);
  });
});

describe("prompt and chunks", () => {
  it("gives the model short shas, subjects, bodies and files, and the areas yoke.is knows", () => {
    const p = prompt([c({ body: "x\n\ny" })]);
    expect(p).toContain("1. commit aaaaaaaaaa\nsubject: Board: drag cards (#42)\nbody: x y\nfiles: src/board.ts");
    for (const slug of CATEGORIES) expect(SYSTEM).toContain(`"${slug}"`);
    expect(SYSTEM).toMatch(/NO PII/);
    expect(SYSTEM).toMatch(/say "swarm", never "kitchen"/);
    expect(SYSTEM).toMatch(/nothing changes for people yet .* skip the commit/);
  });
  it("splits entries and skips into posts of at most 100 items", () => {
    const parts = chunks(Array.from({ length: 150 }, (_, i) => ({ sha: String(i) })), [{ sha: "s" }]);
    expect(parts.map((p) => [p.entries.length, p.skipped.length])).toEqual([[100, 0], [50, 1]]);
  });
});
