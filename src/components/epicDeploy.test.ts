// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { observeStop } from "../stopSignal";
const app = vi.hoisted(() => ({ call: vi.fn(), render: vi.fn(), state: { role: "host", projects: [] } }));
vi.mock("../app", () => app);
const role = vi.hoisted(() => ({ roleIn: vi.fn(() => "host") }));
vi.mock("../role", () => role);
import { epicDeployFor, epicDeploySection, resetEpicDeploy, targetOf } from "./epicDeploy";

const shop = { preview: "p1", name: "Shop" };
const admin = { preview: "p1.0123456789abcdef", name: "Yoke analytics" };
const pack = { state: "none", paid_until: null, price_credits: 5 };
let chosen: Record<string, { preview: string; name: string }>;
let targets: { preview: string; name: string }[];

beforeEach(() => {
  resetEpicDeploy();
  observeStop(false);
  chosen = {};
  targets = [shop, admin];
  app.call.mockReset();
  app.call.mockImplementation(async (cmd: string, a: Record<string, unknown>) => {
    if (cmd === "epic_deploy_targets") return { targets, chosen: { ...chosen } };
    if (cmd === "epic_deploy_target_set") {
      if (a.preview === null) delete chosen[a.epic as string];
      else chosen[a.epic as string] = targets.find((t) => t.preview === a.preview)!;
      return null;
    }
    if (cmd === "site_deploy_state") return { local: true, site: "dist", live: null, pack };
    if (cmd === "site_deploy") return { ok: true, url: `https://ydp-${a.id}.example.test`, project: a.id, action: "deploy", at: 1 };
    throw new Error(`unexpected ${cmd}`);
  });
});
afterEach(() => document.body.replaceChildren());

const ready = async (section: HTMLElement) => {
  await vi.waitFor(() => expect(section.querySelector<HTMLButtonElement>("button.epic-deploy")?.disabled).toBe(false));
};
const select = (section: HTMLElement) => section.querySelector<HTMLSelectElement>("select.epic-deploy-target")!;
const deployButton = (section: HTMLElement) => section.querySelector<HTMLButtonElement>("button.epic-deploy")!;
const deploys = () => app.call.mock.calls.filter(([cmd]) => cmd === "site_deploy").map(([, a]) => a);

it("deploys an epic to the project's usual preview until it picks another", async () => {
  const section = document.body.appendChild(epicDeploySection("p1", "yoke-e1"));
  await ready(section);
  expect([...select(section).options].map((o) => o.textContent)).toEqual(["Shop (the project's usual)", "Yoke analytics"]);
  expect(select(section).value).toBe("p1");
  expect(section.textContent).toContain("Costs 5 credits for each 30 days it's up.");
  expect(deployButton(section).textContent).toBe("Deploy to Shop");
  deployButton(section).click();
  await vi.waitFor(() => expect(section.textContent).toContain("Deployed to Shop: https://ydp-p1.example.test"));
  expect(deploys()).toEqual([{ id: "p1" }]);
});

it("deploys to the target the epic's drop-down picked, and keeps that pick", async () => {
  const section = document.body.appendChild(epicDeploySection("p1", "yoke-e1"));
  await ready(section);
  select(section).value = admin.preview;
  select(section).dispatchEvent(new Event("change"));
  await vi.waitFor(() => expect(deployButton(section).textContent).toBe("Deploy to Yoke analytics"));
  expect(app.call).toHaveBeenCalledWith("epic_deploy_target_set", { id: "p1", epic: "yoke-e1", preview: admin.preview });
  await ready(section);
  deployButton(section).click();
  await vi.waitFor(() => expect(section.textContent).toContain("Deployed to Yoke analytics"));
  expect(deploys()).toEqual([{ id: admin.preview }]);
  // Another epic of the project still deploys to the usual target.
  const other = document.body.appendChild(epicDeploySection("p1", "yoke-e2"));
  await ready(other);
  expect(select(other).value).toBe("p1");
  // Picking the usual target again clears the epic's choice rather than storing it.
  select(section).value = "p1";
  select(section).dispatchEvent(new Event("change"));
  await vi.waitFor(() => expect(deployButton(section).textContent).toBe("Deploy to Shop"));
  expect(app.call).toHaveBeenCalledWith("epic_deploy_target_set", { id: "p1", epic: "yoke-e1", preview: null });
});

