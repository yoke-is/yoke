// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { openBead, stopBoard } from "./board";
import { hostBoard, hostCard, hostDrawer } from "./boardTestFixtures";
afterEach(() => { stopBoard(); document.body.replaceChildren(); });
it("keeps priority and size inside card, details and prose reference pills", async () => {
  const { el } = hostBoard("open", { labels: ["size:S"], description: "See yoke-5si.6" });
  await vi.waitFor(() => expect(hostCard(el)).not.toBeNull());
  expect(hostCard(el).querySelector(".chip .prio")?.textContent).toBe("P1 · S");
  await openBead("yoke-5si.6");
  expect(hostDrawer(el)?.querySelector(".drawer-head .chip .prio")?.textContent).toBe("P1 · S");
  expect(hostDrawer(el)?.querySelector(".desc .bead-pill .prio")?.textContent).toBe("P1 · S");
});
