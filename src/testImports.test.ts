import { readdirSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";

/** `Promise.all` over two or more `import()` calls of the app's own modules. */
const AT_ONCE = /Promise\.all\(\s*\[[^\]]*\bimport\(\s*["'`]\.[^\]]*\bimport\(\s*["'`]\./;

it("tests load the app's modules one after another, never at once", () => {
  // Modules that import each other in a circle can leave Vitest waiting on itself when they load together: the hook
  // then runs to its whole limit using no CPU, which reads as a slow Mac.
  const files = (readdirSync("src", { recursive: true }) as string[]).filter((f) => f.endsWith(".test.ts") && f !== "testImports.test.ts");
  expect(files.length).toBeGreaterThan(100);
  expect(files.filter((f) => AT_ONCE.test(readFileSync(`src/${f}`, "utf8")))).toEqual([]);
});

it("knows that form from the ones that are fine", () => {
  expect(AT_ONCE.test('await Promise.all([import("../chat"), import("./chatView")])')).toBe(true);
  expect(AT_ONCE.test("await Promise.all([\n  import('../chat'),\n  import('./chatView'),\n])")).toBe(true);
  expect(AT_ONCE.test('[await import("../chat"), await import("./chatView")]')).toBe(false);
  expect(AT_ONCE.test('await Promise.all([import("./chatView"), ready()])')).toBe(false);
  expect(AT_ONCE.test('await Promise.all([import("node:fs"), import("node:path")])')).toBe(false);
});
