import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// jsdom draws no layout, so this reads the rail's rules; dev/railAnswerDot.check.mjs measures the drawn dots.

const sheet = readFileSync(new URL("./styles.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

/** The declarations of the rule whose selector is exactly `selector`. */
function rule(selector: string): Record<string, string> {
  const body = [...sheet.matchAll(/([^{}]+)\{([^{}]*)\}/g)].find((m) => m[1].trim() === selector)?.[2];
  expect(body, selector).toBeDefined();
  return Object.fromEntries(body!.split(";").map((d) => d.split(/:(.*)/s).map((s) => s.trim())).filter(([k]) => k));
}

describe("chat rail marks", () => {
  const amber = rule(".rail-line i.cur");
  const red = rule(".rail-answer::before");

  it("draws a message waiting on your answer as a filled dark-red dot", () => {
    expect(red.background).toBe("var(--bad)");
    expect(red["border-radius"]).toBe("50%");
    expect(red["box-shadow"]).toBeUndefined();
  });

  it("makes that dot the size of the current prompt's amber dot", () => {
    expect(amber.width).toBe("8px");
    expect([red.width, red.height]).toEqual([amber.width, amber.height]);
  });

  it("keeps an @-mention a blue bar, not a dot", () => {
    const blue = rule(".rail-answer.mention::before");
    expect(blue.background).toBe("var(--mention)");
    expect(blue["border-radius"]).toBe("2px");
    expect(blue.width).toBe("auto");
  });
});
