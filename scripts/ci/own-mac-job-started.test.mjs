import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const HOOK = "scripts/ci/own-mac-job-started.sh";
const dir = mkdtempSync(join(tmpdir(), "own-mac-hook-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const ours = { id: 7, full_name: "yoke-is/yoke" };
const fork = { id: 8, full_name: "someone/yoke" };
const pull = (repo) => ({ repository: ours, pull_request: { head: { repo } } });

let n = 0;
/**
 * Runs the hook as the runner does (`bash -e FILE`, a child of the job's process), then a step marked
 * `if: always()`. `body` is the event file: an object, raw text, or null for no file. `cancel` sends
 * the hook those signals once it has started to refuse.
 */
function job(event, body, { repo = "yoke-is/yoke", env = {}, cancel = [] } = {}) {
  const file = join(dir, `event-${n++}.json`);
  if (body !== null) writeFileSync(file, typeof body === "string" ? body : JSON.stringify(body));
  const child = spawn("/bin/sh", ["-c", `/bin/sh -c 'echo $$ >&3; exec /bin/bash -e ${HOOK}'; echo "hook $?"; echo always-step`], {
    stdio: ["ignore", "pipe", "inherit", "pipe"],
    detached: true, // A process group of its own, for SIGINT below.
    env: { PATH: "/usr/bin:/bin", GITHUB_REPOSITORY: repo, GITHUB_EVENT_NAME: event, GITHUB_EVENT_PATH: file, ...env },
  });
  let out = "";
  let pid = "";
  child.stdio[3].on("data", (chunk) => (pid += chunk));
  child.stdout.on("data", (chunk) => {
    out += chunk;
    // Bash drops a SIGINT that reaches it alone while it waits for `sleep`, so that one goes to both.
    if (out.includes("Refused: "))
      for (const signal of cancel.splice(0)) process.kill(signal === "SIGINT" ? -child.pid : Number(pid), signal);
  });
  return new Promise((done) => child.on("close", (_code, signal) => done({ out, signal })));
}

const allowed = { out: "hook 0\nalways-step\n", signal: null };
async function refused(run, why) {
  const result = await run;
  expect(result.signal).toBe("SIGKILL");
  expect(result.out).toContain("Refused: ");
  expect(result.out).not.toContain("always-step");
  if (why) expect(result.out).toContain(`Why: ${why}\n`);
}

describe.concurrent("the own Mac's guard", { timeout: 20_000 }, () => {
  it("lets a pull request from yoke-is/yoke's own branch start", async () => {
    expect(await job("pull_request", pull(ours))).toEqual(allowed);
  });

  it("ends the job, later steps included, for a pull request from a fork", async () => {
    await refused(job("pull_request", pull(fork)), "a fork");
    await refused(job("pull_request", pull({ ...fork, full_name: "yoke-is/yoke" })), "a fork");
    await refused(job("pull_request", pull({ ...fork, id: ours.id })), "a fork");
    await refused(job("pull_request", pull(null)), "the fork is gone");
  });

  it("ends a job of any other repository", async () => {
    await refused(job("pull_request", { ...pull(ours), repository: fork }), "another repository");
    await refused(job("pull_request", pull(ours), { repo: "someone/yoke" }), "another repository");
  });

  it("ends a job of any other event, a merge queue group's own push among them", async () => {
    const queued = { repository: ours, ref: "refs/heads/gh-readonly-queue/main/pr-1-abc" };
    await refused(job("push", queued), "not a pull request");
    const events = ["merge_group", "workflow_dispatch", "schedule", "pull_request_target", "issue_comment", "pull_request\n"];
    await Promise.all(events.map((event) => refused(job(event, pull(ours)), "not a pull request")));
  });

  it("ends a job when the event can't be read", async () => {
    await refused(job("pull_request", null), "no event file");
    await Promise.all(["", "{", "[]", "{}"].map((body) => refused(job("pull_request", body))));
    await refused(job("pull_request", { repository: ours }));
  });

  it("still ends a refused job that is cancelled meanwhile", async () => {
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
      const cancel = [signal];
      await refused(job("pull_request", pull(fork), { cancel }), "a fork");
      expect(cancel).toEqual([]);
    }
  });

  it("isn't swayed by Perl settings in the environment", async () => {
    await refused(job("pull_request", pull(fork), { env: { PERL5OPT: "-Mnonexistent", PERL5LIB: dir } }), "a fork");
  });
});
