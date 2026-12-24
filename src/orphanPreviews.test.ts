// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { orphanPreviews } from "./orphanPreviews";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const button = (el: HTMLElement, text: string) => [...el.querySelectorAll("button")].find((b) => b.textContent === text)!;

it("asks the relay only on Check, lists previews of removed projects, and takes one down", async () => {
  const left = [
    { id: "gone", url: "https://gone--ydp-a.example.test", state: "live", paid_until: Date.UTC(2027, 0, 9), price_credits: 5 },
    { id: "gone.0123456789abcdef", url: null, state: "paused", paid_until: null, price_credits: 5 },
  ];
  let answers: unknown[] = [null, left];
  let refuse = true;
  const call = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === "orphan_previews") return answers.shift();
    if (cmd === "orphan_take_down") {
      if (refuse) { refuse = false; throw { kind: "invalid", message: "This preview's project is in Yoke. Take it down from its Deploy tab." }; }
      return { at: 1, project: args?.id, action: "take_down", ok: true };
    }
    return null;
  });
  const el = orphanPreviews(call as never);
  expect(call).not.toHaveBeenCalled();
  expect(el.querySelector("h2")!.textContent).toBe("Previews from removed projects");
  button(el, "Check").click();
  await tick();
  expect(el.textContent).toContain("Couldn't reach Yoke's server. Log in and try again.");
  button(el, "Check again").click();
  await tick();
  const rows = () => [...el.querySelectorAll("li")];
  expect(rows().map((r) => r.querySelector("a, span")!.textContent)).toEqual(["gone--ydp-a.example.test", "Address not recorded"]);
  expect(rows()[1]!.textContent).toContain("Paused: there weren't enough Yoke credits for its next 30 days, so its address shows a paused page until you take it down.");
  rows()[0]!.querySelector("a")!.click();
  expect(call).toHaveBeenCalledWith("open_url", { url: left[0]!.url });
  const down = () => rows()[0]!.querySelector<HTMLButtonElement>("button")!;
  expect(down().getAttribute("aria-label")).toBe("Take down gone--ydp-a.example.test");
  down().click();
  await tick();
  expect(rows()[0]!.querySelector('[role="alert"]')!.textContent).toBe("This preview's project is in Yoke. Take it down from its Deploy tab.");
  down().click();
  await tick();
  expect(call).toHaveBeenCalledWith("orphan_take_down", { id: "gone" });
  expect(rows()).toHaveLength(1);
  // What was found stays when Settings draws again.
  expect(orphanPreviews(call as never).querySelectorAll("li")).toHaveLength(1);
});

it("says so when every preview belongs to a project in Yoke", async () => {
  vi.resetModules();
  const { orphanPreviews: fresh } = await import("./orphanPreviews");
  const el = fresh(vi.fn(async () => []) as never);
  button(el, "Check").click();
  await tick();
  expect(el.textContent).toContain("None: every preview this Mac deployed that is up belongs to a project in Yoke.");
});
