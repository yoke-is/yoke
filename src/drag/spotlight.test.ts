import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

// Read from disk: Vitest hands CSS imports, even ?raw ones, to tests as an empty string.
const css = readFileSync(new URL("./drag.css", import.meta.url), "utf8");

/** The declarations of the first rule whose selector is exactly `selector`. */
function rule(selector: string): Record<string, string> {
  const m = css.match(new RegExp(`(?:^|\\n)${selector.replaceAll(".", "\\.")}\\s*\\{([^}]*)\\}`));
  if (!m) throw new Error(`no rule for ${selector}`);
  return Object.fromEntries(m[1].split(";").map((d) => d.split(/:(.*)/s).map((x) => x.trim())).filter(([k]) => k));
}

describe("drag-to-ask spotlight", () => {
  const box = rule(".yk-box");

  it("leaves the selected box clear and dims everything else about half", () => {
    expect(box.background).toBe("transparent");
    const shadow = box["box-shadow"].match(/^0 0 0 100vmax rgb\(var\(--shade\) \/ ([\d.]+)\)$/);
    expect(shadow).not.toBeNull();
    expect(Number(shadow![1])).toBeGreaterThanOrEqual(0.45);
    expect(Number(shadow![1])).toBeLessThanOrEqual(0.55);
  });

  it("puts the chat popover above the dim, and lets presses through the dim", () => {
    expect(Number(rule(".yk-pop")["z-index"])).toBeGreaterThan(Number(box["z-index"]));
    expect(box["pointer-events"]).toBe("none");
  });

  it("keeps the popover's composer controls on one row", () => {
    expect(rule(".yk-pop .vc-row")["flex-wrap"]).toBe("nowrap");
  });
});
