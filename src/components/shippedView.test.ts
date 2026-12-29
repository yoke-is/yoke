// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
import type { Product } from "./shippedLogic";
const app = vi.hoisted(() => ({ setView: vi.fn(), render: vi.fn(), call: vi.fn() }));
vi.mock("../app", () => app);
const { shippedView } = await import("./shippedView");
const { keepingFocus } = await import("../dom");
const { canGo, stateLabel } = await import("./shippedLogic");
const { sitePreview } = await import("./sitePreview");

const now = Date.now() / 1000;
const product = (o: Partial<Product> = {}): Product => ({
  id: o.project ?? "p1", project: "p1", name: "Metrics dashboard", url: "https://ydp-p1.yoke-is.workers.dev", visibility: "public", can_switch: true,
  state: "live", description: "Signups at a glance.", built_by: "Wren Ito", deployed_at: now - 7200, ...o,
});
let n = 0;
const project = () => ({ id: `proj${++n}`, name: "P" }) as never;
const flush = () => new Promise((r) => setTimeout(r, 0));

/** Put `view()` in the page the way main.ts's render does: inside keepingFocus, which hands focus
 *  to the redrawn control. `after` changes the drawn page before focus is put back. */
function drawn(view: () => HTMLElement, after?: () => void): HTMLElement {
  let m!: HTMLElement;
  keepingFocus(() => { m = view(); document.body.replaceChildren(m); after?.(); });
  return m;
}

/** Render the view the way main.ts does: in the page, and again after each render(). */
async function shown(p: unknown, products: Product[] | Error) {
  app.call.mockImplementation(async (cmd: string) => {
    if (cmd === "products") { if (products instanceof Error) throw products; return products; }
    if (cmd === "product_thumbnail") return "data:image/png;base64,AAAA";
    if (cmd === "product_links") return [];
    return null;
  });
  const draw = () => drawn(() => shippedView(p as never));
  app.render.mockImplementation(draw);
  const first = draw();
  await flush(); await flush();
  return { first, main: document.body.firstElementChild as HTMLElement, draw };
}

beforeEach(() => { vi.clearAllMocks(); document.body.replaceChildren(); });

it("shows a tile as loading until the relay's answer comes, then the project's products", async () => {
  const p = project();
  const { first, main } = await shown(p, [product()]);
  expect(first.querySelector(".shipped-tile.loading")!.textContent).toBe("Checking…");
  expect(app.call).toHaveBeenCalledWith("products", { project: (p as { id: string }).id });
  const tile = main.querySelector(".shipped-tile")!;
  expect(tile.querySelector("strong")!.textContent).toBe("Metrics dashboard");
  expect(tile.querySelector(".shipped-desc")!.textContent).toBe("Signups at a glance.");
  expect(tile.querySelector(".shipped-state")!.textContent).toBe("Live");
  expect(tile.textContent).toContain("Deployed 2 h ago");
  expect(tile.querySelector(".shipped-by")!.textContent).toBe("WIWren Ito");
  expect(tile.querySelector<HTMLImageElement>("img.shipped-thumb")!.src).toBe("data:image/png;base64,AAAA");
});

it("spells who built a product as they do, on its picture too", async () => {
  const { main } = await shown(project(), [product({ built_by: "drodio" })]);
  const by = main.querySelector<HTMLElement>(".shipped-by")!;
  const face = by.querySelector<HTMLElement>(".member-avatar")!;
  expect([by.lastChild!.textContent, face.title, face.getAttribute("aria-label")]).toEqual(["DROdio", "DROdio", "DROdio"]);
});

/** The switch in `place` as drawn: each side's name, whether it's pressed, and whether it's off. */
const sides = (place: string) => [...document.querySelectorAll<HTMLButtonElement>(`${place} .shipped-visibility button`)]
  .map((b) => `${b.textContent}${b.getAttribute("aria-pressed") === "true" ? " pressed" : ""}${b.disabled ? " off" : ""}`);
const press = (place: string, label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>(`${place} button`)].find((b) => b.textContent === label)!.click();
const accessSet = () => app.call.mock.calls.filter(([cmd]) => cmd === "site_access_set").map(([, a]) => a);

