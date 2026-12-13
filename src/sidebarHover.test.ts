import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// The sidebar's full-width rows share one hover: a slightly darker shade of the sidebar. A white fill
// reads as a stray bar against the warm grey, and a row with no hover reads as dead.

const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8");

function hoverBackground(row: string): string | undefined {
  for (const m of css.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
    const selectors = m[1].split(",").map((s) => s.trim());
    if (selectors.includes(`${row}:hover`)) return m[2].match(/(?:^|[;\s])background\s*:\s*([^;]+)/)?.[1].trim();
  }
  return undefined;
}

describe("sidebar row hover", () => {
  it.each([".side .person-chip", ".side .add", ".proj"])("%s darkens on hover", (row) => {
    expect(hoverBackground(row)).toBe("var(--side-hover)");
  });

  it("the hover shade sits between the sidebar and the selected row", () => {
    const value = (name: string) => parseInt(css.match(new RegExp(`--${name}:\\s*#([0-9a-f]{6})`, "i"))![1].slice(0, 2), 16);
    expect(value("side-hover")).toBeLessThan(value("side"));
    expect(value("side-hover")).toBeGreaterThan(value("side-sel"));
  });
});
