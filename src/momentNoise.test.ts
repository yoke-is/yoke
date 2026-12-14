// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { momentNoise } from "./momentNoise";

it("shows real counts and suggests switching off only a strict dismissed majority without writing settings", async () => {
  const call = vi.fn(async () => ({ rates: [{ kind: "memory", fires: 4, dismissed: 2 }, { kind: "gotcha", fires: 3, dismissed: 2 }], unavailable: [] }));
  const el = momentNoise(call as never);
  await new Promise((resolve) => setTimeout(resolve, 0));
  const rows = [...el.querySelectorAll("tbody tr")];
  expect(rows[0].textContent).toContain("memory4250%");
  expect(rows[0].textContent).not.toContain("Consider");
  expect(rows[1].textContent).toContain("gotcha3267%Consider switching this moment off");
  expect(call.mock.calls).toHaveLength(1);
  expect(call).toHaveBeenCalledWith("memory_noise");
});

it("reports unreadable history instead of inventing zero counts", async () => {
  const el = momentNoise((async () => { throw new Error("bad file"); }) as never);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(el.textContent).toContain("Couldn't read local moment counts");
  expect(el.querySelector("table")).toBeNull();
});

it("shows available counts alongside named recovery guidance for an unreadable project", async () => {
  const el = momentNoise((async () => ({ rates: [{ kind: "gotcha", fires: 2, dismissed: 1 }], unavailable: ["p2"] })) as never, [{ id: "p2", name: "Mail" }]);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(el.textContent).toContain("Local history for Mail couldn't be read. Its counts are excluded.");
  expect(el.textContent).toContain("Turn Memory off and on");
  expect(el.querySelector("tbody")?.textContent).toContain("gotcha2150%");
});