it("shows who can open a product as the relay answers, and what can't be switched now", async () => {
  const cases: [Partial<Product>, string[], string, string][] = [
    [{ visibility: "private" }, ["Private pressed", "Public"], "Signed-in project members", ""],
    [{ visibility: "private", admins_only: true }, ["Private pressed", "Public"], "The project's owner and signed-in Admins", ""],
    [{ visibility: "public" }, ["Private", "Public pressed"], "Anyone with the link", ""],
    // Deployed before previews had a sign-in gate: it is public until it's deployed again.
    [{ visibility: "public", can_switch: false }, ["Private off", "Public pressed off"], "Anyone with the link", "Deploy again to change this"],
    [{ visibility: "private", can_switch: false, state: "paused" }, ["Private pressed off", "Public off"], "No one while it's paused", "Deploy again to change this"],
    [{ visibility: null, can_switch: false, state: "unknown" }, ["Private off", "Public off"], "Couldn't be read", ""],
    [{ visibility: null, can_switch: false, state: "down" }, ["Private off", "Public off"], "No one while it's down", ""],
  ];
  for (const [is, buttons, access, hint] of cases) {
    const { main } = await shown(project(), [product(is)]);
    expect(sides(".shipped-tile")).toEqual(buttons);
    main.querySelector<HTMLButtonElement>(".shipped-open")!.click();
    await flush();
    expect(sides(".side-panel")).toEqual(buttons);
    expect(document.querySelector(".shipped-access")!.textContent).toBe(access);
    expect(document.querySelector(".shipped-hint")?.textContent ?? "").toBe(hint);
    document.querySelector<HTMLButtonElement>(".side-panel-close")!.click();
  }
});

it("asks before a product goes public, where it was pressed, and Cancel changes nothing", async () => {
  const { main } = await shown(project(), [product({ visibility: "private" })]);
  main.querySelector<HTMLButtonElement>(".shipped-open")!.click();
  for (const [place, other] of [[".shipped-tile", ".side-panel"], [".side-panel", ".shipped-tile"]]) {
    const pub = [...document.querySelectorAll<HTMLButtonElement>(`${place} .shipped-visibility button`)].at(-1)!;
    pub.focus();
    pub.click();
    expect(document.querySelector(`${place} .ask-public`)!.textContent).toContain("Once public, anyone with the link can open it.");
    expect(document.querySelector(`${other} .ask-public`)).toBeNull();
    expect(document.activeElement!.textContent).toBe("Cancel");
    press(place, "Cancel");
    expect(document.querySelector(".ask-public")).toBeNull();
    expect(sides(place)).toEqual(["Private pressed", "Public"]);
    expect(document.activeElement!.textContent).toBe("Public");
  }
  expect(accessSet()).toEqual([]);
});

it("saves a change and shows the relay's answer, asking nothing to go private", async () => {
  const pr = product({ project: "flip", visibility: "private" });
  await shown(project(), [pr]);
  press(".shipped-tile", "Public");
  const yes = [...document.querySelectorAll<HTMLButtonElement>(".shipped-tile button")].find((b) => b.textContent === "Make public")!;
  yes.focus();
  yes.click();
  expect(sides(".shipped-tile")).toEqual(["Private off", "Public off"]);
  expect(document.activeElement).toBe(document.querySelector(".shipped-open"));
  pr.visibility = "public";
  await flush(); await flush();
  expect(sides(".shipped-tile")).toEqual(["Private", "Public pressed"]);
  press(".shipped-tile", "Public");
  expect(document.querySelector(".ask-public")).toBeNull();
  press(".shipped-tile", "Private");
  pr.visibility = "private";
  await flush(); await flush();
  expect(sides(".shipped-tile")).toEqual(["Private pressed", "Public"]);
  expect(accessSet()).toEqual([{ id: "flip", access: "public" }, { id: "flip", access: "permissioned" }]);
});

it("says when a change failed, and keeps showing who can really open it", async () => {
  for (const [error, words] of [
    [{ kind: "failed", message: "relay HTTP 502" }, "Couldn't finish changing who can open Metrics dashboard. Check the setting before retrying."],
    [{ kind: "stopped", message: "Everything is stopped. Resume first." }, "Everything is stopped. Resume first."],
  ] as const) {
    const pr = product({ visibility: "public" });
    await shown(project(), [pr]);
    const answer = app.call.getMockImplementation()!;
    app.call.mockImplementation(async (cmd: string) => { if (cmd === "site_access_set") throw error; return answer(cmd); });
    press(".shipped-tile", "Private");
    await flush(); await flush(); await flush();
    expect(document.querySelector("[role=alert]")!.textContent).toBe(words);
    expect(sides(".shipped-tile")).toEqual(["Private", "Public pressed"]);
  }
});

