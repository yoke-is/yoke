// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { kindOf } from "../agentLogic";
import { kindIcon } from "./kindIcon";

describe("an agent kind's mark", () => {
  it("is a two-letter monogram named for screen readers, never a product logo", () => {
    for (const [backend, mono, label] of [
      ["claude", "Cl", "Claude Code"],
      ["codex", "Cx", "Codex"],
      ["gemini", "Ge", "Gemini"],
      ["antigravity", "Ag", "Antigravity"],
      ["grok", "Gr", "Grok"],
    ]) {
      const el = kindIcon(kindOf(backend)!);
      expect(el.querySelector("svg, img")).toBeNull();
      expect(el.querySelector(".mono")!.textContent).toBe(mono);
      expect(el.getAttribute("aria-label")).toBe(label);
    }
  });
});
