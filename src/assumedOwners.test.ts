// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { assumedOwners } from "./assumedOwners";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const took = (yours: boolean, n = 2) => [{ me: "me", was: "this-mac:5-6", yours, agents: Array.from({ length: n }, (_, i) => ["p", `eng${i + 1}`]) }];
const show = async (call: unknown) => {
  const el = assumedOwners(call as never, (project, cook) => `${cook} (${project})`);
  document.body.replaceChildren(el);
  await tick();
  return el;
};

it("shows nothing when Yoke took no agents as the person's", async () => {
  for (const answer of [[], null]) expect((await show(async () => answer)).childElementCount).toBe(0);
});

it("lists the agents Yoke took, and Undo says they aren't the person's until they take them back", async () => {
  let yours = true;
  const call = vi.fn(async (cmd: string, args?: { yours: boolean }) => (cmd === "agent_owner_assumed" ? took(yours) : void (yours = args!.yours)));
  const el = await show(call);
  expect(el.querySelector(".row")!.textContent).toBe("Yours: eng1 (p), eng2 (p)Undo");
  el.querySelector("button")!.click();
  expect(el.querySelector("button")!.disabled).toBe(true);
  await tick();
  expect(call).toHaveBeenCalledWith("agent_owner_claim", { me: "me", was: "this-mac:5-6", yours: false });
  expect(el.querySelector(".row")!.textContent).toBe("Not yours: eng1 (p), eng2 (p)They're mine");
  expect(document.activeElement).toBe(el.querySelector("button"));
  el.querySelector("button")!.click();
  await tick();
  expect(call).toHaveBeenCalledWith("agent_owner_claim", { me: "me", was: "this-mac:5-6", yours: true });
  expect(el.querySelector(".row")!.textContent).toContain("Undo");
});

it("says why a change wasn't saved, and offers it again", async () => {
  const el = await show(async (cmd: string) => {
    if (cmd === "agent_owner_assumed") return took(false);
    throw { message: "Someone else who uses this Mac said these agents are theirs." };
  });
  el.querySelector("button")!.click();
  await tick();
  expect(el.querySelector('[role="alert"]')!.textContent).toBe("Someone else who uses this Mac said these agents are theirs.");
  expect(el.querySelector("button")!.disabled).toBe(false);
});

it("names six agents and folds the full list away", async () => {
  const el = await show(async () => took(true, 8));
  expect(el.querySelector(".row span")!.textContent).toMatch(/eng6 \(p\) and 2 more$/);
  expect(el.querySelector("details")!.textContent).toContain("All 8 agents");
  expect(el.querySelector("details")!.textContent).toContain("eng8 (p)");
});
