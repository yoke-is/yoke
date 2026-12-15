// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import type { KitchenCard } from "../kitchensLogic";
const app = vi.hoisted(() => ({
  call: vi.fn(async () => []), render: vi.fn(), select: vi.fn(), setMode: vi.fn(),
  loadProjects: vi.fn(), removeProject: vi.fn(), renameProject: vi.fn(), selectedProject: () => undefined, setView: vi.fn(),
  state: { role: "host", projects: [], mode: { kind: "kitchens" }, loadError: null },
}));
vi.mock("../app", () => app);
vi.mock("../statusLights", () => ({ ensureLights: vi.fn(), lightOf: vi.fn() }));
vi.mock("../signin", () => ({ personChip: () => null }));
vi.mock("./versionLabel", () => ({ versionLabel: () => null }));
const { sidebar } = await import("./sidebar");
const { kitchensView, stopKitchens, swarmTree } = await import("./kitchensView");
afterEach(stopKitchens);
const assertMark = (el: Element | null) => {
  expect(el?.querySelectorAll("svg path")).toHaveLength(3);
  expect(el?.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
};
it("uses the honeycomb on sidebar, Main swarm and Add a swarm", () => {
  const nav = sidebar();
  const swarms = [...nav.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Swarms")!;
  assertMark(swarms);
  swarms.click();
  expect(app.setMode).toHaveBeenCalledWith({ kind: "kitchens" });
  expect(kitchensView().querySelector("h2")).toBeNull();
  const main: KitchenCard = { host: "local", name: "main", folder: "/work", projects: [], concierge: true, reach: "ok", problem: null, sous: "idle", sous_blocked: false, cooks_busy: 0, cooks_blocked: 0, cooks_total: 2, unread: 0 };
  const tree = swarmTree([main]);
  assertMark(tree.querySelector(".k-tag"));
  assertMark(tree.querySelector(".swarm-add"));
  expect(tree.querySelector(".k-tag")?.textContent?.trim()).toBe("Main swarm");
  expect(tree.querySelector(".swarm-add")?.textContent?.trim()).toBe("Add a swarm");
});
