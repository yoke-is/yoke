import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readOutput, report, verdictOf } from "./agent-bench.mjs";
import { gitFixtureEnv } from "./git-fixture-env";

const SCRIPT = join(__dirname, "agent-bench.mjs");

describe("what an agent's command printed", () => {
  it("reads Claude Code's cost, tokens and last message", () => {
    const out = JSON.stringify({ type: "result", result: "Done.", total_cost_usd: 0.25, usage: { input_tokens: 2, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 10 } });
    expect(readOutput(out)).toEqual({ text: "Done.", cost: 0.25, tokens: 117 });
  });
  it("counts Claude's subagents, and doesn't add up its running totals", () => {
    const result = (total_cost_usd: number, inputTokens: number) => JSON.stringify({ type: "result", result: "Done.", total_cost_usd, usage: { output_tokens: 1 }, modelUsage: { big: { inputTokens, outputTokens: 5 }, small: { cacheReadInputTokens: 4 } } });
    expect(readOutput(`${result(0.25, 1)}\n${result(0.75, 11)}`)).toEqual({ text: "Done.", cost: 0.75, tokens: 20 });
    const crashed = JSON.stringify({ type: "result", result: "", total_cost_usd: 0, usage: { output_tokens: 0 }, modelUsage: {} });
    expect(readOutput(`${result(3, 1)}\n${crashed}`)).toMatchObject({ cost: 3, tokens: 10 });
    expect(readOutput(crashed)).toMatchObject({ cost: null, tokens: null });
  });
  it("reads Codex's tokens without counting cached ones twice, and says it gave no cost", () => {
    const out = [
      { type: "item.completed", item: { type: "agent_message", text: "Looking" } },
      { type: "item.completed", item: { type: "agent_message", text: "All good\nPASS" } },
      { type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 80, output_tokens: 7 } },
    ].map((e) => JSON.stringify(e)).join("\n");
    expect(readOutput(out)).toEqual({ text: "All good\nPASS", cost: null, tokens: 107 });
  });
  it("takes anything else as the message, with nothing reported", () => {
    expect(readOutput("fine\nPASS\n")).toEqual({ text: "fine\nPASS\n", cost: null, tokens: null });
  });
});

it("takes a review's verdict from its last line only, and only when it is one", () => {
  expect(["x\nPASS", "**PASS**\n", "FAIL then fixed\nVerdict: PASS.", "PASS\nFAIL"].map(verdictOf)).toEqual(["PASS", "PASS", "PASS", "FAIL"]);
  for (const said of ["PASS\nbut one more thing", "End with PASS or FAIL", "This does not PASS.", "PASS once finding 1 is fixed", ""]) expect(verdictOf(said), said).toBeNull();
});

describe("the report", () => {
  const row = { label: "a", task: "t1", landed: true, reviewed: true, solved: true, rounds: 1, cost: 1, tokens: 1000, minutes: 2 };
  it("charges what the failed replays cost to the ones that landed", () => {
    const text = report([row, { ...row, task: "t2", landed: false, solved: false, rounds: 3, cost: 3 }, { ...row, label: "b", cost: null }]);
    expect(text).toContain("a: 1 of 2 landed (2 tasks)");
    expect(text).toContain("review rounds per landed: 1.0");
    expect(text).toContain("cost per landed: $4.00");
    expect(text).toContain("passed review but failed the pull request's tests: 1");
    expect(text.split("b: ")[1]).toContain("cost per landed: not reported");
  });
  it("says none landed rather than dividing by none", () => {
    expect(report([{ ...row, landed: false }])).toContain("cost per landed: none landed");
  });
});

