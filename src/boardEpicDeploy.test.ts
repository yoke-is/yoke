// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { boardView, openBead, stopBoard } from "./board";
import { beads, hostProject } from "./boardTestFixtures";

afterEach(() => { stopBoard(); document.body.replaceChildren(); });

const epic = { ...beads[0], id: "demo-e", title: "Yoke analytics", issue_type: "epic" };
const task = { ...beads[0], parent: "demo-e" };

function open(guest: boolean) {
  const epicDeploy = vi.fn((id: string) => Object.assign(document.createElement("section"), { className: "epic-deploy-section", textContent: `Deploy ${id}` }));
  const call = vi.fn(async (cmd: string, a?: { bead?: string }) => cmd === "beads_list" ? [epic, task] : cmd === "bead_show" ? { bead: a?.bead === "demo-1" ? task : epic, comments: [] } : null) as never;
  const el = boardView(guest ? { ...hostProject, folder: "" } : hostProject, call, guest, undefined, undefined, { mentions: () => [], show: vi.fn(), epicDeploy });
  document.body.append(el);
  return { el, epicDeploy };
}

it("shows an epic's Deploy section in its panel, and no task's", async () => {
  const { el, epicDeploy } = open(false);
  await vi.waitFor(() => expect(el.querySelector('[data-bead-id="demo-e"]')).not.toBeNull());
  await openBead("demo-e");
  expect(el.querySelector(".drawer .epic-deploy-section")?.textContent).toBe("Deploy demo-e");
  await openBead("demo-1");
  expect(el.querySelector(".drawer .epic-deploy-section")).toBeNull();
  expect(epicDeploy.mock.calls.map(([id]) => id).every((id) => id === "demo-e")).toBe(true);
});

it("offers no Deploy section in a project someone else hosts", async () => {
  const { el, epicDeploy } = open(true);
  await vi.waitFor(() => expect(el.querySelector('[data-bead-id="demo-e"]')).not.toBeNull());
  await openBead("demo-e");
  expect(el.querySelector(".drawer")).not.toBeNull();
  expect(el.querySelector(".epic-deploy-section")).toBeNull();
  expect(epicDeploy).not.toHaveBeenCalled();
});