it("keeps the Deploy tab's copy true after a change on Shipped, and unread when the change failed", async () => {
  const p = project();
  const id = (p as { id: string }).id;
  await shown(p, [product({ project: id, visibility: "private" })]);
  const answer = app.call.getMockImplementation()!;
  let refuse: unknown;
  app.call.mockImplementation(async (cmd: string) => {
    if (cmd === "site_deploy_state") return { local: true, site: "dist", live: "https://ydp-p1.yoke-is.workers.dev", access: "permissioned" };
    if (cmd === "site_access_set" && refuse) throw refuse;
    return answer(cmd);
  });
  sitePreview(p);
  await flush();
  expect(sitePreview(p)!.textContent).toContain("only signed-in project members");
  press(".shipped-tile", "Public");
  press(".shipped-tile", "Make public");
  await flush(); await flush();
  expect(sitePreview(p)!.textContent).toContain("Public: anyone with the address can open it.");
  for (const [why, says] of [
    [{ kind: "stopped", message: "Everything is stopped. Resume first." }, "Public: anyone with the address can open it."],
    [new Error("offline"), "Preview access couldn't be read."],
  ] as const) {
    refuse = why;
    press(".shipped-tile", "Public");
    press(".shipped-tile", "Make public");
    await flush(); await flush();
    expect(sitePreview(p)!.textContent).toContain(says);
  }
});

/** A relay that answers with the setting as it was when asked, and holds each `slow` answer until
 *  it's let go. A change lands when its answer is let go. */
function slowRelay(id: string) {
  const relay = { access: "permissioned", slow: "", held: [] as (() => void)[] };
  app.call.mockImplementation((cmd: string, args?: { access: string }) => new Promise((resolve) => {
    const answer = cmd === "products" ? [product({ project: id, visibility: relay.access === "public" ? "public" : "private" })]
      : cmd === "site_deploy_state" ? { local: true, site: "dist", live: "https://ydp-p1.yoke-is.workers.dev", access: relay.access }
        : cmd === "site_deploy" ? { at: 1, project: id, action: "deploy", ok: true, url: "https://ydp-p1.yoke-is.workers.dev" } : null;
    const go = () => { if (cmd === "site_access_set") relay.access = args!.access; resolve(answer); };
    if (cmd === relay.slow) relay.held.push(go); else go();
  }));
  return relay;
}

it.each([
  ["Shipped opened while the Deploy tab's change was on its way", "site_access_set"],
  ["a change on the Deploy tab while Shipped was still reading", "products"],
  ["a change on the Deploy tab while its read after a deploy was on its way", "site_deploy_state"],
])("never calls a public page private: %s", async (_, slow) => {
  const p = project();
  const relay = slowRelay((p as { id: string }).id);
  const settle = async () => { for (let i = 0; i < 4; i++) await flush(); };
  /** Put a view on screen, where every render draws it again, and let what isn't held arrive. */
  const open = async (view: () => HTMLElement | null) => {
    app.render.mockImplementation(() => drawn(() => view() ?? document.createElement("main")));
    app.render();
    await settle();
  };
  const deployTab = () => sitePreview(p);
  const shipped = () => shippedView(p);
  await open(deployTab);
  relay.slow = slow;
  if (slow === "products") { await open(shipped); await open(deployTab); }
  if (slow === "site_deploy_state") { press(".deploy-preview", "Deploy again"); await settle(); }
  const select = document.querySelector<HTMLSelectElement>(".deploy-preview select")!;
  select.value = "public";
  select.dispatchEvent(new Event("change"));
  press(".deploy-preview", "Make public");
  await settle();
  await open(shipped);
  // The newest answer comes first, then the ones asked for before it.
  while (relay.held.length) { relay.held.pop()!(); await settle(); }
  expect(sides(".shipped-tile")).toEqual(["Private", "Public pressed"]);
  await open(deployTab);
  expect(document.body.textContent).toContain("Public: anyone with the address can open it.");
});

