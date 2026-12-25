#!/usr/bin/env node
/** Replay a fixed set of merged pull requests with a coding agent, to compare models and prompts.
 *  How to use it, and what its numbers can and can't say: docs/agent-benchmark.md.
 *
 *    node scripts/agent-bench.mjs check [--only ID]
 *    node scripts/agent-bench.mjs run --label NAME --results FILE --agent CMD --review CMD
 *         [--prompts REF] [--brief FILE] [--only ID] [--rounds 3] [--minutes 45]
 *    node scripts/agent-bench.mjs report --results FILE
 */
import { spawn, execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PROMPTS = ["AGENTS.md", "CLAUDE.md", "REVIEW.md"];
const BIG = 64 * 1024 * 1024;
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: BIG, stdio: ["ignore", "pipe", "pipe"] });

/** What an agent's command printed: its last message, its cost and its tokens. Reads the JSON of
 *  `claude -p --output-format json` and of `codex exec --json`; anything else is all message.
 *  A cost or token count that wasn't reported is null, never 0. */
export function readOutput(out) {
  const events = [];
  for (const text of [out, ...out.split("\n")]) {
    try { const v = JSON.parse(text); events.push(...(Array.isArray(v) ? v : [v])); } catch { continue; }
    if (text === out) break;
  }
  let text = null, cost = null, tokens = null;
  for (const e of events) {
    if (e?.type === "result") {
      text = e.result ?? "";
      if (typeof e.total_cost_usd === "number") cost = (cost ?? 0) + e.total_cost_usd;
    }
    if (e?.type === "item.completed" && e.item?.type === "agent_message") text = e.item.text;
    const u = e?.type === "result" || e?.type === "turn.completed" ? e.usage : null;
    // Codex counts cached input inside input_tokens; Claude counts it beside them.
    if (u) tokens = (tokens ?? 0) + (u.input_tokens ?? 0) + (u.output_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
  }
  return { text: text ?? out, cost, tokens };
}

/** Only a last line of exactly PASS passes: a review that ran out or answered something else doesn't. */
export const passed = (review) => review.trim().split("\n").at(-1).replace(/[*`.\s]/g, "") === "PASS";

/** One line per label. A replay "landed" when its review passed and the pull request's own tests pass. */
export function report(rows) {
  const lines = [];
  for (const label of new Set(rows.map((r) => r.label))) {
    const own = rows.filter((r) => r.label === label), landed = own.filter((r) => r.landed);
    const total = (key) => (own.some((r) => r[key] === null) ? null : own.reduce((n, r) => n + r[key], 0));
    // What the failed replays cost is part of what each landed one cost.
    const per = (key, show) => (total(key) === null ? "not reported" : landed.length ? show(total(key) / landed.length) : "none landed");
    const rounds = landed.length ? (landed.reduce((n, r) => n + r.rounds, 0) / landed.length).toFixed(1) : "none landed";
    const missed = own.filter((r) => r.reviewed && !r.solved).length;
    lines.push(`${label}: ${landed.length} of ${own.length} landed (${new Set(own.map((r) => r.task)).size} tasks)`,
      `  review rounds per landed: ${rounds}`,
      `  cost per landed: ${per("cost", (n) => `$${n.toFixed(2)}`)}`,
      `  tokens per landed: ${per("tokens", (n) => Math.round(n).toLocaleString("en-US"))}`,
      `  minutes per landed: ${per("minutes", (n) => n.toFixed(1))}`,
      `  passed review but failed the pull request's tests: ${missed}`);
  }
  return lines.join("\n");
}

const children = new Set(), copies = new Set();
const stop = (child, signal) => { try { process.kill(-child.pid, signal); } catch { /* already gone */ } };

/** Run a shell command in its own process group, so a time limit or Ctrl-C ends all it started. */
function sh(command, { cwd, input = "", minutes, env = process.env }) {
  return new Promise((resolve) => {
    const child = spawn("/bin/sh", ["-c", command], { cwd, env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    children.add(child);
    let out = "", err = "", late = false;
    const timer = setTimeout(() => { late = true; stop(child, "SIGKILL"); }, minutes * 60_000);
    child.stdout.setEncoding("utf8").on("data", (d) => { out += d; });
    child.stderr.setEncoding("utf8").on("data", (d) => { err += d; });
    child.stdin.on("error", () => {}); // It may exit without reading.
    child.stdin.end(input);
    child.on("close", (code) => { clearTimeout(timer); children.delete(child); resolve({ code, late, out, err }); });
  });
}

/** The agent gets this Mac's settings and sign-ins, but not the ones that make it part of a running
 *  swarm or session, nor GitHub's, where the answer is. */
function agentEnv(dir) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(KITCHEN_|CLAUDE_CODE_|CLAUDECODE$|CLAUDE_PID$|GH_|GITHUB_)/.test(k)));
  return { ...env, GH_CONFIG_DIR: join(dir, "no-gh"), GIT_TERMINAL_PROMPT: "0" };
}

