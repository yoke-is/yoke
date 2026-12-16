import { ExternalLink, Globe, Lock } from "lucide";
import { call, render, setView } from "../app";
import { button, focusKeyed, h } from "../dom";
import type { Project } from "../logic";
import { initials } from "../memberAvatarsLogic";
import { icon } from "./icons";
import { canGo, deployedLine, productKey, stateLabel, type Product } from "./shippedLogic";
import { sidePanel } from "./sidePanel";

/** A project's products while Shipped shows them; `open` is the tile whose panel is open. */
interface Shelf { loading: boolean; products?: Product[]; error?: string; open?: string; shown?: HTMLElement }
const shelves = new Map<string, Shelf>();
/** Screenshots by product, read once each: a data URL, or null for none. */
const thumbs = new Map<string, string | null>();
/** Screenshots asked for and not yet answered. */
const asking = new Set<string>();

async function load(p: Project, s: Shelf) {
  s.loading = true;
  // A screenshot taken since the last look is asked for again.
  for (const [key, url] of thumbs) if (url === null && !asking.has(key)) thumbs.delete(key);
  try { s.products = await call<Product[]>("products", { project: p.id }); s.error = undefined; }
  catch {
    s.error = "Couldn't list what this project shipped.";
    // Kept tiles no longer vouch for their state.
    s.products = s.products?.map((pr) => ({ ...pr, state: "unknown" }));
  }
  finally { s.loading = false; render(); }
}

function thumbnail(pr: Product, big = false): HTMLElement {
  const key = productKey(pr);
  if (!thumbs.has(key)) {
    thumbs.set(key, null);
    asking.add(key);
    void call<string | null>("product_thumbnail", { project: pr.project })
      .then((url) => { if (url) { thumbs.set(key, url); render(); } }, () => {})
      .finally(() => asking.delete(key));
  }
  const url = thumbs.get(key);
  return url
    ? h("img", { class: big ? "shipped-thumb big" : "shipped-thumb", src: url, alt: "" })
    : h("div", { class: big ? "shipped-thumb big none" : "shipped-thumb none", "aria-hidden": "true" }, icon(Globe, 28));
}

/** Private | Public: every product is public today, and nothing claims otherwise. */
function visibility(): HTMLElement {
  const priv = button([icon(Lock, 14), "Private"], () => {}, "");
  priv.disabled = true;
  priv.title = "Private coming soon";
  priv.setAttribute("aria-pressed", "false");
  const pub = button([icon(Globe, 14), "Public"], () => {}, "");
  pub.setAttribute("aria-pressed", "true");
  return h("div", { class: "modes shipped-visibility", role: "group", "aria-label": "Visibility" }, priv, pub);
}

function builder(name: string | null): HTMLElement | null {
  return name ? h("span", { class: "shipped-by" }, h("span", { class: "member-avatar", role: "img", "aria-label": name, title: name }, initials(name)), name) : null;
}

/** While the relay is asked again, the last answer isn't shown as current. */
function status(pr: Product, checking = false): HTMLElement {
  if (checking) return h("span", { class: "shipped-state idle" }, "Checking…");
  const s = stateLabel(pr.state);
  return h("span", { class: `shipped-state ${s.tone}` }, s.text);
}

/** The open product's panel, as sidePanel draws it. */
const PANEL = '.side-panel[data-panel="shipped"]';

/** Focus `control` in the open panel; false when it isn't there or can't take focus. */
function focusInPanel(control: string): boolean {
  const el = document.querySelector<HTMLElement>(`${PANEL} ${control}`);
  el?.focus({ preventScroll: true });
  return !!el && document.activeElement === el;
}

/** Focus the tile of product `key` as now drawn, after a redraw replaced the one that had it. */
function focusTile(key: string) {
  document.querySelector<HTMLElement>(`.shipped-open[data-product="${CSS.escape(key)}"]`)?.focus({ preventScroll: true });
}

