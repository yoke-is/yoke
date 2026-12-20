// Vitest's describe, it, test and expect are imported under their own names in every test file.
// A test file that renames one, or imports another module's function by one of those names,
// lets a block written the usual way call the wrong function: it runs no test and the file
// still reports green.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const NAMES = new Set(["describe", "it", "test", "expect"]);

/** Every test file vitest runs here: relay/ has its own runner. */
function testFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const p = join(dir, d.name);
    if (d.isDirectory()) return d.name === "node_modules" || d.name.startsWith(".") ? [] : testFiles(p);
    return /\.test\.m?[jt]sx?$/.test(d.name) ? [p] : [];
  });
}

/** Each import in `source` that renames one of Vitest's names, or takes one from another module. */
function shadowed(source: string): string[] {
  const file = ts.createSourceFile("t.ts", source, ts.ScriptTarget.Latest);
  const found: string[] = [];
  for (const s of file.statements) {
    if (!ts.isImportDeclaration(s) || !ts.isStringLiteral(s.moduleSpecifier)) continue;
    const named = s.importClause?.namedBindings;
    if (!named || !ts.isNamedImports(named)) continue;
    const from = s.moduleSpecifier.text;
    for (const e of named.elements) {
      const imported = (e.propertyName ?? e.name).text;
      const local = e.name.text;
      if (from === "vitest" ? NAMES.has(imported) && local !== imported : NAMES.has(local)) found.push(`${imported} as ${local} from "${from}"`);
    }
  }
  return found;
}

describe("test files", () => {
  it("tells a renamed or borrowed describe, it, test or expect", () => {
    expect(shadowed('import { describe as group, expect } from "vitest";')).toEqual(['describe as group from "vitest"']);
    expect(shadowed('import { describe } from "./selection";')).toEqual(['describe as describe from "./selection"']);
    expect(shadowed('import { describe as describeSelection } from "./selection";\nimport { describe, it } from "vitest";')).toEqual([]);
  });

  it("use Vitest's describe, it, test and expect under their own names", () => {
    const files = ["src", "dev", "scripts"].flatMap((d) => testFiles(join(ROOT, d)));
    expect(files.length).toBeGreaterThan(100);
    const bad = files.flatMap((f) => shadowed(readFileSync(f, "utf8")).map((x) => `${relative(ROOT, f)}: ${x}`));
    expect(bad).toEqual([]);
  });
});