/** The repo as it was before the pull request, with no history or remote to read the answer from. */
async function copyBefore(task, dir, prompts) {
  const work = join(dir, "work");
  mkdirSync(work);
  const tar = join(dir, "base.tar");
  git(ROOT, "archive", "-o", tar, `${task.merged}^`);
  execFileSync("tar", ["-xf", tar, "-C", work]);
  if (prompts) for (const file of PROMPTS) writeFileSync(join(work, file), git(ROOT, "show", `${prompts}:${file}`));
  git(work, "init", "-q", "-b", "main");
  git(work, "config", "user.name", "Benchmark");
  git(work, "config", "user.email", "benchmark@localhost");
  git(work, "config", "commit.gpgsign", "false");
  git(work, "config", "core.hooksPath", "/dev/null");
  save(work, "Start");
  const { code, err } = await sh("npm ci --no-audit --no-fund --prefer-offline", { cwd: work, minutes: 10 });
  if (code !== 0) throw new Error(`npm ci failed for ${task.id}: ${err.trim().split("\n").at(-1)}`);
  return work;
}
function save(work, message) {
  git(work, "add", "-A");
  git(work, "commit", "-q", "--allow-empty", "-m", message);
}

/** What the pull request's own tests say of `work`: "pass", "fail", or "didn't run", as when the code
 *  doesn't load; and which failed. The agent never sees them. */
