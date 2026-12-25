import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("./review_loop.py", import.meta.url));
const python = execFileSync("python3", ["-c", "import sys; print(sys.executable)"], { encoding: "utf8" }).trim();
const dir = mkdtempSync(join(tmpdir(), "review-loop-"));
beforeAll(() => writeFileSync(join(dir, "gh"), `#!/bin/sh\ncat "${dir}/comments"\n`, { mode: 0o755 }));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

type Comment = { authorAssociation: string; body: string };
const comment = (body: string, authorAssociation = "MEMBER"): Comment => ({ authorAssociation, body });
const review = (head: string, verdict: string, findings = "", { by = "sable", pr = "acme/app#7" } = {}) =>
  comment(`Review by ${by} of ${pr} at ${head.repeat(40)}: ${verdict}\n\n${findings}`);
const settled = "Review loop on acme/app#7 settled by birch";

function check(...comments: Comment[]) {
  writeFileSync(join(dir, "comments"), JSON.stringify({ comments }));
  const r = spawnSync(python, [script, "7", "--repo", "acme/app"], {
    encoding: "utf8", env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
  });
  return { status: r.status, said: r.stdout + r.stderr };
}
const inLoop = (...comments: Comment[]) => {
  const r = check(...comments);
  expect([0, 2], r.said).toContain(r.status);
  return r.status === 2;
};

const first = review("a", "FAIL", "1. **Important.** `src/chat.ts:100-120`: a deleted message stays searchable.");
const again = review("b", "FAIL", "The words are still found, at `src/chat.ts:128`.");

describe("the same finding on two heads", () => {
  it("is a loop when both reviews cite the same place, however they word it, and says what to do", () => {
    const r = check(first, again);
    expect(r.status).toBe(2);
    expect(r.said).toContain("PR #7 is in a review loop: a finding at src/chat.ts:128 came back at bbbbbbbbb");
    expect(r.said).toContain("Hand it to the project's lead");
    expect(r.said).toContain("\n  Review loop on acme/app#7 settled by LEAD-NAME\n");
  });

  it.each([
    ["the file without its folder", "chat.ts:101", true],
    ["a later line in a list", "`src/chat.ts:900, 118–119`", true],
    ["ten lines on", "src/chat.ts:130", true],
    ["further away", "src/chat.ts:131", false],
    ["another file", "src/board.ts:100", false],
    ["another file whose name ends the same", "src/oldchat.ts:100", false],
    ["no place", "The same thing happens.", false],
    ["the place of a finding it calls addressed", "- `src/chat.ts:100`: ADDRESSED.\n\nNew: src/board.ts:5", false],
    ["a finding it calls not addressed", "1. **Not addressed:** deleted words stay searchable.", true],
    ["a finding it calls partly addressed", "1. PARTIALLY ADDRESSED: the quote is still found.", true],
  ])("%s", (_, findings, expected) => {
    expect(inLoop(first, review("b", "FAIL", findings))).toBe(expected);
  });

  it("doesn't take a short name for the end of another file's name", () => {
    const short = review("a", "FAIL", "chat.ts:100");
    expect(inLoop(short, review("b", "FAIL", "src/chat.ts:100"))).toBe(true);
    expect(inLoop(short, review("b", "FAIL", "src/oldchat.ts:100"))).toBe(false);
  });

  it("isn't a loop when two reviewers find it on one head", () => {
    expect(inLoop(first, review("a", "FAIL", "src/chat.ts:100", { by: "finch" }))).toBe(false);
  });
});

it("three failed heads are a loop, whatever the findings", () => {
  const fails = ["a", "b", "c"].map((head, i) => review(head, "FAIL", `src/file${i}.ts:1`));
  expect(inLoop(...fails.slice(0, 2))).toBe(false);
  expect(check(...fails).said).toContain("reviews failed it at 3 different heads");
});

describe("what ends one", () => {
  it("the lead's comment, and the count starts again from there", () => {
    expect(inLoop(first, again, comment(`${settled}\n\nMove the check to the server.`))).toBe(false);
    expect(inLoop(first, again, comment(settled), review("c", "FAIL", "src/chat.ts:100"))).toBe(false);
    expect(inLoop(first, again, comment(settled), review("c", "FAIL", "src/chat.ts:100"), review("d", "FAIL", "src/chat.ts:100"))).toBe(true);
  });

  it.each([
    ["for another PR", comment("Review loop on acme/app#70 settled by birch")],
    ["without a name", comment("Review loop on acme/app#7 settled by ")],
    ["quoted further down", comment(`Post this:\n${settled}`)],
    ["from someone who can't write to the repo", comment(settled, "NONE")],
  ])("not a comment %s", (_, c) => expect(inLoop(first, again, c)).toBe(true));

  it("a PASS at a later head, but not over another reviewer's FAIL at the same head", () => {
    expect(inLoop(first, again, review("c", "PASS"))).toBe(false);
    expect(inLoop(first, again, review("b", "PASS", "", { by: "finch" }))).toBe(true);
    expect(inLoop(first, again, review("b", "PASS"))).toBe(false);
    expect(inLoop(first, again, review("c", "PASS with notes"))).toBe(true);
    expect(inLoop(first, again, review("c", "PASS (stacked, don't queue)"))).toBe(true);
  });

  it("each reviewer's own PASS, when two failed the same head", () => {
    const both = [first, again, review("b", "FAIL", "src/board.ts:5", { by: "finch" }), review("b", "PASS")];
    expect(inLoop(...both)).toBe(true);
    expect(inLoop(...both, review("b", "PASS", "", { by: "finch" }))).toBe(false);
  });
});

it("counts only verdicts on this PR, from people who can write to the repo", () => {
  expect(inLoop(first, { ...again, authorAssociation: "CONTRIBUTOR" })).toBe(false);
  expect(inLoop(first, review("b", "FAIL", "src/chat.ts:100", { pr: "acme/app#8" }))).toBe(false);
  expect(inLoop(first, review("b", "FAIL", "src/chat.ts:100", { pr: "acme/other#7" }))).toBe(false);
  expect(inLoop(first, comment("Not a review of src/chat.ts:100"), comment(""))).toBe(false);
});

it("takes a FAIL with a shorter repo name or in bold, but a PASS only as REVIEW.md words it", () => {
  for (const pr of ["app#7", "#7"]) {
    expect(inLoop(first, review("b", "FAIL", "src/chat.ts:100", { pr }))).toBe(true);
    expect(inLoop(first, again, review("c", "PASS", "", { pr }))).toBe(true);
  }
  expect(inLoop(first, review("b", "**FAIL**", "src/chat.ts:100"))).toBe(true);
  expect(inLoop(first, again, review("c", "**PASS**"))).toBe(true);
});

it("says it can't tell when GitHub's answer can't be read", () => {
  writeFileSync(join(dir, "comments"), "<html>");
  const r = spawnSync(python, [script, "7"], { encoding: "utf8", env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
  expect(r.status).toBe(1);
  expect(r.stderr).toContain("Could not tell whether PR #7 is in a review loop");
});
