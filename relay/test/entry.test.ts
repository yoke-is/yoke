import { describe, expect, it } from "vitest";
import * as entry from "../src/index";

// workerd treats every named export of the main module as an entrypoint and refuses to start
// (wrangler dev included) if one is not a class or handler object.
describe("Worker main module", () => {
  it("exports only classes besides the default handler", () => {
    const { default: handler, ...named } = entry as Record<string, unknown>;
    expect(typeof (handler as { fetch?: unknown }).fetch).toBe("function");
    const notClasses = Object.entries(named)
      .filter(([, v]) => typeof v !== "function")
      .map(([k]) => k);
    expect(notClasses).toEqual([]);
  });
});
