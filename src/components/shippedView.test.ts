// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
import type { Product } from "./shippedLogic";
const app = vi.hoisted(() => ({ setView: vi.fn(), render: vi.fn(), call: vi.fn() }));
vi.mock("../app", () => app);
const { shippedView } = await import("./shippedView");
const { keepingFocus } = await import("../dom");
const { canGo, stateLabel } = await import("./shippedLogic");

const now = Date.now() / 1000;
const product = (o: Partial<Product> = {}): Product => ({
  project: "p1", name: "Metrics dashboard", url: "https://ydp-p1.yoke-is.workers.dev", visibility: "public",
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

it("never offers Private, and a paused product reads paused", async () => {
  const { main } = await shown(project(), [product({ state: "paused" })]);
  const [priv, pub] = main.querySelectorAll<HTMLButtonElement>(".shipped-visibility button");
  expect([priv.disabled, priv.title, priv.getAttribute("aria-pressed")]).toEqual([true, "Private coming soon", "false"]);
  expect([pub.textContent, pub.getAttribute("aria-pressed")]).toEqual(["Public", "true"]);
  expect(main.querySelector(".shipped-state")!.textContent).toBe("Paused");
});

it("opens a side panel whose Go to opens the address, and closes it", async () => {
  const { main } = await shown(project(), [product()]);
  main.querySelector<HTMLButtonElement>(".shipped-open")!.click();
  const panel = document.querySelector(".side-panel")!;
  expect(panel.querySelector("h3")!.textContent).toBe("Metrics dashboard");
  expect(panel.textContent).toContain("Private coming soon");
  expect(panel.querySelector(".shipped-url")!.textContent).toBe("ydp-p1.yoke-is.workers.dev");
  const go = panel.querySelector<HTMLButtonElement>(".shipped-go")!;
  expect(go.disabled).toBe(false);
  go.click();
  expect(app.call).toHaveBeenCalledWith("open_url", { url: "https://ydp-p1.yoke-is.workers.dev" });
  panel.querySelector<HTMLButtonElement>(".side-panel-close")!.click();
  expect(document.querySelector(".side-panel")).toBeNull();
});

it("points to Deploy when nothing is shipped, and says so when the list can't be read", async () => {
  const { main } = await shown(project(), []);
  expect(main.textContent).toBe("Nothing shipped yet. Deploy puts it out.");
  main.querySelector("button")!.click();
  expect(app.setView).toHaveBeenCalledWith("deploy");
  const failed = await shown(project(), new Error("x"));
  expect(failed.main.querySelector("[role=alert]")!.textContent).toBe("Couldn't list what this project shipped.");
});

it("asks again each time the view is opened, not on every render", async () => {
  const p = project();
  const { draw } = await shown(p, [product()]);
  draw(); await flush();
  expect(app.call.mock.calls.filter(([c]) => c === "products")).toHaveLength(1);
  document.body.replaceChildren();
  const again = draw();
  expect(again.querySelector(".shipped-state")!.textContent).toBe("Checking…");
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
