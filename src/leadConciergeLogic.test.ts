import { expect, it } from "vitest";
import { leadBadge, leadOf } from "./leadConciergeLogic";
it("leads with the project's own Concierge until another Mac's is picked", () => {
  expect(leadOf("yoke", ["imac", "mini"], undefined)).toBe("yoke");
  expect(leadOf("yoke", ["imac", "mini"], "imac")).toBe("imac");
  expect(leadOf("yoke", ["mini"], "imac")).toBe("yoke");
});
it("marks the lead's row Lead and every other Mac's Concierge as its Mac's lead", () => {
  expect(leadBadge("yoke", "yoke", ["imac"], undefined)).toBe("Lead");
  expect(leadBadge("yoke", "imac", ["imac"], undefined)).toBe("Mac lead");
  expect(leadBadge("yoke", "imac", ["imac"], "imac")).toBe("Lead");
  expect(leadBadge("yoke", "yoke", ["imac"], "imac")).toBe("Mac lead");
  expect(leadBadge("yoke", "yoke", [], undefined)).toBeNull();
  expect(leadBadge("yoke", "site", ["imac"], undefined)).toBeNull();
});
