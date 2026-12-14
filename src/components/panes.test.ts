import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8");
const rule = (selector: string) => {
  const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return css.match(new RegExp(`(?:^|\\n)${esc}\\s*\\{([^}]*)\\}`))?.[1] ?? "";
};
const decl = (body: string, prop: string) => body.match(new RegExp(`(?:^|[;\\s])${prop}\\s*:\\s*([^;]+)`))?.[1].trim();

describe("pane handles and the toolbar", () => {
  it("the agents panel's handle starts below the toolbar row it would otherwise cover", () => {
    const window = rule(".window");
    const bar = decl(window, "grid-template-rows")?.split(/\s+/)[0];
    // The toolbar spans every column but the sidebar's, so it sits over the panel's edge.
    expect(decl(rule(".app-bar"), "grid-column")).toBe("2 / -1");
    expect(bar).toBe("var(--bar-h)");
    expect(decl(rule(".pane-handle.for-panel"), "top")).toBe(bar);
  });

  it("the sidebar spans both rows, so its handle runs the full height", () => {
    expect(decl(rule(".side"), "grid-row")).toBe("1 / 3");
    expect(decl(rule(".pane-handle"), "top")).toBe("0");
  });
});
