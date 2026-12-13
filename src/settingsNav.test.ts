import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// The selected Settings section is marked by a plain background, never a colored edge bar.
describe("Settings navigation", () => {
  it("marks the selected section without a left accent bar", () => {
    const css = readFileSync(new URL("./settings.css", import.meta.url), "utf8");
    const rules = [...css.matchAll(/([^{}]*settings-nav[^{}]*)\{([^}]*)\}/g)];
    const selected = rules.filter(([, sel]) => sel.includes("aria-current"));
    expect(selected.length).toBeGreaterThan(0);
    for (const [, sel, body] of selected) {
      expect(body, sel).toMatch(/background\s*:/);
      expect(body, sel).not.toMatch(/box-shadow|border-left/);
    }
  });
});
