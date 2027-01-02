import { expect, it } from "vitest";
import { prReferences } from "./prReferenceLogic";
it("recognizes explicit, sibling, qualified and contextual PR references", () => {
  const runs = prReferences("PR #326, yoke-site#58; yoke-is/yoke#12. https://github.com/yoke-is/yoke/pull/13. PRs #14 and #15");
  expect(runs.filter(r => r.kind === "pr").map(r => [r.text, r.repo, r.number])).toEqual([
    ["PR #326", null, 326], ["yoke-site#58", "yoke-site", 58], ["yoke-is/yoke#12", "yoke-is/yoke", 12],
    ["https://github.com/yoke-is/yoke/pull/13", "yoke-is/yoke", 13], ["#14", null, 14], ["#15", null, 15],
  ]);
  expect(runs.map(r=>r.text).join("")).toBe("PR #326, yoke-site#58; yoke-is/yoke#12. https://github.com/yoke-is/yoke/pull/13. PRs #14 and #15");
});
it("leaves ambiguous hashes, paths, code-file fragments and non-GitHub URLs alone", () => {
  for (const text of ["issue #12", "#123", "src/file.ts#58", "docs#0", "https://example.com/pull/1", "https://github.com.evil/pull/1", "PR #-1", "PR #9007199254740993"]) {
    expect(prReferences(text).filter(r=>r.kind === "pr")).toEqual([]);
  }
});

it("accepts qualified repository names containing dots", () => {
  expect(prReferences("vercel/next.js#42", true)).toEqual([{ kind: "pr", text: "vercel/next.js#42", repo: "vercel/next.js", number: 42 }]);
});

it("treats a compact PR prefix as context rather than a repository name", () => {
  expect(prReferences("PR#326")).toEqual([{ kind: "pr", text: "PR#326", repo: null, number: 326 }]);
});

it("does not reinterpret language versions or explicitly named issues and tasks as PRs", () => {
  for (const t of ["C#5", "issue#12", "PR #12 and bead #14 and issue #15"]) {
    expect(prReferences(t).filter(r=>r.kind === "pr").map(r=>r.number)).toEqual(t.startsWith("PR") ? [12] : []);
  }
});

it("keeps file-shaped paths literal regardless of directory", () => {
  for (const text of ["lib/index.ts#12", "app/page.tsx#5", "styles/main.css#7", "public/index.html#3", "cmd/server.go#10", "app/main.py#3", "docs/README.MD#2", "vercel/next.js#42"]) {
    expect(prReferences(text).filter(r=>r.kind === "pr")).toEqual([]);
  }
  expect(prReferences("PR #12 and #14").filter(r=>r.kind === "pr").map(r=>r.number)).toEqual([12, 14]);
});

it("in an agent's message, offers a bare number of 3 or more digits as a pull request to confirm", () => {
  const prs = (text: string, agent = true) => prReferences(text, false, agent).filter(r => r.kind === "pr");
  expect(prs("Second look at #955, then #1200.")).toEqual([
    { kind: "pr", text: "#955", repo: null, number: 955, confirm: true },
    { kind: "pr", text: "#1200", repo: null, number: 1200, confirm: true },
  ]);
  // A person's message keeps a bare number as text.
  expect(prs("Second look at #955", false)).toEqual([]);
  // Short numbers are ranks and counts; named issues and tasks stay theirs.
  for (const text of ["#1 priority, #12 next", "issue #955", "task #955"]) expect(prs(text)).toEqual([]);
  // With the word PR, a bare number is one as before, with no check first.
  expect(prs("PR #955 and #956")).toEqual([
    { kind: "pr", text: "PR #955", repo: null, number: 955 },
    { kind: "pr", text: "#956", repo: null, number: 956 },
  ]);
});

it("in an agent's message, reads a bare number after another repository's name as that repository's", () => {
  const prs = (text: string) => prReferences(text, false, true).filter(r => r.kind === "pr").map(r => [r.repo, r.number, r.kind === "pr" && r.confirm]);
  expect(prs("Merged yoke-site #67 and plow-pbc/kitchen #255; **yoke-site #68")).toEqual([
    ["yoke-site", 67, true], ["plow-pbc/kitchen", 255, true], ["yoke-site", 68, true],
  ]);
  // Even when the message says PR, and for a short number, it is never the project's.
  expect(prs("PR: yoke-is/yoke-site #9")).toEqual([["yoke-is/yoke-site", 9, true]]);
  // An ordinary word before it names no repository.
  expect(prs("Review #955")).toEqual([[null, 955, true]]);
});

it.each(["01M9R1DFEHMFYJGSZP7BT3DPGM", "s-01M9R1DFEHMFYJGSZP7BT3DPGM", "s-3f2b9c1a-7d4e-4b8a-9c2f-1a2b3c4d5e6f"])("reads no pull request in a reply of chat message %s", (id) => {
  for (const cited of [`msg-${id}#1`, `Yoke msg ${id}#1`]) {
    expect(prReferences(`PR #7 from ${cited}`).map((r) => [r.kind, r.text])).toEqual([["pr", "PR #7"], ["text", ` from ${cited}`]]);
  }
});
