// @vitest-environment happy-dom
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
vi.mock("../app", () => ({ call: vi.fn(), render: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
import { keepingFocus } from "../dom";
import { open } from "@tauri-apps/plugin-dialog";
import { checksNotice, noteDeployed, onPreviewChange, previewSection, reloadPreview, sitePreview, unlistedSection, type HeadChecks, type Preview, readAccess, setAccess } from "./sitePreview";

/** Pick `value` in the section's Access menu, as a person does. */
function pick(view: HTMLElement, value: string): HTMLSelectElement {
  const select = view.querySelector<HTMLSelectElement>('select[aria-label="Preview access"]')!;
  select.value = value; select.dispatchEvent(new Event("change"));
  return select;
}

it("asks before a preview goes public, and claims nothing until it has", () => {
  const changed = vi.fn(), open = vi.fn();
  const s: Preview = { loading: false, busy: null, value: { local: true, site: "dist", live: "https://ydp-one.example.workers.dev", access: "permissioned" } };
  const draw = () => previewSection(s, vi.fn(), vi.fn(), null, vi.fn(), changed, open)!;
  const answer = (label: string) => [...draw().querySelectorAll<HTMLButtonElement>(".ask-public button")].find((b) => b.textContent === label)!.click();
  const view = draw();
  expect(view.textContent).toContain("Permissioned: only signed-in project members, and anyone who used a link from Use, can open it.");
  expect(pick(view, "public").value).toBe("permissioned");
  expect(changed).not.toHaveBeenCalled();
  expect(draw().querySelector(".ask-public")!.textContent).toContain("Once public, anyone with the link can open it.");
  answer("Cancel");
  expect(draw().querySelector(".ask-public")).toBeNull();
  expect(changed).not.toHaveBeenCalled();
  pick(draw(), "public");
  answer("Make public");
  expect(changed).toHaveBeenCalledExactlyOnceWith("public");
  view.querySelector<HTMLAnchorElement>(".deploy-live")!.click();
  expect(open).toHaveBeenCalledOnce();
  const publicView = previewSection({ loading: false, busy: null, value: { local: true, site: "dist", live: "https://example.workers.dev", access: "public" } }, vi.fn(), vi.fn())!;
  expect(publicView.textContent).toContain("anyone with the address");
});

it("goes back to Permissioned without asking", () => {
  const changed = vi.fn();
  const view = previewSection({ loading: false, busy: null, value: { local: true, site: "dist", live: "https://example.workers.dev", access: "public" } }, vi.fn(), vi.fn(), null, vi.fn(), changed)!;
  pick(view, "permissioned");
  expect(changed).toHaveBeenCalledExactlyOnceWith("permissioned");
});

it("offers Admins only without asking, says who that is, and still asks before Public", () => {
  const changed = vi.fn();
  const s: Preview = { loading: false, busy: null, value: { local: true, site: "dist", live: "https://example.workers.dev", access: "permissioned" } };
  const draw = () => previewSection(s, vi.fn(), vi.fn(), null, vi.fn(), changed)!;
  expect([...draw().querySelectorAll("option")].map((o) => o.textContent)).toEqual(["Permissioned", "Admins only", "Public"]);
  pick(draw(), "admins");
  expect(changed).toHaveBeenCalledExactlyOnceWith("admins");
  s.value = { ...s.value!, access: "admins" };
  const view = draw();
  expect(view.querySelector<HTMLSelectElement>("select")!.selectedOptions[0].textContent).toBe("Admins only");
  expect(view.textContent).toContain("Admins only: only the project's owner and Admins, signed in, and anyone who used a link from Use, can open it.");
  pick(view, "public");
  expect(changed).toHaveBeenCalledOnce();
  expect(draw().querySelector(".ask-public")!.textContent).toContain("Once public, anyone with the link can open it.");
});

it("calls a preview from before the sign-in gate public, and says how to change that", () => {
  const view = previewSection({ loading: false, busy: null, value: { local: true, site: "dist", live: "https://example.workers.dev", access: "ungated" } }, vi.fn(), vi.fn())!;
  expect(view.textContent).toContain("Public: anyone with the address can open it. Deploy again to make it Permissioned.");
  const select = view.querySelector<HTMLSelectElement>("select")!;
  expect([select.value, select.disabled]).toEqual(["public", true]);
});

it("doesn't offer Access while the preview is paused: the relay refuses the change", () => {
  const view = previewSection({ loading: false, busy: null, value: { local: true, site: "dist", live: "https://example.workers.dev", access: "permissioned", pack: { state: "paused", paid_until: null, price_credits: 5 } } }, vi.fn(), vi.fn())!;
  expect(view.querySelector<HTMLSelectElement>("select")!.disabled).toBe(true);
});

it("never claims a preview is permissioned when its access could not be read", () => {
  const view = previewSection({ loading: false, busy: null, value: { local: true, site: "dist", live: "https://example.workers.dev", access: null } }, vi.fn(), vi.fn())!;
  expect(view.textContent).toContain("couldn't be read");
  const select = view.querySelector<HTMLSelectElement>("select")!;
  expect([select.selectedOptions[0].textContent, select.disabled]).toEqual(["Unknown", true]);
});
it("says a preview is down when the relay does, though this Mac's log has it up", () => {
  const view = previewSection({ loading: false, busy: null, value: { local: true, site: "dist", live: "https://example.workers.dev", access: null, can_roll_back: true, pack: { state: "down", paid_until: null, price_credits: 5 } } }, vi.fn(), vi.fn())!;
  expect(view.textContent).toContain("This preview is down. Deploy again to bring it back as Permissioned.");
  expect(view.textContent).not.toContain("couldn't be read");
  const select = view.querySelector<HTMLSelectElement>("select")!;
  expect([select.value, select.disabled]).toEqual(["permissioned", true]);
  expect(view.querySelector(".deploy-roll-back"), "the relay refuses it").toBeNull();
});
import { call, render } from "../app";
import type { Project } from "../logic";
afterEach(() => vi.clearAllMocks());
const idle = { loading: false, busy: null } as const;

it("shows nothing for a project on another Mac", () => {
  expect(previewSection({ ...idle, value: { local: false, site: "dist", live: null } }, vi.fn(), vi.fn())).toBeNull();
});
it("can't deploy without a site, and says where to put one", () => {
  const view = previewSection({ ...idle, value: { local: true, site: null, live: null } }, vi.fn(), vi.fn())!;
  expect(view.querySelector<HTMLButtonElement>(".deploy-site")!.disabled).toBe(true);
  expect(view.textContent).toContain("index.html");
  expect(view.querySelector(".deploy-take-down")).toBeNull();
});
it("deploys a site at the project folder itself", () => {
  const view = previewSection({ ...idle, value: { local: true, site: "", live: null } }, vi.fn(), vi.fn())!;
  expect(view.textContent).toContain("Publishes the project folder");
  expect(view.querySelector<HTMLButtonElement>(".deploy-site")!.disabled).toBe(false);
});
it("says a project deploys as its own Worker, with its assets folder or none", () => {
  const view = previewSection({ ...idle, value: { local: true, site: "public", worker: "wrangler.jsonc", live: null } }, vi.fn(), vi.fn())!;
  expect(view.textContent).toContain("Builds the Worker in wrangler.jsonc with the project's own wrangler, then publishes it with public/. New previews are Permissioned.");
  expect(view.textContent).not.toContain("Publishes");
  expect(view.querySelector<HTMLButtonElement>(".deploy-site")!.disabled).toBe(false);
  const bare = previewSection({ ...idle, value: { local: true, site: "", worker: "wrangler.toml", live: null } }, vi.fn(), vi.fn())!;
  expect(bare.textContent).toContain("Builds the Worker in wrangler.toml with the project's own wrangler, then publishes it. New previews are Permissioned.");
});
it("says a Worker project's static site goes without its Worker where the relay can't host it", () => {
  const view = previewSection({ ...idle, value: { local: true, site: "public", without_worker: "wrangler.toml", live: null } }, vi.fn(), vi.fn())!;
  expect(view.textContent).toContain("Publishes public/ without the Worker in wrangler.toml: Yoke's server can't host a project's own Worker yet. New previews are Permissioned.");
  expect(view.querySelector<HTMLButtonElement>(".deploy-site")!.disabled).toBe(false);
});
it("says what Deploy again sends for a live Worker project, after who can open it", () => {
  const live = { local: true, live: "https://example.workers.dev", can_roll_back: true } as const;
  const worker = previewSection({ ...idle, value: { ...live, site: "public", worker: "wrangler.jsonc", access: "permissioned", pack: { state: "live", paid_until: null, price_credits: 5 } } }, vi.fn(), vi.fn())!;
  expect(worker.textContent).toContain("Permissioned: only signed-in project members, and anyone who used a link from Use, can open it. Deploy again builds the Worker in wrangler.jsonc with the project's own wrangler, then publishes it with public/.");
  const without = previewSection({ ...idle, value: { ...live, site: "public", without_worker: "wrangler.toml", access: "public", pack: { state: "live", paid_until: null, price_credits: 5 } } }, vi.fn(), vi.fn())!;
  expect(without.textContent).toContain("Public: anyone with the address can open it. Deploy again publishes public/ without the Worker in wrangler.toml: Yoke's server can't host a project's own Worker yet.");
  // A preview that is down or paused is brought back by Deploy again too, so it says the same.
  const down = previewSection({ ...idle, value: { ...live, site: "", worker: "wrangler.toml", access: null, pack: { state: "down", paid_until: null, price_credits: 5 } } }, vi.fn(), vi.fn())!;
  expect(down.textContent).toContain("This preview is down. Deploy again to bring it back as Permissioned. Deploy again builds the Worker in wrangler.toml with the project's own wrangler, then publishes it.");
  const paused = previewSection({ ...idle, value: { ...live, site: "public", worker: "wrangler.jsonc", access: "permissioned", pack: { state: "paused", paid_until: null, price_credits: 5 } } }, vi.fn(), vi.fn())!;
  expect(paused.textContent).toContain("Preview paused. Deploy again builds the Worker in wrangler.jsonc with the project's own wrangler, then publishes it with public/.");
  // Paused with no address up, the button deploys a new preview, so nothing says "Deploy again".
  const unlisted = previewSection({ ...idle, value: { local: true, live: null, site: "public", worker: "wrangler.jsonc", pack: { state: "paused", paid_until: null, price_credits: 5 } } }, vi.fn(), vi.fn())!;
  expect(unlisted.querySelector(".deploy-site")!.textContent).toBe("Deploy preview");
  expect(unlisted.textContent).not.toContain("Deploy again builds");
  // A live static site says only who can open it, as before.
  const plain = previewSection({ ...idle, value: { ...live, site: "dist", access: "public", pack: { state: "live", paid_until: null, price_credits: 5 } } }, vi.fn(), vi.fn())!;
  expect(plain.textContent).toContain("Public: anyone with the address can open it.");
  expect(plain.textContent).not.toContain("Deploy again builds");
  expect(plain.textContent).not.toContain("Deploy again publishes");
});
it("says why a project with a wrangler config can't deploy, in place of no site found", () => {
  const view = previewSection({ ...idle, value: { local: true, site: null, refused: "wrangler.toml couldn't be read as a wrangler config.", live: null } }, vi.fn(), vi.fn())!;
  expect(view.textContent).toContain("wrangler.toml couldn't be read as a wrangler config.");
  expect(view.textContent).not.toContain("No site found");
  expect(view.querySelector<HTMLButtonElement>(".deploy-site")!.disabled).toBe(true);
});
it("a redraw leaves focus on each missing product's own Take down, and on its address while it is taken down", () => {
  const product = (id: string) => ({ id, url: `https://${id}.example.workers.dev`, state: "up" }) as unknown as Parameters<typeof unlistedSection>[1];
  const body = document.body.appendChild(document.createElement("div"));
  let busy = "";
  const draw = () => keepingFocus(() => body.replaceChildren(...["one", "two", "three"].map(id => unlistedSection("p", product(id), { busy: busy === id }, vi.fn()))));
  const downs = () => [...body.querySelectorAll<HTMLButtonElement>(".deploy-take-down")];
  draw();
  for (const i of [0, 1, 2]) {
    const before = downs()[i];
    before.focus();
    draw();
    expect(before.isConnected).toBe(false);
    expect(downs().indexOf(document.activeElement as HTMLButtonElement)).toBe(i);
  }
  downs()[1].focus();
  busy = "two";
  draw();
  expect(document.activeElement?.textContent).toBe("two.example.workers.dev");
  body.remove();
});

it("offers Take down only while a preview is live", () => {
  const deploy = vi.fn(), down = vi.fn();
  const view = previewSection({ ...idle, value: { local: true, site: "dist", live: "https://ydp-1.yoke-is.workers.dev" } }, deploy, down)!;
  expect(view.querySelector(".deploy-live")!.textContent).toBe("ydp-1.yoke-is.workers.dev");
  view.querySelector<HTMLButtonElement>(".deploy-take-down")!.click();
  expect(down).toHaveBeenCalledTimes(1);
  expect(view.querySelector(".deploy-site")!.textContent).toBe("Deploy again");
});
it("deploys once, shows the new address, and shows the relay's reason when refused", async () => {
  const p = { id: "site-one" } as Project;
  vi.mocked(call).mockImplementation(async (cmd: string) => cmd === "site_deploy_state"
    ? { local: true, site: "dist", live: null }
    : { at: 1, project: "site-one", action: "deploy", ok: true, url: "https://ydp-2.yoke-is.workers.dev" });
  sitePreview(p);
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("site_deploy_state", { id: "site-one" }));
  await vi.waitFor(() => expect(sitePreview(p)).not.toBeNull());
  const changed: string[] = [];
  onTestFinished(onPreviewChange((id) => changed.push(id)));
  const btn = sitePreview(p)!.querySelector<HTMLButtonElement>(".deploy-site")!;
  btn.click(); btn.click();
  await vi.waitFor(() => expect(sitePreview(p)!.querySelector(".deploy-live")?.textContent).toBe("ydp-2.yoke-is.workers.dev"));
  expect(vi.mocked(call).mock.calls.filter(c => c[0] === "site_deploy")).toHaveLength(1);
  vi.mocked(call).mockResolvedValue({ at: 2, project: "site-one", action: "deploy", ok: false, reason: "Deploys are open to invited people only for now." });
  sitePreview(p)!.querySelector<HTMLButtonElement>(".deploy-site")!.click();
  await vi.waitFor(() => expect(sitePreview(p)!.querySelector("[role=alert]")?.textContent).toBe("Deploys are open to invited people only for now."));
  expect(sitePreview(p)!.querySelector(".deploy-live")?.textContent).toBe("ydp-2.yoke-is.workers.dev");
  vi.mocked(call).mockRejectedValue({ kind: "stopped", message: "Everything is stopped. Resume to deploy a preview." });
  sitePreview(p)!.querySelector<HTMLButtonElement>(".deploy-site")!.click();
  await vi.waitFor(() => expect(sitePreview(p)!.querySelector("[role=alert]")?.textContent).toBe("Everything is stopped. Resume to deploy a preview."));
  expect(changed, "told after each deploy: published, refused and failed").toEqual(["site-one", "site-one", "site-one"]);
});
it("says a project was removed when its preview can't be rolled back, not to try again", async () => {
  const p = { id: "site-gone" } as Project;
  const removed = "This project was removed from Yoke, so nothing was rolled back.";
  vi.mocked(call).mockImplementation(async (cmd: string) => {
    if (cmd === "site_roll_back") throw { kind: "invalid", message: removed };
    return { local: true, site: "dist", live: "https://ydp-3.yoke-is.workers.dev", can_roll_back: true, history: [] };
  });
  sitePreview(p);
  await vi.waitFor(() => expect(sitePreview(p)?.querySelector(".deploy-roll-back")).toBeTruthy());
  sitePreview(p)!.querySelector<HTMLButtonElement>(".deploy-roll-back")!.click();
  await vi.waitFor(() => expect(sitePreview(p)!.querySelector("[role=alert]")?.textContent).toBe(removed));
});
it("after a deploy, says what the next one sends from the fresh read, not the first", async () => {
  const p = { id: "site-plan" } as Project;
  let reads = 0;
  vi.mocked(call).mockImplementation(async (cmd: string) => cmd === "site_deploy_state"
    // The first read finds the relay can't host Workers; by the read after the deploy, it can.
    ? reads++ === 0
      ? { local: true, site: "public", without_worker: "wrangler.jsonc", live: null }
      : { local: true, site: "public", worker: "wrangler.jsonc", live: "https://ydp-4.yoke-is.workers.dev", access: "permissioned" }
    : cmd === "worker_keys" ? []
    : { at: 1, project: "site-plan", action: "deploy", ok: true, url: "https://ydp-4.yoke-is.workers.dev" });
  sitePreview(p);
  await vi.waitFor(() => expect(sitePreview(p)?.querySelector(".deploy-site")).toBeTruthy());
  sitePreview(p)!.querySelector<HTMLButtonElement>(".deploy-site")!.click();
  await vi.waitFor(() => expect(reads).toBe(2));
  await vi.waitFor(() => expect(sitePreview(p)!.textContent).toContain("Deploy again builds the Worker in wrangler.jsonc with the project's own wrangler, then publishes it with public/."));
  expect(sitePreview(p)!.textContent).not.toContain("without the Worker");
});

it("reads a preview again after Resume, so a card read while stopped doesn't keep saying so", async () => {
  const { resumed, stopped: stopAll } = await import("../stopSignal");
  stopAll();
  const p = { id: "site-stopped" } as Project;
  let stopped = true;
  vi.mocked(call).mockImplementation(async (cmd: string) => cmd === "site_deploy_state"
    ? stopped
      ? { local: true, site: null, worker: null, refused: "Everything is stopped. Resume to check whether Yoke's server can host this project's Worker.", live: null }
      : { local: true, site: "", worker: "wrangler.jsonc", live: null }
    : null);
  sitePreview(p);
  await vi.waitFor(() => expect(sitePreview(p)!.textContent).toContain("Everything is stopped. Resume to check whether Yoke's server can host this project's Worker."));
  expect(sitePreview(p)!.querySelector<HTMLButtonElement>(".deploy-site")!.disabled).toBe(true);
  stopped = false;
  resumed();
  sitePreview(p);
  await vi.waitFor(() => expect(sitePreview(p)!.textContent).toContain("Builds the Worker in wrangler.jsonc with the project's own wrangler, then publishes it. New previews are Permissioned."));
  expect(sitePreview(p)!.textContent).not.toContain("Everything is stopped");
  expect(sitePreview(p)!.querySelector<HTMLButtonElement>(".deploy-site")!.disabled).toBe(false);
});

const OVERTAKEN = "Everything was stopped after you pressed the button, so nothing was sent.";
const resumeFirst = "Everything is stopped. Resume to deploy a preview.";
describe.each(["before", "after"])("a Stop and a Resume the window hears of %s the answer", (order) => it.each([
  ["a deploy refused before its build", "deploy", () => Promise.reject({ kind: "invalid", message: OVERTAKEN }), OVERTAKEN],
  ["a deploy refused after its build", "deploy", () => Promise.resolve({ at: 1, action: "deploy", ok: false, reason: OVERTAKEN }), OVERTAKEN],
  ["a roll back refused while it waited", "roll-back", () => Promise.reject({ kind: "invalid", message: OVERTAKEN }), OVERTAKEN],
  ["words that say to Resume, which has been done", "deploy", () => Promise.reject({ kind: "stopped", message: resumeFirst }), undefined],
  ["the same words from the deploy's log", "deploy", () => Promise.resolve({ at: 1, action: "deploy", ok: false, reason: resumeFirst }), undefined],
])("the read that Resume asks for treats %s rightly", async (name, button, answer, shown) => {
  const { resumed, stopped: stopAll } = await import("../stopSignal");
  const p = { id: `site-${order}-${name.replaceAll(" ", "-")}` } as Project;
  let reads = 0, settle = () => {};
  const waits = new Promise<void>((done) => { settle = done; });
  vi.mocked(call).mockImplementation(async (cmd: string) => {
    if (cmd !== "site_deploy_state") return waits.then(answer);
    reads += 1;
    return { local: true, site: "dist", live: `https://ydp-${reads}.yoke-is.workers.dev`, can_roll_back: true, history: [] };
  });
  const said = () => sitePreview(p)?.querySelector("[role=alert]")?.textContent;
  sitePreview(p);
  await vi.waitFor(() => expect(sitePreview(p)?.querySelector(`.deploy-${button === "deploy" ? "site" : button}`)).toBeTruthy());
  sitePreview(p)!.querySelector<HTMLButtonElement>(`.deploy-${button === "deploy" ? "site" : button}`)!.click();
  stopAll();
  if (order === "before") resumed();
  expect(said()).toBeUndefined();
  settle();
  if (order === "after") { await vi.waitFor(() => expect(said()).toBeTruthy()); resumed(); }
  // The new read is shown, and the reason with it.
  await vi.waitFor(() => expect(sitePreview(p)!.querySelector(".deploy-live")?.textContent).toBe("ydp-2.yoke-is.workers.dev"));
  expect(said()).toBe(shown);
  // The person's own Refresh clears it, as before.
  reloadPreview(p);
  await vi.waitFor(() => expect(sitePreview(p)!.querySelector(".deploy-live")?.textContent).toBe("ydp-3.yoke-is.workers.dev"));
  expect(said()).toBeUndefined();
}));
it.each(["before", "after"])("keeps saying an access change may not be saved through a Resume heard of %s the answer, until Refresh", async (order) => {
  const { resumed, stopped: stopAll } = await import("../stopSignal");
  const p = { id: `site-access-${order}` } as Project;
  let reads = 0, fail = () => {};
  vi.mocked(call).mockImplementation((cmd: string) => cmd === "site_access_set"
    ? new Promise((_, reject) => { fail = () => reject({ kind: "failed", message: "relay HTTP 502" }); })
    : Promise.resolve({ local: true, site: "dist", live: `https://ydp-${++reads}.yoke-is.workers.dev`, access: "public" }));
  const said = () => sitePreview(p)!.querySelector("[role=alert]")?.textContent;
  const shows = (read: number) => vi.waitFor(() => expect(sitePreview(p)!.querySelector(".deploy-live")?.textContent).toBe(`ydp-${read}.yoke-is.workers.dev`));
  sitePreview(p);
  await vi.waitFor(() => expect(sitePreview(p)).toBeTruthy());
  pick(sitePreview(p)!, "permissioned");
  stopAll();
  if (order === "before") resumed();
  fail();
  if (order === "after") { await vi.waitFor(() => expect(said()).toBeTruthy()); resumed(); }
  // The failed change reads the preview again, and so does the Resume.
  await shows(3);
  expect(said()).toBe("Couldn't finish saving preview access. Check the current setting before retrying.");
  reloadPreview(p);
  await shows(4);
  expect(said()).toBeUndefined();
});
it("doesn't bring a refusal back on Resume once a later deploy went through", async () => {
  const { resumed, stopped: stopAll } = await import("../stopSignal");
  const p = { id: "site-went-through" } as Project;
  let reads = 0, deploys = 0;
  vi.mocked(call).mockImplementation(async (cmd: string) => cmd === "site_deploy"
    ? ++deploys === 1 ? { at: 1, action: "deploy", ok: false, reason: OVERTAKEN } : { at: 2, action: "deploy", ok: true, url: "https://ydp-up.yoke-is.workers.dev" }
    : { local: true, site: "dist", live: `https://ydp-${++reads}.yoke-is.workers.dev`, history: [] });
  const alert = () => sitePreview(p)!.querySelector("[role=alert]");
  const press = () => sitePreview(p)!.querySelector<HTMLButtonElement>(".deploy-site")!.click();
  sitePreview(p);
  await vi.waitFor(() => expect(sitePreview(p)?.querySelector(".deploy-site")).toBeTruthy());
  press();
  await vi.waitFor(() => expect(alert()?.textContent).toBe(OVERTAKEN));
  press();
  await vi.waitFor(() => expect(reads).toBe(2));
  stopAll();
  resumed();
  await vi.waitFor(() => expect(sitePreview(p)!.querySelector(".deploy-live")?.textContent).toBe("ydp-3.yoke-is.workers.dev"));
  expect(alert()).toBeNull();
});

it("reads a picked product folder again after Resume, keeping the line until the answer comes", async () => {
  const { resumed, stopped: stopAll } = await import("../stopSignal");
  stopAll();
  const p = { id: "product-stopped", name: "Yoke", folder: "/code/yoke" } as Project;
  const STOPPED = "Everything is stopped. Resume to check what a folder deploys.";
  let reads = 0;
  let plan: () => Promise<unknown> = () => Promise.reject({ kind: "stopped", message: STOPPED });
  vi.mocked(call).mockImplementation((cmd: string) => cmd === "site_product_plan" ? (reads += 1, plan()) : Promise.resolve({ local: true, site: "dist", live: null, products: [] }));
  const form = () => sitePreview(p)?.querySelector<HTMLFormElement>(".deploy-product-form");
  await vi.waitFor(() => expect(sitePreview(p)?.querySelector(".deploy-add-product")).toBeTruthy());
  sitePreview(p)!.querySelector<HTMLButtonElement>(".deploy-add-product")!.click();
  // A Resume while no folder is picked leaves nothing to read again.
  resumed();
  stopAll();
  vi.mocked(open).mockResolvedValueOnce("/code/yoke/apps/web");
  form()!.querySelector<HTMLButtonElement>('[aria-label="Choose folder"]')!.click();
  await vi.waitFor(() => expect(form()!.textContent).toContain(STOPPED));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(reads, "one read for one pick").toBe(1);
  let answer: (v: unknown) => void = () => {};
  plan = () => new Promise((resolve) => { answer = resolve; });
  resumed();
  await vi.waitFor(() => { form(); expect(reads).toBe(2); });
  expect(form()!.textContent).toContain(STOPPED);
  answer({ site: "apps/web", worker: null, refused: null, without_worker: null });
  await vi.waitFor(() => expect(form()!.textContent).toContain("Publishes apps/web/."));
  expect(form()!.textContent).not.toContain(STOPPED);
  expect(reads, "read once for one Resume").toBe(2);
});
it("says how many files the deploy skipped, and which", () => {
  const live = { local: true, site: "dist", live: "https://ydp-1.yoke-is.workers.dev" };
  const one = previewSection({ ...idle, value: live, skipped: ["/credentials.js"] }, vi.fn(), vi.fn())!;
  expect(one.querySelector(".deploy-skipped")!.textContent).toBe("1 file skipped because it looks private: /credentials.js");
  const two = previewSection({ ...idle, value: live, skipped: ["/a.pem", "/secrets/t.txt"] }, vi.fn(), vi.fn())!;
  expect(two.querySelector(".deploy-skipped")!.textContent).toBe("2 files skipped because they look private: /a.pem, /secrets/t.txt");
  expect(previewSection({ ...idle, value: live, skipped: [] }, vi.fn(), vi.fn())!.querySelector(".deploy-skipped")).toBeNull();
});
it("keeps the skipped files from the deploy's answer, and drops them on take down", async () => {
  const p = { id: "site-skipped" } as Project;
  vi.mocked(call).mockImplementation(async (cmd: string) => cmd === "site_deploy_state"
    ? { local: true, site: "dist", live: null }
    : cmd === "site_deploy"
      ? { at: 1, project: "site-skipped", action: "deploy", ok: true, url: "https://ydp-3.yoke-is.workers.dev", skipped: ["/credentials.js"] }
      : { at: 2, project: "site-skipped", action: "take_down", ok: true });
  sitePreview(p);
  await vi.waitFor(() => expect(sitePreview(p)?.querySelector(".deploy-site")).toBeTruthy());
  sitePreview(p)!.querySelector<HTMLButtonElement>(".deploy-site")!.click();
  await vi.waitFor(() => expect(sitePreview(p)!.querySelector(".deploy-skipped")?.textContent).toContain("1 file skipped"));
  sitePreview(p)!.querySelector<HTMLButtonElement>(".deploy-take-down")!.click();
  await vi.waitFor(() => expect(sitePreview(p)!.querySelector(".deploy-live")).toBeNull());
  expect(sitePreview(p)!.querySelector(".deploy-skipped")).toBeNull();
});
it("shows what a preview deployed earlier left out, on a fresh read", async () => {
  const p = { id: "site-earlier" } as Project;
  vi.mocked(call).mockResolvedValue({ local: true, site: "dist", live: "https://ydp-4.yoke-is.workers.dev", skipped: ["/secrets/t.txt"] });
  sitePreview(p);
  await vi.waitFor(() => expect(sitePreview(p)?.querySelector(".deploy-skipped")?.textContent).toBe("1 file skipped because it looks private: /secrets/t.txt"));
});
it("shows a failed read, and reads again when Refresh asks", async () => {
  const p = { id: "site-retry" } as Project;
  vi.mocked(call).mockRejectedValueOnce({ kind: "preparing" }).mockResolvedValue({ local: true, site: "dist", live: null });
  sitePreview(p);
  await vi.waitFor(() => expect(sitePreview(p)?.querySelector("[role=alert]")?.textContent).toContain("Couldn't read this project's site"));
  vi.mocked(render).mockClear();
  reloadPreview(p);
  expect(render, "the reread shows at once").toHaveBeenCalledTimes(1);
  expect(sitePreview(p)?.querySelector("[role=alert]")?.textContent, "the error stays while it rereads").toContain("Couldn't read");
  await vi.waitFor(() => expect(sitePreview(p)?.querySelector(".deploy-site")).toBeTruthy());
  expect(sitePreview(p)?.querySelector("[role=alert]")).toBeNull();
  // While a reread is under way, Deploy waits for it.
  let answer!: (v: unknown) => void;
  vi.mocked(call).mockReturnValueOnce(new Promise(r => { answer = r; }));
  reloadPreview(p);
  expect(sitePreview(p)!.querySelector<HTMLButtonElement>(".deploy-site")!.disabled).toBe(true);
  answer({ local: true, site: "dist", live: null });
  await vi.waitFor(() => expect(sitePreview(p)!.querySelector<HTMLButtonElement>(".deploy-site")!.disabled).toBe(false));
});
it("stops saying who can open a preview when the read after a change fails", async () => {
  const p = { id: "site-unread" } as Project;
  let offline = false;
  vi.mocked(call).mockImplementation(async (cmd: string) => {
    if (cmd === "site_deploy_state" && offline) throw new Error("offline");
    return cmd === "site_deploy_state" ? { local: true, site: "dist", live: "https://ydp-5.yoke-is.workers.dev", access: "permissioned" } : null;
  });
  sitePreview(p);
  const access = () => sitePreview(p)!.querySelector<HTMLSelectElement>("select")!;
  await vi.waitFor(() => expect(sitePreview(p)?.querySelector("select")?.disabled).toBe(false));
  const select = access();
  select.value = "public";
  select.dispatchEvent(new Event("change"));
  offline = true;
  [...sitePreview(p)!.querySelectorAll("button")].find(b => b.textContent === "Make public")!.click();
  await vi.waitFor(() => expect(sitePreview(p)!.querySelector("[role=alert]")).toBeTruthy());
  expect(call).toHaveBeenCalledWith("site_access_set", { id: "site-unread", access: "public" });
  expect(sitePreview(p)!.textContent).toContain("Preview access couldn't be read.");
  expect(sitePreview(p)!.textContent).not.toContain("project members");
  expect([access().selectedOptions[0].textContent, access().disabled]).toEqual(["Unknown", true]);
});

it("reads a project's previews only once every access change to any of them is answered", async () => {
  const answers: { ok: (v: null) => void; fail: (e: Error) => void }[] = [];
  vi.mocked(call).mockImplementation(() => new Promise((ok, fail) => { answers.push({ ok, fail }); }) as never);
  const first = setAccess("site-two-changes.abcdef0123456789", "public").catch(() => "failed");
  void setAccess("site-two-changes", "permissioned");
  const ask = vi.fn(async () => "the setting");
  const read = readAccess("site-two-changes", ask);
  answers[1].ok(null);
  await new Promise(r => setTimeout(r, 0));
  expect(ask).not.toHaveBeenCalled();
  answers[0].fail(new Error("offline"));
  expect([await first, await read, ask.mock.calls.length]).toEqual(["failed", "the setting", 1]);
});

it("routes each Deploy section to its own preview and removes only the one taken down", async () => {
  const p = { id: "two-sites", name: "Yoke" } as Project;
  const named = { id: `${p.id}.abcdef0123456789`, name: "Metrics" };
  const url = (id: string) => `https://ydp-${id}.example.test`;
  let up = true;
  vi.mocked(call).mockImplementation(async (cmd: string, args?) => {
    const id = String(args?.id);
    if (cmd === "site_deploy_state") return {
      local: true, site: "dist", live: url(id), access: "public", can_roll_back: true,
      history: [{ at: 1, action: "deploy", ok: true, url: url(id) }],
      products: id === p.id && up ? [named] : [],
    };
    if (cmd === "site_preview_open" || cmd === "site_access_set") return null;
    if (cmd === "site_take_down") up = false;
    return { at: 2, project: id, action: cmd.slice(5), ok: true, url: url(id) };
  });
  const section = (title: string) => sitePreview(p)?.querySelector<HTMLElement>(`section[aria-label="${title}"]`);
  await vi.waitFor(() => expect(section(named.name)?.querySelector(".deploy-site")).toBeTruthy());
  expect(section(p.name)?.querySelector(".deploy-live")?.getAttribute("href")).toBe(url(p.id));
  expect(section(named.name)?.querySelector(".deploy-live")?.getAttribute("href")).toBe(url(named.id));
  const click = (selector: string) => section(named.name)!.querySelector<HTMLElement>(selector)!.click();
  click(".deploy-live");
  expect(call).toHaveBeenCalledWith("site_preview_open", { id: named.id });
  pick(section(named.name)!, "permissioned");
  const deployButton = () => section(named.name)?.querySelector<HTMLButtonElement>(".deploy-site");
  await vi.waitFor(() => expect(deployButton()?.disabled).toBe(false));
  expect(call).toHaveBeenCalledWith("site_access_set", { id: named.id, access: "permissioned" });
  for (const [selector, command] of [[".deploy-roll-back", "site_roll_back"], [".deploy-site", "site_deploy"], [".deploy-take-down", "site_take_down"]]) {
    click(selector);
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith(command, { id: named.id }));
    await vi.waitFor(() => expect(deployButton()?.disabled).toBe(command === "site_take_down" ? undefined : false));
  }
  expect(section(named.name)).toBeNull();
  expect(section("Preview")?.querySelector(".deploy-live")?.getAttribute("href")).toBe(url(p.id));
});

it("keeps the picked name and folder after a refusal and shows the product after a successful retry", async () => {
  const p = { id: "new-product", name: "Yoke", folder: "/code/yoke" } as Project;
  const named = { id: `${p.id}.abcdef0123456789`, name: "Metrics" };
  let deployed = false;
  vi.mocked(open).mockResolvedValue("/code/yoke/dashboard");
  vi.mocked(call).mockImplementation(async (cmd: string, args?) => {
    if (cmd === "site_deploy") {
      if (!deployed) throw { kind: "invalid", message: "Pick a different product name." };
      return { at: 2, project: named.id, action: "deploy", ok: true, url: "https://named.example.test" };
    }
    return {
      local: true, site: "dist", live: args?.id === named.id ? "https://named.example.test" : null,
      pack: { state: "none", price_credits: 5, paid_until: null }, products: deployed ? [named] : [],
    };
  });
  const changed: string[] = [];
  onTestFinished(onPreviewChange((id) => changed.push(id)));
  const go = () => sitePreview(p)?.querySelector<HTMLButtonElement>(".deploy-add-product");
  const form = () => sitePreview(p)?.querySelector<HTMLFormElement>(".deploy-product-form");
  await vi.waitFor(() => expect(go()).toBeTruthy());
  go()!.click();
  expect(form()?.textContent).toContain("New previews are Permissioned. Costs 5 credits");
  const name = form()!.querySelector("input")!;
  name.value = named.name;
  name.dispatchEvent(new Event("input"));
  form()!.querySelector<HTMLButtonElement>('[aria-label="Choose folder"]')!.click();
  await vi.waitFor(() => expect(form()?.textContent).toContain("dashboard"));
  expect(open).toHaveBeenCalledWith({ directory: true, defaultPath: p.folder, title: "Choose a product folder" });
  form()!.dispatchEvent(new Event("submit", { cancelable: true }));
  await vi.waitFor(() => expect(form()?.querySelector('[role="alert"]')?.textContent).toBe("Pick a different product name."));
  expect(call).toHaveBeenCalledWith("site_deploy", { id: p.id, product: { name: named.name, folder: `${p.folder}/dashboard` } });
  expect(form()?.querySelector("input")?.value).toBe(named.name);
  expect(form()?.textContent).toContain("dashboard");
  deployed = true;
  form()!.dispatchEvent(new Event("submit", { cancelable: true }));
  await vi.waitFor(() => expect(sitePreview(p)?.querySelector('section[aria-label="Metrics"] .deploy-live')?.getAttribute("href")).toBe("https://named.example.test"));
  expect(form()).toBeNull();
  expect(changed, "told after the refused try and the one that published").toEqual([p.id, p.id]);
});

it.each([["down", false], ["down", true], ["paused", false], ["paused", true]] as const)("stops calling a preview %s once it is deployed again (read after it fails: %s)", async (state, fails) => {
  const p = { id: `site-${state}-${fails}` } as Project;
  const url = "https://ydp-6.yoke-is.workers.dev";
  let deployed = false;
  vi.mocked(call).mockImplementation(async (cmd: string) => {
    if (cmd === "site_deploy") { deployed = true; return { at: 1, project: p.id, action: "deploy", ok: true, url }; }
    if (deployed && fails) throw new Error("offline");
    return { local: true, site: "dist", live: url, access: deployed ? "permissioned" : null, pack: { state: deployed ? "live" : state, paid_until: null, price_credits: 5 } };
  });
  sitePreview(p);
  await vi.waitFor(() => expect(sitePreview(p)?.textContent).toContain(state === "down" ? "This preview is down." : "Preview paused."));
  sitePreview(p)!.querySelector<HTMLButtonElement>(".deploy-site")!.click();
  await vi.waitFor(() => expect(sitePreview(p)!.textContent).toContain(fails ? "Preview access couldn't be read." : "Permissioned: only signed-in project members"));
  expect(sitePreview(p)!.textContent).not.toMatch(/is down|paused/i);
});

it("shows the Deploy pack's price before the first deploy, and why a preview is paused", () => {
  const pack = { state: "none" as const, paid_until: null, price_credits: 5 };
  const fresh = previewSection({ ...idle, value: { local: true, site: "dist", live: null, pack } }, vi.fn(), vi.fn())!;
  expect(fresh.querySelector(".deploy-pack")!.textContent).toBe("Costs 5 credits for each 30 days it's up.");
  expect(fresh.querySelector(".deploy-pack")!.nextElementSibling).not.toBeNull();
  const paused = previewSection({ ...idle, value: { local: true, site: "dist", live: "https://ydp-1.yoke-is.workers.dev", pack: { ...pack, state: "paused" } } }, vi.fn(), vi.fn())!;
  expect(paused.querySelector(".deploy-pack.paused")!.textContent).toContain("Paused: there weren't enough Yoke credits");
  expect(paused.textContent).toContain("Preview paused.");
  expect(paused.textContent).not.toContain("Live at");
  // Paused by the relay's word even when this Mac's log has no live preview: the lines agree.
  const pausedHere = previewSection({ ...idle, value: { local: true, site: "dist", live: null, pack: { ...pack, state: "paused" } } }, vi.fn(), vi.fn())!;
  expect(pausedHere.textContent).toContain("Preview paused.");
  expect(pausedHere.textContent).not.toContain("Publishes dist/");
  expect(paused.querySelector<HTMLButtonElement>(".deploy-site")!.disabled).toBe(false);
  expect(previewSection({ ...idle, value: { local: true, site: null, live: null, pack } }, vi.fn(), vi.fn())!.querySelector(".deploy-pack")).toBeNull();
});
it("doesn't offer Roll back while the preview is paused: it would put the unpaid site back up", () => {
  const value = { local: true, site: "dist", live: "https://ydp-1.yoke-is.workers.dev", can_roll_back: true };
  const pack = { paid_until: null, price_credits: 5 };
  const paused = previewSection({ ...idle, value: { ...value, pack: { ...pack, state: "paused" as const } } }, vi.fn(), vi.fn(), null, vi.fn())!;
  expect(paused.querySelector(".deploy-roll-back")).toBeNull();
  expect(paused.querySelector(".deploy-site")).not.toBeNull();
  const live = previewSection({ ...idle, value: { ...value, pack: { ...pack, state: "live" as const } } }, vi.fn(), vi.fn(), null, vi.fn())!;
  expect(live.querySelector(".deploy-roll-back")!.textContent).toBe("Roll back");
});
it("offers Roll back only with an earlier upload live, and Undo roll back right after one", () => {
  const live = { local: true, site: "dist", live: "https://ydp-1.yoke-is.workers.dev" };
  expect(previewSection({ ...idle, value: { ...live, can_roll_back: false } }, vi.fn(), vi.fn(), null, vi.fn())!.querySelector(".deploy-roll-back")).toBeNull();
  expect(previewSection({ ...idle, value: { ...live, live: null, can_roll_back: true } }, vi.fn(), vi.fn(), null, vi.fn())!.querySelector(".deploy-roll-back")).toBeNull();
  const back = vi.fn();
  const view = previewSection({ ...idle, value: { ...live, can_roll_back: true } }, vi.fn(), vi.fn(), null, back)!;
  const btn = view.querySelector<HTMLButtonElement>(".deploy-roll-back")!;
  expect(btn.textContent).toBe("Roll back");
  btn.click();
  expect(back).toHaveBeenCalledTimes(1);
  const after = previewSection({ ...idle, value: { ...live, can_roll_back: true, history: [{ at: 2, project: "p", action: "roll_back", ok: true, url: live.live }] } }, vi.fn(), vi.fn(), null, vi.fn())!;
  expect(after.querySelector(".deploy-roll-back")!.textContent).toBe("Undo roll back");
  expect(previewSection({ ...idle, busy: "rolling_back", value: { ...live, can_roll_back: true } }, vi.fn(), vi.fn(), null, vi.fn())!.querySelector<HTMLButtonElement>(".deploy-roll-back")!.disabled).toBe(true);
});
it("lists the project's deploys newest first, with who, which commit, when and where", () => {
  const at = Date.now() / 1000;
  const view = previewSection({ ...idle, value: { local: true, site: "dist", live: "https://ydp-1.yoke-is.workers.dev", history: [
    { at, project: "p", action: "deploy", ok: true, url: "https://ydp-1.yoke-is.workers.dev", by: "Ada", commit: "3f2a9c4" },
    { at: at - 7200, project: "p", action: "take_down", ok: true },
  ] } }, vi.fn(), vi.fn())!;
  expect([...view.querySelectorAll(".deploy-history li")].map(li => li.textContent)).toEqual([
    "Deployed 3f2a9c4 · Ada · just now · ydp-1.yoke-is.workers.dev",
    "Taken down · 2 h ago",
  ]);
  expect(previewSection({ ...idle, value: { local: true, site: "dist", live: null } }, vi.fn(), vi.fn())!.querySelector(".deploy-history")).toBeNull();
});
it("rolls back through the relay, keeps the address, and reads the new history", async () => {
  const p = { id: "site-back" } as Project;
  const url = "https://ydp-5.yoke-is.workers.dev";
  let rolled = false;
  vi.mocked(call).mockImplementation(async (cmd: string) => {
    if (cmd === "site_roll_back") { rolled = true; return { at: 3, project: "site-back", action: "roll_back", ok: true, url, undo: "roll back again" }; }
    return { local: true, site: "dist", live: url, can_roll_back: true, history: rolled
      ? [{ at: 3, project: "site-back", action: "roll_back", ok: true, url }, { at: 2, project: "site-back", action: "deploy", ok: true, url }]
      : [{ at: 2, project: "site-back", action: "deploy", ok: true, url }] };
  });
  sitePreview(p);
  await vi.waitFor(() => expect(sitePreview(p)?.querySelector(".deploy-roll-back")?.textContent).toBe("Roll back"));
  sitePreview(p)!.querySelector<HTMLButtonElement>(".deploy-roll-back")!.click();
  await vi.waitFor(() => expect(sitePreview(p)!.querySelector(".deploy-roll-back")?.textContent).toBe("Undo roll back"));
  expect(call).toHaveBeenCalledWith("site_roll_back", { id: "site-back" });
  expect(sitePreview(p)!.querySelector(".deploy-live")?.textContent).toBe("ydp-5.yoke-is.workers.dev");
  expect(sitePreview(p)!.querySelectorAll(".deploy-history li")).toHaveLength(2);
  vi.mocked(call).mockResolvedValue({ at: 4, project: "site-back", action: "roll_back", ok: false, reason: "There's no earlier upload to roll back to." });
  sitePreview(p)!.querySelector<HTMLButtonElement>(".deploy-roll-back")!.click();
  await vi.waitFor(() => expect(sitePreview(p)!.querySelector("[role=alert]")?.textContent).toBe("There's no earlier upload to roll back to."));
  expect(sitePreview(p)!.querySelector(".deploy-live")?.textContent, "a refused rollback leaves the preview as it was").toBe("ydp-5.yoke-is.workers.dev");
});
const sha = "0123456789abcdef0123456789abcdef01234567";
const checks = (c: Partial<HeadChecks>): HeadChecks => ({ sha, state: "passing", failing: [], pending: [], ...c });
it("warns next to Deploy when the head's checks are failing, and still lets it deploy", () => {
  const deploy = vi.fn();
  const view = previewSection({ ...idle, value: { local: true, site: "dist", live: null } }, deploy, vi.fn(), checks({ state: "failing", failing: ["test", "build"], pending: ["lint"] }))!;
  const note = view.querySelector(".deploy-checks")!;
  expect(note.textContent).toBe("Checks on 0123456 are failing: test, build. Still running: lint.");
  expect(note.nextElementSibling!.querySelector(".deploy-site")).not.toBeNull();
  const btn = view.querySelector<HTMLButtonElement>(".deploy-site")!;
  expect(btn.disabled).toBe(false);
  btn.click();
  expect(deploy).toHaveBeenCalledTimes(1);
});
it("says pending checks are running, not failing, and says when no checks ran", () => {
  expect(checksNotice(checks({ state: "pending", pending: ["build"] }))).toBe("Checks on 0123456 are still running: build.");
  expect(checksNotice(checks({ state: "none" }))).toBe("No checks ran on this commit (0123456).");
  expect(checksNotice(checks({ state: "unknown" }))).toBe("Couldn't read GitHub checks for 0123456.");
  expect(checksNotice(checks({ state: "passing" }))).toBeNull();
});
it("shows no checks line when they pass, before they load, or when there's no site to deploy", () => {
  const site = { local: true, site: "dist", live: null };
  expect(previewSection({ ...idle, value: site }, vi.fn(), vi.fn(), checks({}))!.querySelector(".deploy-checks")).toBeNull();
  expect(previewSection({ ...idle, value: site }, vi.fn(), vi.fn())!.querySelector(".deploy-checks")).toBeNull();
  expect(previewSection({ ...idle, value: { ...site, site: null } }, vi.fn(), vi.fn(), checks({ state: "failing", failing: ["t"] }))!.querySelector(".deploy-checks")).toBeNull();
});

it("shows a preview the relay has up but this Mac never logged, and takes it down", async () => {
  const p = { id: "interrupted", name: "Yoke" } as Project;
  const lost = { id: `${p.id}.0123456789abcdef`, url: "https://ydp-lost.example.test", state: "live" as const, paid_until: Date.UTC(2027, 0, 9), price_credits: 5 };
  let hosted = [lost], refusals = 2;
  vi.mocked(call).mockImplementation(async (cmd: string, args?) => {
    if (cmd === "site_deploy_state") return { local: true, site: "dist", live: null, products: [], unlisted: hosted };
    if (cmd === "site_take_down") {
      if (refusals === 2) { refusals--; return { at: 2, project: String(args?.id), action: "take_down", ok: false, reason: "The relay couldn't take it down." }; }
      if (refusals === 1) { refusals--; throw { kind: "invalid", message: "This preview is on this Mac's list now. Refresh to see it." }; }
      hosted = [];
      return { at: 3, project: String(args?.id), action: "take_down", ok: true };
    }
    return null;
  });
  const changed: string[] = [];
  onTestFinished(onPreviewChange((id) => changed.push(id)));
  const section = () => sitePreview(p)?.querySelector<HTMLElement>(".deploy-unlisted");
  await vi.waitFor(() => expect(section()).toBeTruthy());
  expect(section()!.getAttribute("aria-label")).toBe("Product missing from this Mac: ydp-lost.example.test");
  expect(section()!.textContent).toContain("To keep it, add a product with its old name.");
  expect(section()!.querySelector(".deploy-pack")!.textContent).toMatch(/^Paid through .+, then 5 credits for each 30 days\.$/);
  section()!.querySelector<HTMLElement>(".deploy-live")!.click();
  expect(call).toHaveBeenCalledWith("open_url", { url: lost.url });
  for (const alert of ["The relay couldn't take it down.", "This preview is on this Mac's list now. Refresh to see it."]) {
    await vi.waitFor(() => expect(section()?.querySelector<HTMLButtonElement>(".deploy-take-down")?.disabled).toBe(false));
    section()!.querySelector<HTMLButtonElement>(".deploy-take-down")!.click();
    await vi.waitFor(() => expect(section()?.querySelector('[role="alert"]')?.textContent).toBe(alert));
  }
  section()!.querySelector<HTMLButtonElement>(".deploy-take-down")!.click();
  await vi.waitFor(() => expect(section()).toBeNull());
  expect(call).toHaveBeenCalledWith("site_take_down", { id: lost.id, unlisted: true });
  expect(changed, "told after each try").toEqual([lost.id, lost.id, lost.id]);
});

it("tells the owner how to keep their project's own preview when it went missing", () => {
  const view = unlistedSection("p1", { id: "p1", url: null, state: "paused", paid_until: null, price_credits: 5 }, undefined, vi.fn());
  expect(view.getAttribute("aria-label")).toBe("Preview missing from this Mac");
  expect(view.textContent).toContain("Deploy preview above to keep it.");
  expect(view.querySelector(".deploy-live")).toBeNull();
  expect(view.querySelector(".deploy-pack.paused")).toBeTruthy();
  const button = (removal?: { busy: boolean }, waiting?: boolean) => unlistedSection("p1", { id: "p1", url: null, state: "live", paid_until: null, price_credits: 5 }, removal, vi.fn(), waiting).querySelector<HTMLButtonElement>(".deploy-take-down")!;
  expect(button({ busy: true }).disabled).toBe(true);
  expect(button(undefined, true).disabled, "while the project deploys").toBe(true);
  expect(button().disabled).toBe(false);
});

it("shows a deploy made from an epic's panel once the tab is drawn again", async () => {
  const p = { id: "epic-deployed", name: "Yoke", folder: "/code/yoke" } as Project;
  const url = "https://ydp-epic.example.test";
  let live = false;
  vi.mocked(call).mockImplementation(async () => ({ local: true, site: "dist", live: live ? url : null, access: "permissioned", pack: { state: live ? "live" : "none", price_credits: 5, paid_until: null } }));
  await vi.waitFor(() => expect(sitePreview(p)?.querySelector(".deploy-site")?.textContent).toBe("Deploy preview"));
  live = true;
  noteDeployed(p.id);
  await vi.waitFor(() => expect(sitePreview(p)?.querySelector(".deploy-live")?.getAttribute("href")).toBe(url));
  expect(sitePreview(p)?.querySelector(".deploy-site")?.textContent).toBe("Deploy again");
});

it("shows an outside deploy even when the tab's read was already on its way", async () => {
  const p = { id: "epic-deployed-mid-read", name: "Yoke", folder: "/code/yoke" } as Project;
  const url = "https://ydp-epic-mid.example.test";
  const before = { local: true, site: "dist", live: null, access: "permissioned", pack: { state: "none", price_credits: 5, paid_until: null } };
  let first!: (v: unknown) => void;
  let reads = 0;
  vi.mocked(call).mockImplementation(async () => {
    reads += 1;
    if (reads === 1) return before;
    if (reads === 2) return new Promise((resolve) => { first = resolve; });
    return { ...before, live: url, pack: { state: "live", price_credits: 5, paid_until: null } };
  });
  await vi.waitFor(() => expect(sitePreview(p)?.querySelector(".deploy-site")?.textContent).toBe("Deploy preview"));
  // Refresh starts a read that answers only after the deploy below.
  reloadPreview(p);
  await vi.waitFor(() => expect(reads).toBe(2));
  noteDeployed(p.id);
  await vi.waitFor(() => expect(reads).toBe(3));
  first(before);
  await vi.waitFor(() => expect(sitePreview(p)?.querySelector(".deploy-live")?.getAttribute("href")).toBe(url));
});

it("says what a picked product folder deploys, a Worker's build included, and only for the folder picked last", async () => {
  const p = { id: "worker-product", name: "Yoke", folder: "/code/yoke" } as Project;
  const answers = new Map<string, (v: unknown) => void>();
  vi.mocked(call).mockImplementation((cmd: string, args?) => {
    if (cmd === "site_product_plan") return new Promise(resolve => answers.set(String(args?.folder), resolve));
    return Promise.resolve({ local: true, site: "dist", live: null, pack: { state: "none", price_credits: 5, paid_until: null }, products: [] });
  });
  const form = () => sitePreview(p)?.querySelector<HTMLFormElement>(".deploy-product-form");
  const choose = async (folder: string) => {
    vi.mocked(open).mockResolvedValueOnce(folder);
    form()!.querySelector<HTMLButtonElement>('[aria-label="Choose folder"]')!.click();
    await vi.waitFor(() => expect(answers.has(folder)).toBe(true));
  };
  await vi.waitFor(() => expect(sitePreview(p)?.querySelector(".deploy-add-product")).toBeTruthy());
  sitePreview(p)!.querySelector<HTMLButtonElement>(".deploy-add-product")!.click();
  await choose("/code/yoke/apps/web");
  // Not read yet: nothing is claimed about what goes.
  expect(form()!.textContent).toContain("New previews are Permissioned. Costs 5 credits");
  expect(form()!.textContent).not.toContain("Publishes");
  await choose("/code/yoke/apps/api");
  answers.get("/code/yoke/apps/web")!({ site: "apps/web", worker: null, refused: null, without_worker: null });
  await Promise.resolve();
  expect(form()!.textContent).not.toContain("Publishes apps/web/");
  answers.get("/code/yoke/apps/api")!({ site: "apps/api/public", worker: "wrangler.toml", refused: null, without_worker: null });
  await vi.waitFor(() => expect(form()!.textContent).toContain("Builds the Worker in wrangler.toml with the project's own wrangler, then publishes it with apps/api/public/. New previews are Permissioned. Costs 5 credits"));
  expect(call).toHaveBeenCalledWith("site_product_plan", { id: p.id, folder: "/code/yoke/apps/api" });
  vi.mocked(call).mockImplementation((cmd: string) => cmd === "site_product_plan"
    ? Promise.reject({ kind: "invalid", message: "Yoke never publishes from a folder called secrets. Pick another." })
    : Promise.resolve({ local: true, site: "dist", live: null, products: [] }));
  vi.mocked(open).mockResolvedValueOnce("/code/yoke/secrets");
  form()!.querySelector<HTMLButtonElement>('[aria-label="Choose folder"]')!.click();
  await vi.waitFor(() => expect(form()!.textContent).toContain("Yoke never publishes from a folder called secrets. Pick another."));
  expect(form()!.textContent).not.toContain("Builds the Worker");
  // Picking the same folder again reads it again: after a Resume, a sign-in or a build.
  vi.mocked(call).mockImplementation((cmd: string) => cmd === "site_product_plan"
    ? Promise.reject({ kind: "stopped", message: "Everything is stopped. Resume to check what a folder deploys." })
    : Promise.resolve({ local: true, site: "dist", live: null, products: [] }));
  vi.mocked(open).mockResolvedValueOnce("/code/yoke/apps/api");
  form()!.querySelector<HTMLButtonElement>('[aria-label="Choose folder"]')!.click();
  await vi.waitFor(() => expect(form()!.textContent).toContain("Everything is stopped. Resume to check what a folder deploys."));
  const plan = (answer: () => Promise<unknown>) => vi.mocked(call).mockImplementation((cmd: string) => cmd === "site_product_plan"
    ? answer() : Promise.resolve({ local: true, site: "dist", live: null, products: [] }));
  plan(() => Promise.resolve({ site: "apps/api/public", worker: "wrangler.toml", refused: null, without_worker: null }));
  vi.mocked(open).mockResolvedValueOnce("/code/yoke/apps/api");
  form()!.querySelector<HTMLButtonElement>('[aria-label="Choose folder"]')!.click();
  await vi.waitFor(() => expect(form()!.textContent).toContain("Builds the Worker in wrangler.toml"));
  await vi.waitFor(() => expect(form()!.querySelector<HTMLButtonElement>('[aria-label="Choose folder"]')!.disabled).toBe(false));
  // Refresh reads the picked folder again too.
  plan(() => Promise.reject({ kind: "stopped", message: "Everything is stopped. Resume to check what a folder deploys." }));
  reloadPreview(p);
  await vi.waitFor(() => expect(form()!.textContent).toContain("Everything is stopped. Resume to check what a folder deploys."));
  let answer: (v: unknown) => void = () => {};
  plan(() => new Promise(resolve => { answer = resolve; }));
  reloadPreview(p);
  // Until the answer comes, the line read before stays.
  expect(form()!.textContent).toContain("Everything is stopped. Resume to check what a folder deploys.");
  answer({ site: "apps/api/public", worker: "wrangler.toml", refused: null, without_worker: null });
  await vi.waitFor(() => expect(form()!.textContent).toContain("Builds the Worker in wrangler.toml"));
  // Two reads of one folder: the earlier answer, arriving last, doesn't replace the later one.
  const held: ((v: unknown) => void)[] = [];
  vi.mocked(call).mockImplementation((cmd: string) => cmd === "site_product_plan"
    ? new Promise(resolve => held.push(resolve))
    : Promise.resolve({ local: true, site: "dist", live: null, products: [] }));
  for (const n of [1, 2]) {
    vi.mocked(open).mockResolvedValueOnce("/code/yoke/apps/web");
    form()!.querySelector<HTMLButtonElement>('[aria-label="Choose folder"]')!.click();
    await vi.waitFor(() => expect(held).toHaveLength(n));
  }
  held[1]({ site: "apps/web", worker: null, refused: null, without_worker: null });
  await vi.waitFor(() => expect(form()!.textContent).toContain("Publishes apps/web/."));
  held[0]({ site: null, worker: null, refused: "No site here.", without_worker: null });
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(form()!.textContent).toContain("Publishes apps/web/.");
});