it("reads paused when a product is paused", async () => {
  const { main } = await shown(project(), [product({ state: "paused", can_switch: false })]);
  expect(main.querySelector(".shipped-state")!.textContent).toBe("Paused");
});

it("opens a private page as the host, whose bare address would ask for a sign-in", async () => {
  await shown(project(), [product({ project: "mine", visibility: "private" })]);
  document.querySelector<HTMLButtonElement>(".shipped-open")!.click();
  const answer = app.call.getMockImplementation()!;
  app.call.mockImplementation(async (cmd: string) => { if (cmd === "site_preview_open") throw new Error("signed out"); return answer(cmd); });
  document.querySelector<HTMLButtonElement>(".shipped-go")!.click();
  expect(app.call).toHaveBeenCalledWith("site_preview_open", { id: "mine" });
  expect(app.call).not.toHaveBeenCalledWith("open_url", expect.anything());
  await flush();
  expect(document.querySelector("[role=alert]")!.textContent).toBe("Couldn't open Metrics dashboard. Log in and try again.");
  app.call.mockImplementation(answer);
  document.querySelector<HTMLButtonElement>(".shipped-go")!.click();
  await flush();
  expect(document.querySelector("[role=alert]")).toBeNull();
  // A paused page has no gate left: its address shows why it's paused.
  const paused = product({ visibility: "private", state: "paused", can_switch: false });
  await shown(project(), [paused]);
  document.querySelector<HTMLButtonElement>(".shipped-open")!.click();
  document.querySelector<HTMLButtonElement>(".shipped-go")!.click();
  expect(app.call).toHaveBeenLastCalledWith("open_url", { url: paused.url });
});

it("opens a side panel whose Go to opens the address, and closes it", async () => {
  const { main } = await shown(project(), [product()]);
  main.querySelector<HTMLButtonElement>(".shipped-open")!.click();
  const panel = document.querySelector(".side-panel")!;
  expect(panel.querySelector("h3")!.textContent).toBe("Metrics dashboard");
  expect(panel.querySelector(".shipped-url")!.textContent).toBe("ydp-p1.yoke-is.workers.dev");
  const go = panel.querySelector<HTMLButtonElement>(".shipped-go")!;
  expect(go.disabled).toBe(false);
  go.click();
  expect(app.call).toHaveBeenCalledWith("open_url", { url: "https://ydp-p1.yoke-is.workers.dev" });
  panel.querySelector<HTMLButtonElement>(".side-panel-close")!.click();
  expect(document.querySelector(".side-panel")).toBeNull();
});

it("switches, opens and reads the picture of a named product by its preview id", async () => {
  const p = project() as { id: string };
  const id = `${p.id}.abcdef0123456789`;
  const base = product({ id: p.id, project: p.id, name: "Yoke" });
  const named = product({ id, project: p.id, name: "Dashboard", url: "https://dashboard.example.test", visibility: "private" });
  const screenshot = (preview: string) => `data:image/png;base64,${preview === id ? "BBBB" : "AAAA"}`;
  app.call.mockImplementation(async (cmd: string, args) => {
    if (cmd === "products") return [base, named];
    if (cmd === "product_thumbnail") return screenshot(args.id);
    if (cmd === "site_access_set" && args.id === id) named.visibility = "public";
    return null;
  });
  const draw = () => drawn(() => shippedView(p as never));
  app.render.mockImplementation(draw);
  draw(); await flush(); await flush();
  const tiles = [...document.querySelectorAll<HTMLButtonElement>(".shipped-open")];
  expect(tiles.map(tile => tile.querySelector("img")?.src)).toEqual([screenshot(p.id), screenshot(id)]);
  expect(app.call).toHaveBeenCalledWith("product_thumbnail", { id });
  tiles[1].click();
  expect(document.querySelector<HTMLImageElement>(".side-panel img")?.src).toBe(screenshot(id));
  press(".side-panel", "Go to");
  expect(app.call).toHaveBeenCalledWith("site_preview_open", { id });
  press(".side-panel", "Public");
  press(".side-panel", "Make public");
  expect(accessSet()).toEqual([{ id, access: "public" }]);
  await flush(); await flush();
  press(".side-panel", "Go to");
  expect(app.call).toHaveBeenLastCalledWith("open_url", { url: named.url });
});

