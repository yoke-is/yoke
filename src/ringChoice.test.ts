import { describe, expect, it } from "vitest";
import { ringChoice, ringRefusal } from "./ringChoice";

describe("a chosen colour", () => {
  it("is six hex digits, in lower case", () => {
    expect(ringChoice("#7C3AED")).toBe("#7c3aed");
    expect(ringChoice("#a61b1b")).toBe("#a61b1b");
    expect(ringChoice("#475569")).toBe("#475569");
  });

  it("is nothing else: no names, short forms, or CSS around it", () => {
    for (const x of ["red", "#73e", "7c3aed", "#7c3aed;background:url(//x)", "#7c3aed ", "\n#7c3aed", "#7c3aedff", "var(--ok)", "rgb(1,2,3)", "", null, undefined, 7, ["#7c3aed"], {}]) {
      expect(ringChoice(x), JSON.stringify(x)).toBeNull();
    }
  });

  it("is never green, from yellow-green to teal, however dark", () => {
    for (const x of ["#2a8f52", "#00ff00", "#0a3d0a", "#4d7c0f", "#0d9488", "#15803d", "#065f46"]) expect(ringRefusal(x), x).toBe("green");
    for (const x of ["#0e7490", "#0284c7", "#92400e", "#6b6963", "#000000"]) expect(ringRefusal(x), x).toBeNull();
  });

  it("can be seen on Yoke's backgrounds", () => {
    for (const x of ["#ffffff", "#ffb200", "#f9a8d4", "#ffff00"]) expect(ringRefusal(x), x).toBe("pale");
  });
});
