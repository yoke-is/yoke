// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";
import { toast } from "./toast";

describe("toast", () => {
  beforeEach(() => document.body.replaceChildren());

  it("is a status screen readers announce", () => {
    toast("Saved.");
    const el = document.querySelector(".toast")!;
    expect(el.textContent).toBe("Saved.");
    expect(el.getAttribute("role")).toBe("status");
    expect(el.hasAttribute("aria-hidden")).toBe(false);
  });

  it("stays out of screen readers when silent, and replaces the one before", () => {
    toast("First.");
    toast("Second.", { silent: true });
    const all = document.querySelectorAll(".toast");
    expect(all).toHaveLength(1);
    expect(all[0].textContent).toBe("Second.");
    expect(all[0].hasAttribute("role")).toBe(false);
    expect(all[0].getAttribute("aria-hidden")).toBe("true");
  });
});