it("points to Ship when nothing is shipped, and says so when the list can't be read", async () => {
  const { main } = await shown(project(), []);
  expect(main.textContent).toBe("Nothing shipped yet. Ship puts it out.");
  main.querySelector("button")!.click();
  expect(app.setView).toHaveBeenCalledWith("deploy");
  // Ship opens on the half that puts it out, not on its Board.
  expect(localStorage.getItem("yoke.ship")).toBe("deploys");
  const failed = await shown(project(), new Error("x"));
  expect(failed.main.querySelector("[role=alert]")!.textContent).toBe("Couldn't list what this project shipped.");
});

it("asks again each time the view is opened, not on every render", async () => {
  const p = project();
  const { draw } = await shown(p, [product()]);
  draw(); await flush();
  expect(app.call.mock.calls.filter(([c]) => c === "products")).toHaveLength(1);
  expect(sides(".shipped-tile")).toEqual(["Private", "Public pressed"]);
  document.body.replaceChildren();
  const again = draw();
  expect(again.querySelector(".shipped-state")!.textContent).toBe("Checking…");
  expect(sides(".shipped-tile")).toEqual(["Private off", "Public off"]);
  await flush(); await flush();
  expect(app.call.mock.calls.filter(([c]) => c === "products")).toHaveLength(2);
});

it("asks again for a screenshot that wasn't there, and a failed reload vouches for no state", async () => {
  const p = project();
  let shot: string | null = null;
  let fail = false;
  app.call.mockImplementation(async (cmd: string) => {
    if (cmd === "products") { if (fail) throw new Error("offline"); return [product({ project: "shot" })]; }
    if (cmd === "product_thumbnail") return shot;
    return null;
  });
  const draw = () => drawn(() => shippedView(p));
  app.render.mockImplementation(draw);
  draw(); await flush(); await flush();
  expect(document.querySelector("img.shipped-thumb")).toBeNull();
  shot = "data:image/png;base64,BBBB";
  fail = true;
  document.body.replaceChildren();
  draw(); await flush(); await flush();
  expect(document.querySelector<HTMLImageElement>("img.shipped-thumb")!.src).toBe("data:image/png;base64,BBBB");
  expect(document.querySelector("[role=alert]")!.textContent).toBe("Couldn't list what this project shipped.");
  expect(document.querySelector(".shipped-state")!.textContent).toBe("Status unknown");
  expect(sides(".shipped-tile")).toEqual(["Private off", "Public off"]);
});

it("words each state and never offers Go to for a page that's down", () => {
  expect(["live", "paused", "down", "unknown"].map((s) => stateLabel(s as Product["state"]))).toEqual([
    { text: "Live", tone: "plain" }, { text: "Paused", tone: "waiting" }, { text: "Down", tone: "idle" }, { text: "Status unknown", tone: "idle" }]);
  expect(canGo(product({ state: "down" }))).toBe(false);
  expect(canGo(product({ state: "unknown" }))).toBe(true);
});

it("moves focus into a product's panel when it opens, and back to its tile when Escape or the X closes it", async () => {
  const { closeSidePanel } = await import("./sidePanel");
  await shown(project(), [product(), product({ project: "p2", name: "Log viewer", url: "https://ydp-p2.yoke-is.workers.dev" })]);
  const tile = (name: string) => document.querySelector<HTMLButtonElement>(`.shipped-open[aria-label="${name} details"]`)!;
  tile("Log viewer").focus();
  tile("Log viewer").click();
  expect(document.activeElement).toBe(document.querySelector(".side-panel .side-panel-close"));
  expect(closeSidePanel()).toBe(true);
  expect(document.querySelector(".side-panel")).toBeNull();
  expect(document.activeElement).toBe(tile("Log viewer"));
  tile("Log viewer").click();
  document.querySelector<HTMLButtonElement>(".side-panel .side-panel-close")!.click();
  expect(document.activeElement).toBe(tile("Log viewer"));
  // Pressing the open tile again closes the panel and leaves focus on that tile.
  tile("Metrics dashboard").click();
  tile("Metrics dashboard").click();
  expect(document.querySelector(".side-panel")).toBeNull();
  expect(document.activeElement).toBe(tile("Metrics dashboard"));
});

