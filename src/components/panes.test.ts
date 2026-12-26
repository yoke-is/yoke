import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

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

describe("room for a thread beside the chat", () => {
  afterEach(() => vi.unstubAllGlobals());
  it.each([[1280, {}, false], [972, {}, false], [971, {}, true], [796, { collapsed: true }, false], [795, { collapsed: true }, true]])("a %i px window, %o: laid over is %s", async (innerWidth, saved, over) => {
    const toggle = vi.fn();
    vi.stubGlobal("window", { innerWidth, addEventListener: () => {} });
    vi.stubGlobal("document", { documentElement: { style: { setProperty: () => {} }, classList: { toggle } } });
    vi.stubGlobal("localStorage", { getItem: () => JSON.stringify(saved) });
    vi.resetModules();
    (await import("./panes")).loadPanes();
    expect(toggle).toHaveBeenLastCalledWith("thread-over", over);
  });
});
