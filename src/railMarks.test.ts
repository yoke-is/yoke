import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// jsdom draws no layout, so this reads the rail's rules; dev/railAnswerDot.check.mjs measures the drawn marks.

const sheet = readFileSync(new URL("./styles.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

/** The declarations of the one rule that lists `selector`: a second would override what this reads. */
function rule(selector: string): Record<string, string> {
  const found = [...sheet.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter((m) => m[1].split(",").some((s) => s.trim() === selector));
  expect(found.length, selector).toBe(1);
  const body = found[0][2];
  return Object.fromEntries(body.split(";").map((d) => d.split(/:(.*)/s).map((s) => s.trim())).filter(([k]) => k));
}

describe("chat rail marks", () => {
  const amber = rule(".rail-line i.cur");
  const bar = rule(".rail-answer::before");
  const dot = rule(".rail-answer::after");

  it("draws a message waiting on your answer as a red bar with a filled red dot on the line", () => {
    expect(bar.background).toBe("var(--bad)");
    expect(bar["border-radius"]).toBe("2px");
    expect(bar.width).toBe("100%");
    expect(dot.content).toBe('""');
    expect(dot.background).toBe("var(--bad)");
    expect(dot["border-radius"]).toBe("50%");
    expect(dot["box-shadow"]).toBeUndefined();
  });

  it("makes that dot the size of the current prompt's amber dot", () => {
    expect(amber.width).toBe("8px");
    expect([dot.width, dot.height]).toEqual([amber.width, amber.height]);
  });

  it("slides the amber dot over the red and blue dots, never under them", () => {
    // The marks' layer comes after the line in the rail, so without a stacking order it paints on top.
    expect(Number(amber["z-index"])).toBeGreaterThan(0);
    expect(rule(".rail-answers")["z-index"]).toBeUndefined();
    // On top, it still lets clicks through to the marks.
    expect(sheet).toMatch(/(^|\})\s*\.rail-line i \{[^}]*pointer-events: none/);
  });

  it("draws an @-mention the same way in blue: bar and dot", () => {
    expect(rule(".rail-answer.mention::before").background).toBe("var(--mention)");
    expect(rule(".rail-answer.mention::after").background).toBe("var(--mention)");
  });
});