function tile(pr: Product, s: Shelf, now: number): HTMLElement {
  const key = productKey(pr);
  // A redraw replaces the tile; its key hands focus to the new one (dom.ts keepingFocus).
  const open = h("button", { type: "button", class: "shipped-open", "data-product": key, "data-focus-key": `shipped:${key}`, "aria-label": `${pr.name} details`, "aria-expanded": String(s.open === key) }, thumbnail(pr), h("strong", {}, pr.name));
  open.addEventListener("click", () => {
    s.open = s.open === key ? undefined : key;
    render();
    // The redraw replaced this button: focus goes into the panel it opened, or stays on the tile.
    if (s.open) focusInPanel(".side-panel-close");
    else focusTile(key);
  });
  return h("li", { class: s.open === key ? "shipped-tile open" : "shipped-tile" },
    open,
    pr.description ? h("p", { class: "shipped-desc" }, pr.description) : null,
    h("div", { class: "shipped-meta" }, status(pr, s.loading), h("span", {}, deployedLine(pr, now))),
    h("div", { class: "shipped-foot" }, builder(pr.built_by), visibility()));
}

function panel(pr: Product, s: Shelf, now: number): HTMLElement {
  const go = button([icon(ExternalLink, 14), "Go to"], () => void call("open_url", { url: pr.url }).catch(() => {}), "btn primary shipped-go");
  go.disabled = s.loading || !canGo(pr);
  const el = sidePanel({ name: "shipped", label: `${pr.name} details`, title: pr.name, onClose: () => { s.open = undefined; render(); focusTile(productKey(pr)); } },
    thumbnail(pr, true),
    pr.description ? h("p", {}, pr.description) : null,
    h("dl", { class: "shipped-facts" },
      h("dt", {}, "Status"), h("dd", {}, status(pr, s.loading)),
      h("dt", {}, "Built by"), h("dd", {}, builder(pr.built_by) ?? "Unknown"),
      h("dt", {}, "Deployed"), h("dd", {}, deployedLine(pr, now).replace(/^Deployed /, "")),
      h("dt", {}, "Access"), h("dd", {}, "Anyone with the link"),
      h("dt", {}, "Address"), h("dd", { class: "shipped-url" }, pr.url.replace(/^https:\/\//, ""))),
    h("div", { class: "shipped-visibility-row" }, visibility(), h("span", { class: "shipped-soon" }, "Private coming soon")),
    go);
  // A redraw replaces the panel; these keys hand focus to the same control in the new one, and a
  // control that can't take it then (Go to, while checking) hands it to the X (dom.ts keepingFocus).
  const keys: [string, string][] = [[".side-panel-close", "close"], [".shipped-go", "go"], [".side-panel-resize", "resize"]];
  for (const [control, key] of keys) {
    const c = el.querySelector<HTMLElement>(control);
    if (c) focusKeyed(c, `shipped-panel:${key}`, "shipped-panel:close");
  }
  return el;
}

/** What project `p` has shipped: its products as tiles, and the open one's panel. Read again
 *  each time the view is opened; the relay's word on each state can take a few seconds. */
export function shippedView(p: Project): HTMLElement {
  let s = shelves.get(p.id);
  if (!s) shelves.set(p.id, (s = { loading: false }));
  const shelf = s;
  if (!shelf.loading && !shelf.shown?.isConnected) {
    shelf.loading = true;
    queueMicrotask(() => void load(p, shelf));
  }
  const now = Date.now();
  const list = shelf.products ?? [];
  const openOne = list.find((pr) => productKey(pr) === shelf.open);
  let body: HTMLElement;
  if (shelf.error && !list.length) body = h("p", { class: "shipped-note", role: "alert" }, shelf.error);
  else if (!list.length && shelf.loading) body = h("ul", { class: "shipped-grid", "aria-busy": "true" }, h("li", { class: "shipped-tile loading" }, h("div", { class: "shipped-thumb none" }), h("p", {}, "Checking…")));
  else if (!list.length) body = h("p", { class: "shipped-note" }, "Nothing shipped yet. ", button("Deploy", () => setView("deploy"), "link"), " puts it out.");
  else body = h("div", {},
    shelf.error ? h("p", { class: "shipped-note", role: "alert" }, shelf.error) : null,
    h("ul", { class: "shipped-grid", ...(shelf.loading ? { "aria-busy": "true" } : {}) }, ...list.map((pr) => tile(pr, shelf, now))));
  const main = h("main", { class: "shipped" }, h("div", { class: "shipped-list" }, body), openOne ? panel(openOne, shelf, now) : null);
  shelf.shown = main;
  return main;
}
