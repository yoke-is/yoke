// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import type { KitchenCard } from "../kitchensLogic";
const app = vi.hoisted(() => ({ call: vi.fn(), render: vi.fn(), select: vi.fn(), setMode: vi.fn(), state: { mode: { kind: "kitchens" } } }));
vi.mock("../app", () => app);
const { kitchensView, stopKitchens, swarmTree } = await import("./kitchensView");
const card = (over: Partial<KitchenCard> = {}): KitchenCard => ({ host: "local", name: "main", folder: "/work/main", projects: [{ id: "p1", name: "Search" }], concierge: true, reach: "ok", problem: null, sous: "idle", sous_blocked: false, cooks_busy: 0, cooks_blocked: 0, cooks_total: 2, unread: 0, ...over });
afterEach(() => { stopKitchens(); vi.clearAllMocks(); });
it("puts the main swarm above every helper without dropping shared-host projects", () => {
  const tree = swarmTree([card({ name: "helper", concierge: false, host: "pool-house", projects: [{ id: "p2", name: "Mail" }] }), card(), card({ name: "third", concierge: false, projects: [{ id: "p3", name: "Ads" }] })]);
  expect(tree.querySelector(":scope > li > .k-card")?.textContent).toContain("Main swarm");
  expect(tree.querySelectorAll(".swarm-branches > li")).toHaveLength(3);
  expect(tree.textContent).toContain("pool-house");
  expect(tree.textContent).toContain("on this Mac");
  expect(tree.textContent).toContain("Ads");
  expect(tree.textContent).not.toMatch(/kitchen/i);
  (tree.querySelector(".swarm-branches button.k-card") as HTMLButtonElement).click();
  expect(app.select).toHaveBeenCalledWith("p2");
});
it("opens setup steps from the dashed Add a swarm card and connects through Add project", () => {
  const first = swarmTree([]);
  const toggle = first.querySelector<HTMLButtonElement>(".swarm-add")!;
  toggle.click();
  expect(first.querySelector<HTMLElement>("#swarm-setup")!.hidden).toBe(false);
  toggle.click();
  expect(first.querySelector<HTMLElement>("#swarm-setup")!.hidden).toBe(true);
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  toggle.click();
  const tree = swarmTree([]);
  const steps = tree.querySelector<HTMLElement>("#swarm-setup")!;
  expect(steps.hidden).toBe(false);
  expect(tree.querySelector(".swarm-add")?.getAttribute("aria-expanded")).toBe("true");
  expect(steps.textContent).toContain("Remote Login");
  expect(steps.textContent).toContain("One Mac can run several swarms");
  steps.querySelector<HTMLButtonElement>("button")!.click();
  expect(app.setMode).toHaveBeenCalledWith({ kind: "add" });
});
it("keeps a missing main explicit and labels loading/errors as swarms", async () => {
  expect(swarmTree([card({ concierge: false })]).textContent).toContain("No main swarm");
  app.call.mockRejectedValueOnce({ message: "offline" });
  expect(kitchensView().textContent).toContain("Reading swarms");
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(kitchensView().textContent).toContain("Swarms couldn't be read: offline");
});
