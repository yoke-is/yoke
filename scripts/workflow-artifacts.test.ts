import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const dir = fileURLToPath(new URL("../.github/workflows/", import.meta.url));

// Steps of a workflow, split where a list item starts ("- uses:", "- name:", ...).
function steps(text: string): string[] {
  return text.split(/\n(?=\s*- [a-z-]+:)/);
}

it("names every failure upload per run attempt, so a re-run doesn't clash with the first upload", () => {
  const clashing: string[] = [];
  for (const file of readdirSync(dir).filter((f) => /\.ya?ml$/.test(f))) {
    for (const step of steps(readFileSync(dir + file, "utf8"))) {
      if (!step.includes("actions/upload-artifact") || !/if:\s*failure\(\)/.test(step)) continue;
      const name = step.match(/^\s*name:\s*(.+)$/m)?.[1] ?? "";
      if (!name.includes("github.run_attempt")) clashing.push(`${file}: ${name}`);
    }
  }
  expect(clashing).toEqual([]);
});
