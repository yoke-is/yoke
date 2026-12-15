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
