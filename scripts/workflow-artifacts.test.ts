import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const dir = fileURLToPath(new URL("../.github/workflows/", import.meta.url));

// Steps of a workflow, split where a list item starts ("- uses:", "- name:", ...).
function steps(text: string): string[] {
  return text.split(/\n(?=\s*- [a-z-]+:)/);
}

// The artifact's name is the `name:` under `with:`, not the step's own name.
function artifactName(step: string): string {
  const inputs = step.split(/^\s*with:\s*$/m)[1] ?? "";
  return inputs.match(/^\s*name:\s*(.+)$/m)?.[1] ?? "(no name)";
}

it("names each upload that runs on failure per run attempt, so a re-run doesn't clash with the first upload", () => {
  const clashing: string[] = [];
  for (const file of readdirSync(dir).filter((f) => /\.ya?ml$/.test(f))) {
    for (const step of steps(readFileSync(dir + file, "utf8"))) {
      if (!step.includes("actions/upload-artifact") || !/^\s*if:.*\bfailure\(\)/m.test(step)) continue;
      const name = artifactName(step);
      if (!name.includes("github.run_attempt")) clashing.push(`${file}: ${name}`);
    }
  }
  expect(clashing).toEqual([]);
});
