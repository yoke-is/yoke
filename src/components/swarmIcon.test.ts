// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { icon } from "./icons";
import { SwarmIcon } from "./swarmIcon";

describe("Swarm mark", () => {
  it("renders the three joined Tabler hexagons at the app's stroke weight", () => {
    const svg = icon(SwarmIcon);
    expect([...svg.querySelectorAll("path")].map((path) => path.getAttribute("d"))).toEqual([
      "M4 18v-5l4 -2l4 2v5l-4 2l-4 -2",
      "M8 11v-5l4 -2l4 2v5",
      "M12 13l4 -2l4 2v5l-4 2l-4 -2",
    ]);
    expect(svg.querySelector("metadata")?.innerHTML).toContain("Permission is hereby granted");
    expect(svg.getAttribute("stroke-width")).toBe("1.75");
    expect(svg.getAttribute("aria-hidden")).toBe("true");
    expect(svg.getAttribute("width")).toBe("16");
    expect(icon(SwarmIcon, 24).getAttribute("width")).toBe("24");
  });
});