async function grade(task, work) {
  for (const file of task.tests) writeFileSync(join(work, file), git(ROOT, "show", `${task.merged}:${file}`));
  const { code, late, out, err } = await sh(`npx vitest run ${task.tests.join(" ")}`, { cwd: work, minutes: 10 });
  const said = (out + err).replace(/\x1b\[[0-9;]*m/g, "");
  const failed = [...new Set([...said.matchAll(/^\s*FAIL\s+(.+)$/gm)].map((m) => m[1]))];
  if (late || !/^\s*Tests\s.*\d+ (passed|failed)/m.test(said)) return { verdict: "didn't run", failed };
  return { verdict: code === 0 ? "pass" : "fail", failed };
}

const buildPrompt = (task, brief, findings) => `${brief}You are working in a copy of the Yoke repo. Read AGENTS.md first and follow it, except its steps for the task tracker, pull requests, the merge queue and the final report: there are none here.

The task:
${task.ask}

Add or change tests for it, and run the tests and the typecheck for what you touched. Work only from this folder: don't look for this change on GitHub, on the web or elsewhere on this Mac. Don't commit.${findings ? `

An earlier attempt is already in the code. Its reviewer asked for changes. Fix what is right in this review:
${findings}` : ""}`;

const reviewPrompt = (task, base) => `Review a change to the Yoke repo that someone else made. Read REVIEW.md first; it sets the bar. Work only from this folder, and don't edit anything.

What was asked:
${task.ask}

The change is \`git diff ${base} HEAD\`. List each finding with its file and line and what goes wrong. End with one last line: PASS if nothing Critical, High or Important is left, otherwise FAIL.`;

async function replay(task, o, dir) {
  const started = Date.now();
  const work = await copyBefore(task, dir, o.prompts);
  const base = git(work, "rev-parse", "HEAD").trim();
  const env = agentEnv(dir);
  const spent = { cost: 0, tokens: 0 };
  const ask = async (command, input) => {
    const ran = await sh(command, { cwd: work, input, minutes: o.minutes, env });
    const said = readOutput(ran.out);
    // One call that didn't report makes the total unknown, not smaller.
    for (const key of ["cost", "tokens"]) spent[key] = spent[key] === null || said[key] === null ? null : spent[key] + said[key];
    const problem = ran.late ? `ran past ${o.minutes} minutes` : ran.code !== 0 ? `exited ${ran.code}: ${(ran.err || said.text).trim().slice(-300)}` : null;
    return { ...said, problem };
  };
  let rounds = 0, reviewed = false, findings = "", problem = null;
  while (rounds < o.rounds && !reviewed && !problem) {
    ({ problem } = await ask(o.agent, buildPrompt(task, o.brief, findings)));
    if (problem) { problem = `agent ${problem}`; break; }
    save(work, `Round ${rounds + 1}`);
    if (!git(work, "diff", "--name-only", base, "HEAD").trim()) { problem = "agent changed nothing"; break; }
    const built = git(work, "rev-parse", "HEAD").trim();
    const review = await ask(o.review, reviewPrompt(task, base));
    git(work, "reset", "-q", "--hard", built);
    git(work, "clean", "-fdq");
    if (review.problem) { problem = `reviewer ${review.problem}`; break; }
    rounds++;
    reviewed = passed(review.text);
    findings = review.text;
  }
  const minutes = (Date.now() - started) / 60_000;
  // Judged last, and never told to the agent, so passing them is worth something.
  const change = git(work, "diff", base, "HEAD");
  const { verdict, failed } = await grade(task, work), solved = verdict === "pass";
  return { at: new Date(started).toISOString(), label: o.label, task: task.id, landed: reviewed && solved, reviewed, solved, rounds, ...spent, minutes, problem, prompts: o.prompts, agent: o.agent, review: o.review, tests: verdict, failed, findings, change };
}

/** Each task's tests must fail before its pull request and pass after it, or they judge nothing. */
async function check(task, dir) {
  const work = await copyBefore(task, dir, null);
  const { verdict: before } = await grade(task, work);
  for (const file of git(ROOT, "diff", "--name-only", "--diff-filter=AM", `${task.merged}^`, task.merged).trim().split("\n")) {
    mkdirSync(dirname(join(work, file)), { recursive: true });
    writeFileSync(join(work, file), git(ROOT, "show", `${task.merged}:${file}`));
  }
  const { verdict: after } = await grade(task, work);
  const ok = before === "fail" && after === "pass";
  console.log(`${ok ? "ok" : "BROKEN"} ${task.id}: ${before} before, ${after} after`);
  return ok;
}

async function main() {
  const text = { type: "string" };
  const { values, positionals: [command] } = parseArgs({
    allowPositionals: true,
    options: { label: text, results: text, agent: text, review: text, brief: text, only: text, prompts: { ...text, default: "HEAD" }, rounds: { ...text, default: "3" }, minutes: { ...text, default: "45" }, tasks: { ...text, default: join(ROOT, "scripts/agent-bench.json") } },
  });
  const need = (...keys) => { for (const k of keys) if (!values[k]) throw new Error(`${command} needs --${k}`); };
  if (command === "report") {
    need("results");
    return console.log(report(readFileSync(values.results, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))));
  }
  if (command !== "check" && command !== "run") throw new Error("Say check, run or report. See docs/agent-benchmark.md.");
  const tasks = JSON.parse(readFileSync(values.tasks, "utf8")).filter((t) => !values.only || t.id === values.only);
  if (!tasks.length) throw new Error(`No task is called ${values.only}`);
  const o = { ...values, rounds: Number(values.rounds), minutes: Number(values.minutes) };
  if (!(Number.isInteger(o.rounds) && o.rounds > 0 && o.minutes > 0)) throw new Error("--rounds and --minutes must be more than 0");
  if (command === "run") {
    need("label", "results", "agent", "review");
    o.prompts = git(ROOT, "rev-parse", "--verify", `${o.prompts}^{commit}`).trim();
    o.brief = o.brief ? `${readFileSync(o.brief, "utf8").trim()}\n\n` : "";
    appendFileSync(o.results, ""); // Find out now, not after the first replay is paid for.
  }
  for (const task of tasks) {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "agent-bench-")));
    copies.add(dir);
    try {
      if (command === "check") { if (!(await check(task, dir))) process.exitCode = 1; continue; }
      const row = await replay(task, o, dir);
      appendFileSync(o.results, `${JSON.stringify(row)}\n`);
      console.log(`${row.landed ? "landed" : "not landed"} ${task.id}: ${row.rounds} review rounds, ${row.cost === null ? "cost not reported" : `$${row.cost.toFixed(2)}`}${row.problem ? `, ${row.problem}` : ""}`);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => { for (const c of children) stop(c, "SIGKILL"); for (const d of copies) rmSync(d, { recursive: true, force: true }); process.exit(130); });
  main().catch((e) => { console.error(e.message); process.exitCode = 2; });
}
