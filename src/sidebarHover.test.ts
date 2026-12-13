import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// The sidebar's controls share one hover: a slightly darker shade of the sidebar. A white fill reads
// as a stray bar against the warm grey, and a row with no hover reads as dead.

const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

/** The background the last rule naming `selector` sets, as the cascade would leave it. */
function background(selector: string): string | undefined {
  let found: string | undefined;
  for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!m[1].split(",").map((s) => s.trim()).includes(selector)) continue;
    found = m[2].match(/(?:^|[;\s])background\s*:\s*([^;]+)/)?.[1].trim() ?? found;
  }
  return found;
}

function luminance(name: string): number {
  const hex = css.match(new RegExp(`--${name}:\\s*#([0-9a-f]{6})`, "i"))![1];
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

describe("sidebar hover", () => {
  it.each([".side .person-chip:hover", '.side .person-chip[aria-expanded="true"]', ".side .add:hover", ".side .add-proj:hover", ".proj:hover"])(
    "%s uses the sidebar hover shade",
    (selector) => {
      expect(background(selector)).toBe("var(--side-hover)");
    },
  );

  it("the hover shade sits between the sidebar and the selected row", () => {
    expect(luminance("side-hover")).toBeLessThan(luminance("side"));
    expect(luminance("side-hover")).toBeGreaterThan(luminance("side-sel"));
  });
});
