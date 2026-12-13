// @vitest-environment happy-dom
import { expect, it } from "vitest";
import { deployMock, HOOLI_DEPLOYS, STAGES } from "./deployMock";

it("shows every delivery stage, review gate and Hooli task without conflating merged with live", () => {
  const view = deployMock();
  expect([...view.querySelectorAll("tbody tr")].map(r => r.getAttribute("data-stage"))).toEqual(STAGES);
  expect(view.textContent).toContain("1 merged but not live");
  expect(view.textContent).toContain("Blocking probe: crawl budget exceeded");
  expect(view.textContent).toContain("task-srch-45");
  expect(view.querySelector('[data-pr="125"]')?.textContent).toContain("#2");
});

it("simulates release for merged rows only and leaves the shared fixture unchanged", () => {
  const view = deployMock();
  view.querySelector<HTMLButtonElement>(".deploy-release")!.click();
  expect(view.querySelector('[data-pr="124"]')?.getAttribute("data-stage")).toBe("Live");
  expect(view.querySelector('[data-pr="125"]')?.getAttribute("data-stage")).toBe("Queue");
  expect(view.textContent).toContain("No GitHub or deployment action was performed");
  expect(view.querySelector(".deploy-release")).toBeNull();
  expect(HOOLI_DEPLOYS.find(r => r.pr === 124)?.stage).toBe("Merged");
});
