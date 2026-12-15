// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
const app = vi.hoisted(() => ({ setView: vi.fn() }));
vi.mock("../app", () => app);
const { shippedView } = await import("./shippedView");

it("points to Deploy until products are listed", () => {
  const main = shippedView();
  expect(main.textContent).toBe("Live previews are in Deploy for now.");
  main.querySelector("button")!.click();
  expect(app.setView).toHaveBeenCalledWith("deploy");
});
