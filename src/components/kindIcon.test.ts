// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { kindOf } from "../agentLogic";
import { kindIcon } from "./kindIcon";

describe("an agent kind's mark", () => {
  it("is the product's own logo, inline in the text colour, named for screen readers", () => {
    for (const [backend, label] of [
      ["claude", "Claude Code"],
      ["codex", "Codex"],
      ["gemini", "Gemini"],
      ["antigravity", "Antigravity"],
      ["grok", "Grok"],
    ]) {
      const el = kindIcon(kindOf(backend)!);
      const svg = el.querySelector("svg")!;
      expect(svg).not.toBeNull();
      // currentColor, so the mark takes the agent's status colour from its row.
      expect(svg.outerHTML).toContain("currentColor");
      // The logo's own <title> would override the row's tooltip.
      expect(svg.querySelector("title")).toBeNull();
      expect(el.querySelector(".mono")).toBeNull();
      expect([el.getAttribute("role"), el.getAttribute("aria-label"), el.title]).toEqual(["img", label, label]);
    }
  });

  it("says an agent's name instead when given one", () => {
    const el = kindIcon(kindOf("claude")!, "researcher-1");
    expect([el.getAttribute("aria-label"), el.title]).toEqual(["researcher-1", "researcher-1"]);
  });

  it("draws each kind's own logo, not one shared picture", () => {
    const shapes = ["claude", "codex", "gemini", "antigravity", "grok"].map((b) => kindIcon(kindOf(b)!).innerHTML);
    expect(new Set(shapes).size).toBe(shapes.length);
  });
});