it("deploys nothing while everything is stopped", async () => {
  const section = document.body.appendChild(epicDeploySection("p1", "yoke-e1"));
  await ready(section);
  observeStop(true);
  deployButton(section).click();
  await vi.waitFor(() => expect(section.textContent).toContain("Stopped. Resume before deploying."));
  expect(deploys()).toEqual([]);
});

it("names a chosen product that was taken down, and won't deploy to it", async () => {
  chosen = { "yoke-e1": admin };
  targets = [shop];
  const section = document.body.appendChild(epicDeploySection("p1", "yoke-e1"));
  await vi.waitFor(() => expect(section.textContent).toContain("Yoke analytics was taken down. Choose where this epic deploys."));
  expect(select(section).selectedOptions[0].textContent).toBe("Yoke analytics (taken down)");
  expect(deployButton(section).disabled).toBe(true);
  expect(app.call.mock.calls.map(([cmd]) => cmd)).toEqual(["epic_deploy_targets"]);
});

it("won't deploy to a chosen product read while up and taken down since", async () => {
  chosen = { "yoke-e1": admin };
  await ready(document.body.appendChild(epicDeploySection("p1", "yoke-e1")));
  targets = [shop];
  const now = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(now + 60_000);
  try {
    const section = document.body.appendChild(epicDeploySection("p1", "yoke-e1"));
    await vi.waitFor(() => expect(section.textContent).toContain("Yoke analytics was taken down."));
    expect(deployButton(section).disabled).toBe(true);
  } finally { vi.restoreAllMocks(); }
});

it("says when the target has no site to publish, and offers no deploy", async () => {
  app.call.mockImplementation(async (cmd: string) => cmd === "epic_deploy_targets" ? { targets, chosen: {} } : { local: true, site: null, live: null, pack });
  const section = document.body.appendChild(epicDeploySection("p1", "yoke-e1"));
  await vi.waitFor(() => expect(section.textContent).toContain("No site found."));
  expect(deployButton(section).disabled).toBe(true);
});

it("shows a refused choice's reason", async () => {
  const section = document.body.appendChild(epicDeploySection("p1", "yoke-e1"));
  await ready(section);
  app.call.mockImplementationOnce(async () => { throw { kind: "invalid", message: "That preview isn't one of this project's. Refresh, then choose again." }; });
  select(section).value = admin.preview;
  select(section).dispatchEvent(new Event("change"));
  await vi.waitFor(() => expect(section.textContent).toContain("That preview isn't one of this project's."));
  expect(select(section).value).toBe("p1");
});

it("picks the epic's own choice, else the project's preview", () => {
  expect(targetOf({ targets: [shop, admin], chosen: {} }, "p1", "e")).toEqual({ target: shop, gone: false });
  expect(targetOf({ targets: [shop, admin], chosen: { e: admin } }, "p1", "e")).toEqual({ target: admin, gone: false });
  expect(targetOf({ targets: [shop], chosen: { e: admin } }, "p1", "e")).toEqual({ target: admin, gone: true });
  expect(targetOf({ targets: [], chosen: {} }, "p1", "e")).toBeNull();
});

it("offers the section only to the host of a project on this Mac", () => {
  const p = { id: "p1", name: "Shop", folder: "/work", kitchen: { host: "local", name: "" } };
  expect(epicDeployFor(p, "e")).not.toBeNull();
  expect(epicDeployFor({ ...p, kitchen: { host: "studio", name: "" } }, "e")).toBeNull();
  for (const r of ["guest", "fresh"]) {
    role.roleIn.mockReturnValueOnce(r);
    expect(epicDeployFor(p, "e")).toBeNull();
  }
});