it("keeps focus on a tile, and on the panel's X, when a screenshot arrives and redraws the view", async () => {
  const shots: ((v: string) => void)[] = [];
  const late = (n: string) => product({ project: n, name: n, url: `https://ydp-${n}.yoke-is.workers.dev` });
  app.call.mockImplementation(async (cmd: string) => {
    if (cmd === "products") return [late("late1"), late("late2")];
    if (cmd === "product_thumbnail") return new Promise<string>((r) => shots.push(r));
    return null;
  });
  const p = project();
  const draw = () => drawn(() => shippedView(p));
  app.render.mockImplementation(draw);
  draw();
  await flush(); await flush();
  expect(shots).toHaveLength(2);
  const tile = () => document.querySelector<HTMLButtonElement>('.shipped-open[aria-label="late1 details"]')!;
  const x = () => document.querySelector<HTMLButtonElement>(".side-panel .side-panel-close");
  tile().focus();
  shots[0]("data:image/png;base64,BBBB");
  await flush();
  expect(document.querySelectorAll('img.shipped-thumb[src="data:image/png;base64,BBBB"]')).toHaveLength(1);
  expect(document.activeElement).toBe(tile());
  tile().click();
  expect(document.activeElement).toBe(x());
  shots[1]("data:image/png;base64,CCCC");
  await flush();
  expect(document.querySelectorAll('img.shipped-thumb[src="data:image/png;base64,CCCC"]').length).toBeGreaterThan(0);
  expect(document.activeElement).toBe(x());
});

it("hands focus to the panel's X when Go to, which had it, can't take it after a redraw", async () => {
  const shots: ((v: string) => void)[] = [];
  const pr = product({ project: "goes-down", name: "Goes down", url: "https://ydp-goes-down.yoke-is.workers.dev" });
  app.call.mockImplementation(async (cmd: string) => {
    if (cmd === "products") return [pr];
    if (cmd === "product_thumbnail") return new Promise<string>((r) => shots.push(r));
    return null;
  });
  const p = project();
  const draw = () => drawn(() => shippedView(p));
  app.render.mockImplementation(draw);
  draw();
  await flush(); await flush();
  document.querySelector<HTMLButtonElement>(".shipped-open")!.click();
  const go = document.querySelector<HTMLButtonElement>(".side-panel .shipped-go")!;
  go.focus();
  expect(document.activeElement).toBe(go);
  // The page went down meanwhile: the redrawn Go to is disabled.
  pr.state = "down";
  shots.forEach((r) => r("data:image/png;base64,DDDD"));
  await flush();
  expect(document.querySelector<HTMLButtonElement>(".side-panel .shipped-go")!.disabled).toBe(true);
  expect(document.activeElement).toBe(document.querySelector(".side-panel .side-panel-close"));
});

it("keeps focus on the panel's resize edge when Go to drops out of a redraw", async () => {
  const shots: ((v: string) => void)[] = [];
  app.call.mockImplementation(async (cmd: string) => {
    if (cmd === "products") return [product({ project: "edge-focus", url: "https://ydp-edge-focus.yoke-is.workers.dev" })];
    if (cmd === "product_thumbnail") return new Promise<string>((r) => shots.push(r));
    return null;
  });
  const p = project();
  let withoutGo = false;
  const draw = () => drawn(() => shippedView(p), () => { if (withoutGo) document.querySelector(".side-panel .shipped-go")?.remove(); });
  app.render.mockImplementation(draw);
  draw();
  await flush(); await flush();
  document.querySelector<HTMLButtonElement>(".shipped-open")!.click();
  const edge = document.querySelector<HTMLElement>(".side-panel .side-panel-resize")!;
  edge.focus();
  expect(document.activeElement).toBe(edge);
  withoutGo = true;
  shots.forEach((r) => r("data:image/png;base64,EEEE"));
  await flush();
  expect(document.querySelector(".side-panel .shipped-go")).toBeNull();
  const now = document.querySelector(".side-panel .side-panel-resize");
  expect(now).not.toBe(edge);
  expect(document.activeElement).toBe(now);
});
