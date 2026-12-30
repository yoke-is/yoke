// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installPressHold, resetPressHold } from "../pressHold";
import { observeStop, resumed } from "../stopSignal";
const app = vi.hoisted(() => ({ call: vi.fn(), render: vi.fn(), state: { role: "host", projects: [] } }));
vi.mock("../app", () => app);
const role = vi.hoisted(() => ({ roleIn: vi.fn(() => "host") }));
vi.mock("../role", () => role);
const noteDeployed = vi.hoisted(() => vi.fn());
vi.mock("./sitePreview", async (real) => ({ ...await real<typeof import("./sitePreview")>(), noteDeployed }));
import { epicDeployFor, epicDeploySection, resetEpicDeploy, targetOf } from "./epicDeploy";
import { noteAccess, setAccess } from "./sitePreview";

const shop = { preview: "p1", name: "Shop" };
const admin = { preview: "p1.0123456789abcdef", name: "Yoke analytics" };
const pack = { state: "none", paid_until: null, price_credits: 5 };
let chosen: Record<string, { preview: string; name: string }>;
let targets: { preview: string; name: string }[];
let site: Record<string, unknown>;

installPressHold(document);
beforeEach(() => {
  resetPressHold();
  resetEpicDeploy();
  observeStop(false);
  chosen = {};
  targets = [shop, admin];
  site = { local: true, site: "dist", live: null, pack };
  app.call.mockReset();
  noteDeployed.mockReset();
  app.call.mockImplementation(async (cmd: string, a: Record<string, unknown>) => {
    if (cmd === "epic_deploy_targets") return { targets, chosen: { ...chosen } };
    if (cmd === "epic_deploy_target_set") {
      if (a.preview === null) delete chosen[a.epic as string];
      else chosen[a.epic as string] = targets.find((t) => t.preview === a.preview)!;
      return null;
    }
    if (cmd === "site_deploy_state") return site;
    if (cmd === "site_access_set") { site = { ...site, access: a.access }; return null; }
    if (cmd === "site_deploy") {
      const url = `https://ydp-${a.id}.example.test`;
      site = { ...site, live: url };
      return { ok: true, url, project: a.id, action: "deploy", at: 1 };
    }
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
  // The Deploy tab reads that preview again, so it shows this deploy.
  expect(noteDeployed.mock.calls).toEqual([[admin.preview]]);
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

/** From now on `cmd` fails. */
const failing = (cmd: string) => {
  const real = app.call.getMockImplementation()!;
  app.call.mockImplementation(async (c: string, a: Record<string, unknown>) => {
    if (c === cmd) throw new Error("unreadable");
    return real(c, a);
  });
};
const pick = (section: HTMLElement, preview: string) => {
  select(section).value = preview;
  select(section).dispatchEvent(new Event("change"));
};

it("keeps a saved pick when the read after it fails, and says that read failed", async () => {
  const section = document.body.appendChild(epicDeploySection("p1", "yoke-e1"));
  await ready(section);
  failing("epic_deploy_targets");
  pick(section, admin.preview);
  await vi.waitFor(() => expect(section.textContent).toContain("Couldn't read again where this epic can deploy. Open the epic again to retry."));
  expect(select(section).value).toBe(admin.preview);
  await ready(section);
  deployButton(section).click();
  await vi.waitFor(() => expect(deploys()).toEqual([{ id: admin.preview }]));
  // Back to the usual one: that pick stays too.
  await ready(section);
  pick(section, "p1");
  await vi.waitFor(() => expect(deployButton(section).textContent).toBe("Deploy to Shop"));
  expect(select(section).value).toBe("p1");
});

it("stops saying Stopped once everything resumes", async () => {
  const section = document.body.appendChild(epicDeploySection("p1", "yoke-e1"));
  await ready(section);
  observeStop(true);
  deployButton(section).click();
  expect(section.textContent).toContain("Stopped. Resume before deploying.");
  resumed();
  expect(section.textContent).not.toContain("Stopped");
  // The Mac's own refusal of a deploy that a Stop overtook goes the same way, thrown or logged.
  const refusals = [
    async () => { throw { kind: "stopped", message: "Everything is stopped." }; },
    async () => ({ ok: false, stopped: true, reason: "Everything is stopped." }),
  ];
  for (const refuse of refusals) {
    await ready(section);
    app.call.mockImplementationOnce(async () => { observeStop(true); return refuse(); });
    deployButton(section).click();
    await vi.waitFor(() => expect(section.textContent).toContain("Everything is stopped."));
    resumed();
    expect(section.textContent).not.toContain("Everything is stopped.");
    // Resumed before the answer came.
    await ready(section);
    app.call.mockImplementationOnce(refuse);
    deployButton(section).click();
    await vi.waitFor(() => expect(section.textContent).toContain("Shop wasn't deployed. Try again."));
    expect(section.textContent).not.toContain("Everything is stopped.");
  }
  // The first read of the stop state isn't a resume, so reopening the epic drops the words.
  observeStop(true);
  deployButton(section).click();
  observeStop(false);
  const reopened = document.body.appendChild(epicDeploySection("p1", "yoke-e1"));
  expect(reopened.textContent).not.toContain("Stopped");
});

it("stops saying where it deployed once that preview is taken down", async () => {
  const own = document.body.appendChild(epicDeploySection("p1", "yoke-e1"));
  await ready(own);
  deployButton(own).click();
  await vi.waitFor(() => expect(own.textContent).toContain("Deployed to Shop: https://ydp-p1.example.test"));
  // Changing who can open it leaves it up.
  noteAccess("p1", "public");
  await new Promise((done) => setTimeout(done, 20));
  expect(own.textContent).toContain("Deployed to Shop:");
  site = { ...site, live: null };
  noteAccess("p1", null);
  await vi.waitFor(() => expect(own.textContent).not.toContain("Deployed to Shop"));
  // A named product leaves the project's targets when it is taken down.
  chosen = { "yoke-e2": admin };
  resetEpicDeploy();
  const named = document.body.appendChild(epicDeploySection("p1", "yoke-e2"));
  await ready(named);
  deployButton(named).click();
  await vi.waitFor(() => expect(named.textContent).toContain("Deployed to Yoke analytics:"));
  targets = [shop];
  noteAccess(admin.preview, null);
  await vi.waitFor(() => expect(named.textContent).toContain("Yoke analytics was taken down."));
  expect(named.textContent).not.toContain("Deployed to");
});

it("calls a chosen product by the name it has now", async () => {
  chosen = { "yoke-e1": { ...admin, name: "yoke Analytics" } };
  const section = document.body.appendChild(epicDeploySection("p1", "yoke-e1"));
  await ready(section);
  expect(select(section).selectedOptions[0].textContent).toBe("Yoke analytics");
  expect(deployButton(section).textContent).toBe("Deploy to Yoke analytics");
});

it("says when the saved picks can't be read, deploys nowhere, and goes on once one is chosen", async () => {
  const real = app.call.getMockImplementation()!;
  let unreadable = true;
  app.call.mockImplementation(async (cmd: string, a: Record<string, unknown>) => {
    if (cmd === "epic_deploy_target_set") unreadable = false;
    return cmd === "epic_deploy_targets" ? { targets, chosen: { ...chosen }, unreadable } : real(cmd, a);
  });
  const section = document.body.appendChild(epicDeploySection("p1", "yoke-e1"));
  await vi.waitFor(() => expect(section.textContent).toContain("Yoke can't read where this project's epics were set to deploy. Choosing here starts over: its other epics go back to Shop until you choose again for each. The old file is kept on this Mac."));
  // Where it deploys isn't known, so no preview is asked about.
  expect(app.call.mock.calls.map(([cmd]) => cmd)).toEqual(["epic_deploy_targets"]);
  expect(deployButton(section)).toBeNull();
  expect(select(section).value).toBe("");
  pick(section, "p1");
  await ready(section);
  expect(deployButton(section).textContent).toBe("Deploy to Shop");
  expect(section.textContent).not.toContain("starts over");
});

it("goes on with a pick made over unreadable ones when the read after it fails", async () => {
  const real = app.call.getMockImplementation()!;
  let reads = 0;
  app.call.mockImplementation(async (cmd: string, a: Record<string, unknown>) => {
    if (cmd !== "epic_deploy_targets") return real(cmd, a);
    if (reads++) throw new Error("offline");
    return { targets, chosen: {}, unreadable: true };
  });
  const section = document.body.appendChild(epicDeploySection("p1", "yoke-e1"));
  await vi.waitFor(() => expect(section.textContent).toContain("starts over"));
  pick(section, admin.preview);
  await vi.waitFor(() => expect(deployButton(section)?.textContent).toBe("Deploy to Yoke analytics"));
});

it("keeps a pick whose product was taken down while it was being saved", async () => {
  const section = document.body.appendChild(epicDeploySection("p1", "yoke-e1"));
  await ready(section);
  let save!: () => void;
  const held = new Promise<void>((resolve) => { save = resolve; });
  const real = app.call.getMockImplementation()!;
  app.call.mockImplementation(async (cmd: string, a: Record<string, unknown>) => {
    if (cmd === "epic_deploy_target_set") await held;
    return real(cmd, a);
  });
  pick(section, admin.preview);
  chosen = { "yoke-e1": admin };
  targets = [shop];
  noteAccess(admin.preview, null);
  await vi.waitFor(() => expect(section.textContent).toContain("(taken down)"));
  app.call.mockImplementation(async (cmd: string, a: Record<string, unknown>) => {
    if (cmd === "epic_deploy_targets") throw new Error("offline");
    return real(cmd, a);
  });
  save();
  await vi.waitFor(() => expect(section.textContent).toContain("Couldn't read again where this epic can deploy."));
  expect(select(section).selectedOptions[0].textContent).toBe("Yoke analytics (taken down)");
  expect(deployButton(section).disabled).toBe(true);
});

it("reads the preview again on Resume, on screen or not", async () => {
  const words = "Everything is stopped. Resume to check whether Yoke's server can host this project's Worker.";
  const up = site;
  observeStop(true);
  site = { ...site, site: null, refused: words };
  const section = document.body.appendChild(epicDeploySection("p1", "yoke-e1"));
  await vi.waitFor(() => expect(section.textContent).toContain(words));
  site = up;
  resumed();
  expect(section.textContent).not.toContain("Everything is stopped");
  await ready(section);
  // Closed while it resumes.
  site = { ...up, site: null, refused: words };
  observeStop(true);
  noteAccess("p1", null);
  await vi.waitFor(() => expect(section.textContent).toContain(words));
  section.remove();
  site = up;
  resumed();
  const reopened = document.body.appendChild(epicDeploySection("p1", "yoke-e1"));
  expect(reopened.textContent).not.toContain("Everything is stopped");
  await ready(reopened);
});

it("drops a read begun while stopped that ends after Resume with the epic closed", async () => {
  const words = "Everything is stopped. Resume to check whether Yoke's server can host this project's Worker.";
  const real = app.call.getMockImplementation()!;
  let answer!: () => void;
  const held = new Promise<void>((resolve) => { answer = resolve; });
  let asked = false;
  app.call.mockImplementation(async (cmd: string, a: Record<string, unknown>) => {
    if (cmd !== "site_deploy_state" || asked) return real(cmd, a);
    asked = true;
    await held;
    return { ...site, site: null, refused: words };
  });
  observeStop(true);
  const closed = document.body.appendChild(epicDeploySection("p1", "yoke-e1"));
  await vi.waitFor(() => expect(asked).toBe(true));
  closed.remove();
  resumed();
  answer();
  await new Promise((done) => setTimeout(done, 20));
  const reopened = document.body.appendChild(epicDeploySection("p1", "yoke-e1"));
  expect(reopened.textContent).not.toContain("Everything is stopped");
  await ready(reopened);
});

it("keeps saying where it deployed when only this Mac's log missed it, until the relay says it is down", async () => {
  const section = document.body.appendChild(epicDeploySection("p1", "yoke-e1"));
  await ready(section);
  const real = app.call.getMockImplementation()!;
  const says = (state: string, live: string | null) => { site = { ...site, live, pack: { ...pack, state } }; };
  app.call.mockImplementation(async (cmd: string, a: Record<string, unknown>) => {
    const answer = await real(cmd, a);
    if (cmd === "site_deploy") says("live", null);
    return answer;
  });
  deployButton(section).click();
  await ready(section);
  await new Promise((done) => setTimeout(done, 20));
  expect(section.textContent).toContain("Deployed to Shop: https://ydp-p1.example.test");
  says("down", "https://ydp-p1.example.test");
  noteAccess("p1", null);
  await vi.waitFor(() => expect(section.textContent).not.toContain("Deployed to Shop"));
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

it("says who can open the preview the button deploys to, as the Deploy tab does", async () => {
  site = { local: true, site: "dist", live: "https://ydp-p1.example.test", access: "public", pack };
  const section = document.body.appendChild(epicDeploySection("p1", "yoke-e1"));
  await ready(section);
  expect(section.textContent).toContain("Public: anyone with the address can open it.");
  resetEpicDeploy();
  site = { ...site, access: null };
  const unread = document.body.appendChild(epicDeploySection("p1", "yoke-e1"));
  await ready(unread);
  expect(unread.textContent).toContain("Preview access couldn't be read.");
});

it("says what its button sends for a Worker that is already live, as the Deploy tab does", async () => {
  site = { ...site, live: "https://ydp-p1.example.test", pack: { ...pack, state: "up" }, access: "permissioned", site: "public", worker: "wrangler.jsonc" };
  const section = epicDeploySection("p1", "e-worker");
  await ready(section);
  expect(section.textContent).toContain("can open it. Deploy again builds the Worker in wrangler.jsonc with the project's own wrangler, then publishes it with public/.");
});

it("says its button leaves the Worker out where Yoke's server can't host one, before the first deploy and after", async () => {
  site = { ...site, site: "public", without_worker: "wrangler.toml" };
  const first = epicDeploySection("p1", "e-first");
  await ready(first);
  expect(first.textContent).toContain("Publishes public/ without the Worker in wrangler.toml: Yoke's server can't host a project's own Worker yet. New previews are Permissioned.");
  resetEpicDeploy();
  site = { ...site, live: "https://ydp-p1.example.test", pack: { ...pack, state: "live" }, access: "permissioned" };
  const again = epicDeploySection("p1", "e-again");
  await ready(again);
  expect(again.textContent).toContain("can open it. Deploy again publishes public/ without the Worker in wrangler.toml: Yoke's server can't host a project's own Worker yet.");
});

it("names the files a deploy skipped as private", async () => {
  const section = document.body.appendChild(epicDeploySection("p1", "yoke-e1"));
  await ready(section);
  const deployed = app.call.getMockImplementation()!;
  app.call.mockImplementation(async (cmd: string, a: Record<string, unknown>) => cmd === "site_deploy" ? { ...await deployed(cmd, a), skipped: ["/credentials.js"] } : deployed(cmd, a));
  deployButton(section).click();
  await vi.waitFor(() => expect(section.textContent).toContain("1 file skipped because it looks private: /credentials.js"));
});

it("reads each open epic's own target when the project's targets arrive", async () => {
  chosen = { "yoke-e2": admin };
  let answer!: () => void;
  const held = new Promise<void>((resolve) => { answer = resolve; });
  const real = app.call.getMockImplementation()!;
  app.call.mockImplementation(async (cmd: string, a: Record<string, unknown>) => {
    if (cmd === "epic_deploy_targets") await held;
    return real(cmd, a);
  });
  const first = document.body.appendChild(epicDeploySection("p1", "yoke-e1"));
  const second = document.body.appendChild(epicDeploySection("p1", "yoke-e2"));
  answer();
  await ready(first);
  await ready(second);
  expect(deployButton(second).textContent).toBe("Deploy to Yoke analytics");
  expect(app.call).toHaveBeenCalledWith("site_deploy_state", { id: admin.preview });
});

it("reads again when reopened after a failed read, and drops the price it can't vouch for", async () => {
  site = { local: true, site: "dist", live: "https://ydp-p1.example.test", access: "permissioned", pack: { state: "live", paid_until: Date.UTC(2027, 0, 11), price_credits: 5 } };
  const section = document.body.appendChild(epicDeploySection("p1", "yoke-e1"));
  await ready(section);
  expect(section.textContent).toContain("Paid through");
  const real = app.call.getMockImplementation()!;
  app.call.mockImplementation(async (cmd: string, a: Record<string, unknown>) => {
    if (cmd === "site_deploy_state") throw new Error("offline");
    return real(cmd, a);
  });
  // A deploy reads the preview again; that read fails.
  deployButton(section).click();
  await vi.waitFor(() => expect(section.textContent).toContain("Couldn't read Shop again."));
  expect(section.textContent).not.toContain("Paid through");
  expect(section.textContent).toContain("Preview access couldn't be read.");
  app.call.mockImplementation(real);
  const reads = () => app.call.mock.calls.filter(([cmd]) => cmd === "site_deploy_state").length;
  const before = reads();
  const reopened = document.body.appendChild(epicDeploySection("p1", "yoke-e1"));
  await vi.waitFor(() => expect(reopened.textContent).toContain("Paid through"));
  expect(reads()).toBe(before + 1);
});

it("keeps the keyboard's place and the status line's element across redraws", async () => {
  const section = document.body.appendChild(epicDeploySection("p1", "yoke-e1"));
  await ready(section);
  const status = section.querySelector(".epic-deploy-status");
  deployButton(section).focus();
  deployButton(section).click();
  await vi.waitFor(() => expect(section.textContent).toContain("Deployed to Shop"));
  await ready(section);
  expect(document.activeElement).toBe(deployButton(section));
  expect(section.querySelector(".epic-deploy-status")).toBe(status);
  select(section).focus();
  select(section).value = admin.preview;
  select(section).dispatchEvent(new Event("change"));
  await vi.waitFor(() => expect(deployButton(section).textContent).toBe("Deploy to Yoke analytics"));
  expect(document.activeElement).toBe(select(section));
});

it("reads the preview again when it is reopened after its access changed elsewhere", async () => {
  site = { local: true, site: "dist", live: "https://ydp-p1.example.test", access: "permissioned", pack };
  const closed = document.body.appendChild(epicDeploySection("p1", "yoke-e1"));
  await ready(closed);
  // The epic is closed; within READ_AGAIN_MS the Deploy tab or Shipped makes it Public.
  closed.remove();
  await setAccess("p1", "public");
  const reopened = document.body.appendChild(epicDeploySection("p1", "yoke-e1"));
  await vi.waitFor(() => expect(reopened.textContent).toContain("Public: anyone with the address can open it."));
});

it("neither says who can open a preview nor deploys to it after its access changed, until it is read again", async () => {
  site = { local: true, site: "dist", live: "https://ydp-p1.example.test", access: "permissioned", pack };
  const real = app.call.getMockImplementation()!;
  const hold = () => {
    let answer!: () => void;
    const held = new Promise<void>((resolve) => { answer = resolve; });
    app.call.mockImplementation(async (cmd: string, a: Record<string, unknown>) => {
      if (cmd === "site_deploy_state") await held;
      return real(cmd, a);
    });
    return answer;
  };
  const reading = (section: HTMLElement) => {
    expect(section.textContent).toContain("Reading Shop…");
    expect(section.textContent).not.toMatch(/Permissioned|Public|credits/);
    expect(deployButton(section).disabled).toBe(true);
  };
  // Closed while Shipped makes it Public, then opened again.
  const closed = document.body.appendChild(epicDeploySection("p1", "yoke-e1"));
  await ready(closed);
  closed.remove();
  await setAccess("p1", "public");
  noteAccess("p1", "public");
  let answer = hold();
  const section = document.body.appendChild(epicDeploySection("p1", "yoke-e1"));
  await new Promise((r) => setTimeout(r, 20));
  reading(section);
  answer();
  await ready(section);
  expect(section.textContent).toContain("Public: anyone with the address can open it.");
  // On screen when a change couldn't be confirmed.
  answer = hold();
  noteAccess("p1", null);
  reading(section);
  await new Promise((r) => setTimeout(r, 20));
  reading(section);
  answer();
  await ready(section);
  expect(section.textContent).toContain("Public: anyone with the address can open it.");
});

it("reads a live preview whose access couldn't be read again when reopened, and says how", async () => {
  site = { local: true, site: "dist", live: "https://ydp-p1.example.test", access: null, pack: { ...pack, state: "live" } };
  const section = document.body.appendChild(epicDeploySection("p1", "yoke-e1"));
  await ready(section);
  expect(section.textContent).toContain("Preview access couldn't be read. Open the epic again to check it.");
  expect(section.textContent).not.toContain("Refresh");
  site = { ...site, access: "permissioned" };
  // A redraw right away (the Board redraws on each poll) doesn't ask again.
  const reads = app.call.mock.calls.filter(([cmd]) => cmd === "site_deploy_state").length;
  await ready(document.body.appendChild(epicDeploySection("p1", "yoke-e1")));
  await new Promise((r) => setTimeout(r, 20));
  expect(app.call.mock.calls.filter(([cmd]) => cmd === "site_deploy_state")).toHaveLength(reads);
  const now = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(now + 3_000);
  try {
    const reopened = document.body.appendChild(epicDeploySection("p1", "yoke-e1"));
    await vi.waitFor(() => expect(reopened.textContent).toContain("Permissioned: only signed-in project members"));
  } finally { vi.restoreAllMocks(); }
});

it("doesn't read a down preview, or one while stopped, again on each redraw", async () => {
  const reads = () => app.call.mock.calls.filter(([cmd]) => cmd === "site_deploy_state").length;
  site = { local: true, site: "dist", live: "https://ydp-p1.example.test", access: null, pack: { ...pack, state: "down" } };
  await ready(document.body.appendChild(epicDeploySection("p1", "yoke-e1")));
  const now = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(now + 3_000);
  try {
    await ready(document.body.appendChild(epicDeploySection("p1", "yoke-e1")));
    await new Promise((r) => setTimeout(r, 20));
    expect(reads()).toBe(1);
    // Stopped, the relay isn't asked, so access can't be read: that is the answer too.
    site = { ...site, pack: null };
    resetEpicDeploy();
    await ready(document.body.appendChild(epicDeploySection("p1", "yoke-e1")));
    observeStop(true);
    vi.spyOn(Date, "now").mockReturnValue(now + 6_000);
    epicDeploySection("p1", "yoke-e1");
    await new Promise((r) => setTimeout(r, 20));
    expect(reads()).toBe(2);
  } finally { vi.restoreAllMocks(); observeStop(false); }
});

it("updates a section on screen when its preview changes elsewhere, over a read already on its way", async () => {
  site = { local: true, site: "dist", live: "https://ydp-p1.example.test", access: "permissioned", pack };
  const section = document.body.appendChild(epicDeploySection("p1", "yoke-e1"));
  await ready(section);
  let answer!: () => void;
  const held = new Promise<void>((resolve) => { answer = resolve; });
  const real = app.call.getMockImplementation()!;
  let first = true;
  app.call.mockImplementation(async (cmd: string, a: Record<string, unknown>) => {
    if (cmd === "site_deploy_state" && first) { first = false; const before = site; await held; return before; }
    return real(cmd, a);
  });
  // A read starts (another epic of the project opened once the last read was old)...
  const now = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(now + 11_000);
  try {
    document.body.appendChild(epicDeploySection("p1", "yoke-e2"));
    await vi.waitFor(() => expect(first).toBe(false));
    // ...then Shipped makes it Public, and the old read answers last.
    site = { ...site, access: "public" };
    noteAccess("p1", "public");
    await vi.waitFor(() => expect(section.textContent).toContain("Public: anyone with the address can open it."));
    answer();
    await new Promise((r) => setTimeout(r, 20));
    expect(section.textContent).toContain("Public: anyone with the address can open it.");
  } finally { vi.restoreAllMocks(); }
});

it("tells other copies to read again even when a deploy fails", async () => {
  const section = document.body.appendChild(epicDeploySection("p1", "yoke-e1"));
  await ready(section);
  const real = app.call.getMockImplementation()!;
  app.call.mockImplementation(async (cmd: string, a: Record<string, unknown>) => {
    if (cmd === "site_deploy") throw new Error("connection reset");
    return real(cmd, a);
  });
  deployButton(section).click();
  await vi.waitFor(() => expect(section.textContent).toContain("Shop wasn't deployed. Try again."));
  expect(noteDeployed.mock.calls).toEqual([["p1"]]);
});

it("drops a read on its way when the preview changes while the epic is closed", async () => {
  site = { local: true, site: "dist", live: "https://ydp-p1.example.test", access: "permissioned", pack };
  const closed = document.body.appendChild(epicDeploySection("p1", "yoke-e1"));
  await ready(closed);
  let answer!: () => void;
  const held = new Promise<void>((resolve) => { answer = resolve; });
  const real = app.call.getMockImplementation()!;
  let first = true;
  app.call.mockImplementation(async (cmd: string, a: Record<string, unknown>) => {
    if (cmd === "site_deploy_state" && first) { first = false; const before = site; await held; return before; }
    return real(cmd, a);
  });
  const now = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(now + 11_000);
  try {
    // A read starts once the last is old, then the epic closes and Shipped makes it Public.
    epicDeploySection("p1", "yoke-e1");
    await vi.waitFor(() => expect(first).toBe(false));
    closed.remove();
    site = { ...site, access: "public" };
    noteAccess("p1", "public");
    const reopened = document.body.appendChild(epicDeploySection("p1", "yoke-e1"));
    await vi.waitFor(() => expect(reopened.textContent).toContain("Public: anyone with the address can open it."));
    answer();
    await new Promise((r) => setTimeout(r, 20));
    expect(reopened.textContent).toContain("Public: anyone with the address can open it.");
  } finally { vi.restoreAllMocks(); }
});

it("times the wait before reading unread access again from when the read ended, and not for a preview the relay says isn't up", async () => {
  const reads = () => app.call.mock.calls.filter(([cmd]) => cmd === "site_deploy_state").length;
  let clock = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => clock);
  try {
    // The relay was slow: the read took 3 s.
    const real = app.call.getMockImplementation()!;
    app.call.mockImplementation(async (cmd: string, a: Record<string, unknown>) => {
      if (cmd === "site_deploy_state") clock += 3_000;
      return real(cmd, a);
    });
    site = { local: true, site: "dist", live: "https://ydp-p1.example.test", access: null, pack: { ...pack, state: "live" } };
    await ready(document.body.appendChild(epicDeploySection("p1", "yoke-e1")));
    expect(reads()).toBe(1);
    clock += 1_000;
    epicDeploySection("p1", "yoke-e1");
    await new Promise((r) => setTimeout(r, 20));
    expect(reads()).toBe(1);
    // The relay knows no such preview (`none`): no access is the answer.
    resetEpicDeploy();
    site = { ...site, pack: { ...pack, state: "none" } };
    await ready(document.body.appendChild(epicDeploySection("p1", "yoke-e1")));
    clock += 5_000;
    epicDeploySection("p1", "yoke-e1");
    await new Promise((r) => setTimeout(r, 20));
    expect(reads()).toBe(2);
  } finally { vi.restoreAllMocks(); }
});

/** From now on each `cmd` waits for the returned function, then answers as it would have. */
const holding = (cmd: string) => {
  let answer!: () => void;
  const held = new Promise<void>((resolve) => { answer = resolve; });
  const real = app.call.getMockImplementation()!;
  app.call.mockImplementation(async (c: string, a: Record<string, unknown>) => {
    if (c === cmd) await held;
    return real(c, a);
  });
  return answer;
};
const settled = () => new Promise((r) => setTimeout(r, 20));
const siteReads = () => app.call.mock.calls.filter(([cmd]) => cmd === "site_deploy_state").map(([, a]) => (a as { id: string }).id);
/** Reopen the epic once its reads are old, so it reads again; `act` runs with those reads held. */
async function whileReading(act: (section: HTMLElement, answer: () => Promise<void>) => Promise<void>) {
  const closed = document.body.appendChild(epicDeploySection("p1", "yoke-e1"));
  await ready(closed);
  closed.remove();
  const now = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(now + 11_000);
  try {
    const answer = holding("epic_deploy_targets");
    const section = document.body.appendChild(epicDeploySection("p1", "yoke-e1"));
    await act(section, async () => { answer(); await settled(); });
  } finally { vi.restoreAllMocks(); }
}
const press = (el: HTMLElement) => el.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
/** A browser sends the click only when what was pressed is still on the page. */
const release = (el: HTMLElement) => {
  el.dispatchEvent(new MouseEvent("pointerup", { bubbles: true }));
  if (el.isConnected) el.click();
};

it("deploys once, to the preview its button named, when a read ends under the press", async () => {
  await whileReading(async (section, answer) => {
    const go = deployButton(section);
    press(go);
    targets = [{ ...shop, name: "Shop two" }, admin];
    await answer();
    expect(go.isConnected).toBe(true);
    release(go);
    await vi.waitFor(() => expect(section.textContent).toContain("Deployed to Shop: "));
    expect(deploys()).toEqual([{ id: "p1" }]);
    // What the read brought shows once the press is over.
    expect(deployButton(section).textContent).toBe("Deploy to Shop two");
  });
});

it("doesn't put back up a product a read under the press found taken down", async () => {
  chosen = { "yoke-e1": admin };
  await whileReading(async (section, answer) => {
    const go = deployButton(section);
    press(go);
    targets = [shop];
    await answer();
    release(go);
    await settled();
    expect(deploys()).toEqual([]);
    expect(section.textContent).toContain("Yoke analytics was taken down. Choose where this epic deploys.");
  });
});

it("deploys nothing on a press under which a read found the preview made Public", async () => {
  site = { ...site, live: "https://ydp-p1.example.test", access: "permissioned" };
  await whileReading(async (section, answer) => {
    const go = deployButton(section);
    press(go);
    site = { ...site, access: "public" };
    await answer();
    release(go);
    await settled();
    expect(deploys()).toEqual([]);
    expect(section.textContent).toContain("Public: anyone with the address can open it.");
  });
  // Pressed again, with that on screen, it deploys.
  deployButton(document.body.querySelector<HTMLElement>(".epic-deploy-section")!).click();
  await vi.waitFor(() => expect(deploys()).toEqual([{ id: "p1" }]));
});

it("deploys nothing on a press under which the saved picks turned out unreadable", async () => {
  await whileReading(async (section, answer) => {
    const go = deployButton(section);
    press(go);
    const real = app.call.getMockImplementation()!;
    app.call.mockImplementation(async (cmd: string, a: Record<string, unknown>) =>
      cmd === "epic_deploy_targets" ? { targets, chosen: {}, unreadable: true } : real(cmd, a));
    noteAccess(admin.preview, "public");
    await answer();
    release(go);
    await settled();
    expect(deploys()).toEqual([]);
    expect(section.textContent).toContain("Yoke can't read where this project's epics were set to deploy.");
  });
});

it("deploys nothing on a press during which the preview changed, until it is read again", async () => {
  const section = document.body.appendChild(epicDeploySection("p1", "yoke-e1"));
  await ready(section);
  const go = deployButton(section);
  press(go);
  const answer = holding("site_deploy_state");
  noteAccess("p1", "public");
  release(go);
  await settled();
  expect(deploys()).toEqual([]);
  expect(section.textContent).toContain("Reading Shop…");
  answer();
  await ready(section);
});

it("keeps an open drop-down on the page when a read ends, unless what it offers changed", async () => {
  await whileReading(async (section, answer) => {
    const open = select(section);
    const removed: Node[] = [];
    const watch = new MutationObserver((all) => { for (const m of all) removed.push(...m.removedNodes); });
    watch.observe(section, { childList: true, subtree: true });
    site = { ...site, live: "https://ydp-p1.example.test", access: "public" };
    await answer();
    expect(section.textContent).toContain("Public: anyone with the address can open it.");
    expect(select(section)).toBe(open);
    expect(removed.some((n) => n.contains(open)), "taken off the page and put back").toBe(false);
    watch.disconnect();
    targets = [shop];
    noteAccess("p1", "public");
    await vi.waitFor(() => expect(select(section).options.length).toBe(1));
  });
});

it("doesn't read a changed preview no epic deploys to, until one picks it", async () => {
  chosen = { "yoke-e1": admin };
  const section = document.body.appendChild(epicDeploySection("p1", "yoke-e1"));
  await ready(section);
  pick(section, "p1");
  await vi.waitFor(() => expect(deployButton(section).textContent).toBe("Deploy to Shop"));
  await ready(section);
  app.call.mockClear();
  noteAccess(admin.preview, "public");
  await settled();
  expect(siteReads()).toEqual([]);
  site = { ...site, live: "https://ydp-a.example.test", access: "public" };
  pick(section, admin.preview);
  await vi.waitFor(() => expect(section.textContent).toContain("Public: anyone with the address can open it."));
  expect(siteReads()).toEqual([admin.preview]);
});

it("says it is reading, not that it couldn't, once the preview changed after a failed read", async () => {
  failing("site_deploy_state");
  const closed = document.body.appendChild(epicDeploySection("p1", "yoke-e1"));
  await vi.waitFor(() => expect(closed.textContent).toContain("Couldn't read Shop. Open the epic again to retry."));
  closed.remove();
  noteAccess("p1", "public");
  holding("site_deploy_state");
  const reopened = document.body.appendChild(epicDeploySection("p1", "yoke-e1"));
  expect(reopened.textContent).toContain("Reading Shop…");
  expect(reopened.textContent).not.toContain("Couldn't read");
});