// Each replay starts several processes, which a busy Mac or CI runner is slow to do.
describe("a replay", { timeout: 30_000 }, () => {
  const base = gitFixtureEnv({
    GIT_AUTHOR_NAME: "Tests", GIT_AUTHOR_EMAIL: "test@example.test", GIT_COMMITTER_NAME: "Tests", GIT_COMMITTER_EMAIL: "test@example.test",
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
  });
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

  /** A repo whose second commit is the merged pull request: it makes answer.txt say 42. `npm` and `npx`
   *  are stand-ins, so nothing is installed: the "tests" read answer.txt. */
  function repo() {
    const dir = mkdtempSync(join(tmpdir(), "agent-bench-test-"));
    dirs.push(dir);
    const root = join(dir, "repo"), bin = join(dir, "bin"), tmp = join(dir, "tmp");
    for (const d of [join(root, "scripts"), bin, tmp]) mkdirSync(d, { recursive: true });
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", env: base });
    copyFileSync(SCRIPT, join(root, "scripts/agent-bench.mjs"));
    for (const f of ["AGENTS.md", "CLAUDE.md", "REVIEW.md"]) writeFileSync(join(root, f), "old rules");
    writeFileSync(join(root, "answer.txt"), "0");
    git("init", "-q", "-b", "main"); git("add", "-A"); git("commit", "-q", "-m", "before");
    writeFileSync(join(root, "answer.txt"), "42");
    writeFileSync(join(root, "answer.test.ts"), "the hidden test");
    git("add", "-A"); git("commit", "-q", "-m", "SECRET merged change");
    writeFileSync(join(root, "scripts/agent-bench.json"), JSON.stringify([{ id: "t1", merged: git("rev-parse", "HEAD").trim(), ask: "Make the answer 42.", tests: ["answer.test.ts"] }]));
    writeFileSync(join(root, "AGENTS.md"), "new rules");
    git("commit", "-q", "-am", "new rules");
    const put = (name: string, body: string) => { writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`); chmodSync(join(bin, name), 0o755); return join(bin, name); };
    put("npm", "exit 0");
    put("npx", 'case "$(cat answer.txt)" in 42) echo " Tests  1 passed (1)";; broken) echo " Tests  no tests"; exit 1;; *) echo " FAIL  answer.test.ts > is 42" >&2; echo " Tests  1 failed (1)"; exit 1;; esac');
    const env = { ...base, PATH: `${bin}:${process.env.PATH}`, TMPDIR: tmp, KITCHEN_AGENT: "cook", GH_TOKEN: "secret", CLAUDE_CODE_SESSION_ID: "session", GIT_WORK_TREE: "/elsewhere", CLAUDE_CODE_OAUTH_TOKEN: "sign-in" };
    const results = join(dir, "results.jsonl"), args = (agent: string, review: string) => [join(root, "scripts/agent-bench.mjs"), "run", "--label", "a", "--results", results, "--agent", agent, "--review", review];
    const run = (agent: string, review: string, ...more: string[]) => {
      const ran = spawnSync(process.execPath, [...args(agent, review), ...more], { env, encoding: "utf8", cwd: dir });
      return { ...ran, rows: readFileSync(results, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) };
    };
    return { dir, tmp, put, run, env, args, check: () => spawnSync(process.execPath, [join(root, "scripts/agent-bench.mjs"), "check"], { env, encoding: "utf8" }) };
  }
  const says = (text: string) => `echo '${JSON.stringify({ type: "result", result: text, total_cost_usd: 0.5, usage: { output_tokens: 10 } })}'`;

  it("gives the reviewer's findings to the next round, and counts rounds and cost until it passes", () => {
    const r = repo();
    const agent = r.put("agent", `cat > ${r.dir}/prompt; if grep -q 'answer is 41' ${r.dir}/prompt; then printf 42 > answer.txt; else printf 41 > answer.txt; fi; ${says("done")}`);
    const review = r.put("review", `cat > /dev/null; if [ "$(cat answer.txt)" = 42 ]; then ${says("PASS")}; else ${says("the answer is 41\\nFAIL")}; fi`);
    const { rows, stdout } = r.run(agent, review);
    expect(rows).toEqual([expect.objectContaining({ label: "a", task: "t1", landed: true, reviewed: true, solved: true, rounds: 2, cost: 2, tokens: 40, problem: null })]);
    expect(stdout).toContain("landed t1: 2 review rounds, $2.00");
    expect(readdirSync(r.tmp)).toEqual([]);
  });

  it("shows the agent today's rules and nothing of the answer, the swarm or GitHub", () => {
    const r = repo();
    const agent = r.put("agent", `cat > ${r.dir}/prompt; { cat AGENTS.md; git log --all --format=%s; git remote; ls; echo "agent=[$KITCHEN_AGENT] token=[$GH_TOKEN] session=[$CLAUDE_CODE_SESSION_ID] signin=[$CLAUDE_CODE_OAUTH_TOKEN] tree=[$GIT_WORK_TREE]"; } > ${r.dir}/seen; printf 42 > answer.txt`);
    r.run(agent, "echo PASS");
    const seen = readFileSync(join(r.dir, "seen"), "utf8");
    expect(seen).toContain("new rules");
    expect(seen).toContain("Start");
    expect(seen).toContain("agent=[] token=[] session=[] signin=[sign-in] tree=[]");
    expect(seen + readFileSync(join(r.dir, "prompt"), "utf8")).not.toMatch(/SECRET|answer\.test/);
  });

  it("doesn't land a change its reviewer passed when the hidden tests fail, or when it no longer loads", () => {
    const r = repo();
    for (const answer of ["7", "broken"]) r.run(`printf ${answer} > answer.txt`, "echo PASS");
    const { rows } = r.run("printf 42 > answer.txt", "echo FAIL", "--rounds", "2");
    expect(rows.map((x: { landed: boolean; reviewed: boolean; solved: boolean; rounds: number }) => [x.landed, x.reviewed, x.solved, x.rounds])).toEqual([[false, true, false, 1], [false, true, false, 1], [false, false, true, 2]]);
  });

  it("keeps what a reviewer edits out of the change", () => {
    const r = repo();
    const { rows } = r.run("printf 7 > answer.txt", "printf 42 > answer.txt; echo PASS");
    expect(rows[0]).toMatchObject({ reviewed: true, solved: false, tests: "fail", failed: ["answer.test.ts > is 42"], change: expect.stringMatching(/^\+7$/m) });
  });

  it("records an agent that fails, changes nothing or runs too long, and says which", () => {
    const r = repo();
    r.run("echo no login >&2; exit 3", "echo PASS");
    r.run("true", "echo PASS");
    r.run("printf 42 > answer.txt", "echo I ran out");
    const { rows } = r.run("sleep 30", "echo PASS", "--minutes", "0.005");
    expect(rows.map((x: { problem: string }) => x.problem)).toEqual(["agent exited 3: no login", "agent changed nothing", "reviewer gave no verdict", "agent ran past 0.005 minutes"]);
    expect(rows.every((x: { landed: boolean; cost: unknown }) => !x.landed && x.cost === null)).toBe(true);
  });

  it("finds a script named from the folder it was started in", () => {
    const r = repo();
    r.put("agent", "printf 42 > answer.txt");
    expect(r.run("./bin/agent", "echo PASS").rows[0]).toMatchObject({ landed: true, problem: null });
  });

  it("ends what a finished agent left running, and doesn't wait for it", async () => {
    const r = repo();
    const { rows } = r.run(`sleep 60 & echo $! > ${r.dir}/pid; printf 42 > answer.txt`, "echo PASS");
    expect(rows[0]).toMatchObject({ landed: true, problem: null });
    const pid = Number(readFileSync(join(r.dir, "pid"), "utf8"));
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), 5_000);
  });

  it("doesn't wait for a command that got away into a group of its own", () => {
    const r = repo();
    const started = Date.now();
    const { rows } = r.run(`perl -e 'setpgrp; exec "sleep", "20"' & sleep 1; printf 42 > answer.txt`, "echo PASS");
    expect(rows[0]).toMatchObject({ landed: true, problem: null });
    expect(Date.now() - started).toBeLessThan(15_000);
  });

  it("keeps the change and the cost when the agent or the benchmark fails on the way", () => {
    const r = repo();
    r.run(`touch .git/index.lock; printf 42 > answer.txt; ${says("half")}; exit 1`, "echo PASS");
    const { rows, status } = r.run(`printf 42 > answer.txt; ${says("done")}`, `rm -rf .git; ${says("PASS")}`);
    expect(rows[0]).toMatchObject({ landed: false, solved: true, cost: 0.5, change: expect.stringMatching(/^\+42$/m) });
    expect(rows[1]).toMatchObject({ landed: false, cost: 1, problem: expect.stringContaining("the benchmark stopped"), change: expect.stringMatching(/^\+42$/m) });
    expect(status).toBe(0);
  });

  it("never commits to a repo around the temporary folder when an agent removed the copy's own", () => {
    const r = repo();
    const git = (...args: string[]) => execFileSync("git", args, { cwd: r.dir, encoding: "utf8", env: base });
    writeFileSync(join(r.dir, "mine.txt"), "saved");
    git("init", "-q"); git("add", "mine.txt"); git("commit", "-q", "-m", "mine");
    const { rows } = r.run("rm -rf .git; printf 42 > answer.txt", "echo PASS");
    expect(rows[0].problem).toContain("the benchmark stopped");
    expect(git("log", "--format=%s")).toBe("mine\n");
  });

  it.each(["the agent", "the grading"])("stopped with Ctrl-C during %s, ends it, removes the copy and records nothing", async (during) => {
    const r = repo();
    const hang = `sh -c 'echo $$ > ${r.dir}/pid; sleep 60'`;
    if (during === "the grading") r.put("npx", hang);
    const child = spawn(process.execPath, r.args(during === "the agent" ? hang : "printf 42 > answer.txt", "echo PASS"), { env: r.env });
    const ended = new Promise((resolve) => child.on("close", resolve));
    await vi.waitFor(() => expect(existsSync(join(r.dir, "pid")) && readFileSync(join(r.dir, "pid"), "utf8")).toMatch(/\d+\n/), 10_000);
    const pid = Number(readFileSync(join(r.dir, "pid"), "utf8"));
    expect(() => process.kill(pid, 0)).not.toThrow();
    child.kill("SIGINT");
    setTimeout(() => child.kill("SIGINT"), 200); // An impatient second press doesn't skip the cleanup.
    expect(await ended).toBe(130);
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), 5_000);
    expect(readdirSync(r.tmp)).toEqual([]);
    expect(readFileSync(join(r.dir, "results.jsonl"), "utf8")).toBe("");
  });

  it.each(["reset", "archive"])("records nothing when Ctrl-C reaches git %s too, as it does from a terminal", (step) => {
    const r = repo();
    const git = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    r.put("git", `[ "$1" = ${step} ] && { kill -INT $PPID; kill -INT $$; }; exec ${git} "$@"`);
    const { rows, stderr, status } = r.run("printf 42 > answer.txt", "echo PASS");
    expect(status).toBe(130);
    expect(stderr).toBe("");
    expect(rows).toEqual([]);
  });

  it("doesn't call a task broken when Ctrl-C reaches git during check", () => {
    const r = repo();
    const git = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    r.put("git", `[ "$1" = show ] && { kill -INT $PPID; kill -INT $$; }; exec ${git} "$@"`);
    const { stdout, status } = r.check();
    expect(status).toBe(130);
    expect(stdout).toBe("");
  });

  it("starts no background git maintenance, which could still be writing in the copy when it is removed", () => {
    const r = repo(), trace = join(r.dir, "trace");
    Object.assign(r.env, { GIT_TRACE: trace });
    expect(r.run("printf 42 > answer.txt", "echo PASS").rows[0]).toMatchObject({ landed: true });
    const ran = readFileSync(trace, "utf8");
    expect(ran).toMatch(/git commit .*Round 1/);
    expect(ran).not.toMatch(/maintenance run|gc --auto/);
  });

  it("goes on to the next task when a copy can't be removed, and says where it is", () => {
    const r = repo();
    const list = join(r.dir, "repo/scripts/agent-bench.json"), [task] = JSON.parse(readFileSync(list, "utf8"));
    writeFileSync(list, JSON.stringify([task, { ...task, id: "t2" }]));
    const { rows, stderr, status } = r.run("mkdir locked; touch locked/file; chmod 500 locked; printf 42 > answer.txt", "echo PASS");
    const left = readdirSync(r.tmp).map((d) => join(r.tmp, d));
    for (const d of left) chmodSync(join(d, "work/locked"), 0o755); // So the test's own cleanup can remove it.
    expect(rows.map((x: { task: string }) => x.task)).toEqual(["t1", "t2"]);
    expect(left).toHaveLength(2);
    for (const d of left) expect(stderr).toContain(`couldn't remove ${realpathSync(d)}: `);
    expect(status).toBe(0);
  });

  it.each([
    ["still removes the current one", "true", 1],
    ["says where the current one is when it can't be removed either", "mkdir locked; touch locked/file; chmod 500 locked", 2],
  ])("stopped with Ctrl-C after a copy couldn't be removed, %s", async (_, second, stuck) => {
    const r = repo();
    const list = join(r.dir, "repo/scripts/agent-bench.json"), [task] = JSON.parse(readFileSync(list, "utf8"));
    writeFileSync(list, JSON.stringify([task, { ...task, id: "t2" }]));
    const agent = r.put("agent", `if [ -e ${r.dir}/first ]; then ${second}; echo $$ > ${r.dir}/pid; exec sleep 60; fi; touch ${r.dir}/first; mkdir locked; touch locked/file; chmod 500 locked; printf 42 > answer.txt`);
    const child = spawn(process.execPath, r.args(agent, "echo PASS"), { env: r.env });
    let stderr = "";
    child.stderr.on("data", (d) => { stderr += d; });
    const ended = new Promise((resolve) => child.on("close", resolve));
    await vi.waitFor(() => expect(existsSync(join(r.dir, "pid"))).toBe(true), 15_000);
    child.kill("SIGINT");
    const code = await ended;
    const left = readdirSync(r.tmp).map((d) => join(r.tmp, d)), locked = left.filter((d) => existsSync(join(d, "work/locked")));
    for (const d of locked) chmodSync(join(d, "work/locked"), 0o755); // So the test's own cleanup can remove it.
    expect(code).toBe(130);
    expect(left).toEqual(locked);
    expect(left).toHaveLength(stuck);
    for (const d of left) expect(stderr).toContain(`couldn't remove ${realpathSync(d)}: `);
    expect(stderr.match(/couldn't remove/g)).toHaveLength(stuck);
  });

  it("prints a result it can't save and stops, rather than paying for the next", () => {
    const r = repo();
    const list = join(r.dir, "repo/scripts/agent-bench.json"), [task] = JSON.parse(readFileSync(list, "utf8"));
    writeFileSync(list, JSON.stringify([task, { ...task, id: "t2" }]));
    const agent = `echo x >> ${r.dir}/calls; printf 42 > answer.txt; mv ${r.dir}/results.jsonl ${r.dir}/moved; mkdir ${r.dir}/results.jsonl`;
    const ran = spawnSync(process.execPath, r.args(agent, "echo PASS"), { env: r.env, encoding: "utf8" });
    expect(ran.stdout).toContain("landed t1");
    const row = ran.stderr.split("\n").find((l) => l.startsWith("{")) ?? "null";
    expect(JSON.parse(row)).toMatchObject({ task: "t1", landed: true, change: expect.stringMatching(/^\+42$/m) });
    expect(ran.status).toBe(2);
    expect(readFileSync(join(r.dir, "calls"), "utf8")).toBe("x\n");
  });

  it("goes on to the next task when one can't be set up, and says so", () => {
    const r = repo();
    const list = join(r.dir, "repo/scripts/agent-bench.json"), [task] = JSON.parse(readFileSync(list, "utf8"));
    writeFileSync(list, JSON.stringify([task, { ...task, id: "t2" }]));
    r.put("npm", `[ -e ${r.dir}/tried ] && exit 0; touch ${r.dir}/tried; echo registry is down >&2; exit 1`);
    const { rows, stderr, status } = r.run("printf 42 > answer.txt", "echo PASS");
    expect(rows).toEqual([expect.objectContaining({ task: "t2", landed: true })]);
    expect(stderr).toBe("skipped t1: npm ci failed: registry is down\n");
    expect(status).toBe(1);
  });

  it("check proves a task's tests fail before its pull request and pass after", () => {
    const { stdout, status } = repo().check();
    expect(stdout).toBe("ok t1: fail before, pass after\n");
    expect(status).toBe(0);
  });

  it("check names a task that lists a test its pull request doesn't have, and goes on", () => {
    const r = repo();
    const list = join(r.dir, "repo/scripts/agent-bench.json"), [task] = JSON.parse(readFileSync(list, "utf8"));
    writeFileSync(list, JSON.stringify([{ ...task, id: "t0", tests: ["gone.test.ts"] }, task]));
    const { stdout, status } = r.check();
    expect(stdout).toMatch(/^BROKEN t0: .*gone\.test\.ts/);
    expect(stdout).toContain("\nok t1: fail before, pass after\n");
    expect(status).toBe(1);
  });
});
