import { Globe, Link, Lock } from "lucide";
import { call, render, setView } from "../app";
import { button, focusKeyed, h } from "../dom";
import type { Project } from "../logic";
import { initials } from "../memberAvatarsLogic";
import { spelled } from "../spelledName";
import { askPublic } from "./askPublic";
import { emptyTab } from "./emptyTab";
import { icon } from "./icons";
import { productPeople, readLinks, type People } from "./productPeople";
import { accessLine, canGo, deployedLine, productKey, stateLabel, switchHint, type Product } from "./shippedLogic";
import { sidePanel } from "./sidePanel";
import { noteAccess, readAccess, setAccess } from "./sitePreview";

/** A project's products while Shipped shows them; `open` is the tile whose panel is open, `people`
 *  who has a link to its product, `asking` the switch that asks before its product goes public. */
interface Shelf { project: string; loading: boolean; products?: Product[]; error?: string; open?: string; people?: People; asking?: string; shown?: HTMLElement }
const shelves = new Map<string, Shelf>();
/** Screenshots by product, read once each: a data URL, or null for none. */
const thumbs = new Map<string, string | null>();
/** Screenshots asked for and not yet answered. */
const asking = new Set<string>();

async function load(s: Shelf) {
  s.loading = true;
  s.asking = s.people = undefined;
  // A screenshot taken since the last look is asked for again.
  for (const [key, url] of thumbs) if (url === null && !asking.has(key)) thumbs.delete(key);
  try { s.products = await readAccess(s.project, () => call<Product[]>("products", { project: s.project })); s.error = undefined; }
  catch {
    s.error = "Couldn't list what this project shipped.";
    // Kept tiles no longer vouch for their state, or for who can open them.
    s.products = s.products?.map((pr) => ({ ...pr, state: "unknown", visibility: null, can_switch: false }));
  }
  finally { s.loading = false; render(); }
}

function thumbnail(pr: Product, big = false): HTMLElement {
  const key = productKey(pr);
  if (!thumbs.has(key)) {
    thumbs.set(key, null);
    asking.add(key);
    void call<string | null>("product_thumbnail", { id: pr.id })
      .then((url) => { if (url) { thumbs.set(key, url); render(); } }, () => {})
      .finally(() => asking.delete(key));
  }
  const url = thumbs.get(key);
  return url
    ? h("img", { class: big ? "shipped-thumb big" : "shipped-thumb", src: url, alt: "" })
    : h("div", { class: big ? "shipped-thumb big none" : "shipped-thumb none", "aria-hidden": "true" }, icon(pr.visibility === "private" ? Lock : Globe, 28));
}

/** Change who can open `pr`, then show what the relay says, whether or not the change went through. */
async function setVisibility(pr: Product, s: Shelf, access: "public" | "permissioned") {
  s.loading = true;
  render();
  let failed: string | undefined;
  try { await setAccess(pr.id, access); noteAccess(pr.id, access); }
  catch (e) {
    const err = e as { kind?: string; message?: string } | null;
    // Stopped: nothing was sent, so nothing changed.
    if (err?.kind === "stopped" && err.message) failed = err.message;
    else {
      failed = `Couldn't finish changing who can open ${pr.name}. Check the setting before retrying.`;
      noteAccess(pr.id, null);
    }
  }
  await load(s);
  if (failed) { s.error = failed; render(); }
}

/** Private: only the project's members from now on, with the panel open to let others in. */
function goPrivate(pr: Product, s: Shelf) {
  const key = productKey(pr);
  if (s.open !== key) {
    s.open = key;
    s.people = undefined;
  }
  if (pr.visibility === "private") render();
  else void setVisibility(pr, s, "permissioned");
  // The choice isn't there while its links are read.
  [".shipped-way", ".shipped-add input", ".side-panel-close"].some((control) => focusInPanel(control));
}

/** Private | Public, pressed as the relay answers (neither while it's asked again), or the question
 *  before `pr` goes public. `place` is where this copy is drawn; `home` has focus when the switch
 *  can't take it. */
function visibility(pr: Product, s: Shelf, place: "tile" | "panel", home: string): HTMLElement {
  const at = `shipped-${place}:${productKey(pr)}`;
  if (s.asking === at) return askPublic(at, `${at}:public`, home, (yes) => {
    s.asking = undefined;
    if (yes) void setVisibility(pr, s, "public");
    else render();
  });
  const hint = switchHint(pr);
  const side = (value: "private" | "public", face: (Node | string)[], act: () => void, next: string) => {
    const b = focusKeyed(button(face, act, ""), `${at}:${value}`, next);
    b.disabled = s.loading || !pr.can_switch;
    if (hint) b.title = hint;
    b.setAttribute("aria-pressed", String(!s.loading && pr.visibility === value));
    return b;
  };
  return h("div", { class: "modes shipped-visibility", role: "group", "aria-label": "Visibility" },
    side("private", [icon(Lock, 14), "Private"], () => goPrivate(pr, s), home),
    side("public", [icon(Globe, 14), "Public"], () => { if (pr.visibility !== "public") { s.asking = at; render(); } }, `${at}:cancel`));
}

/** Open the product's page. A private one opens through the host's own one-use link: its bare
 *  address would ask them to sign in. */
function goTo(pr: Product, s: Shelf) {
  if (pr.visibility !== "private" || pr.state !== "live") return void call("open_url", { url: pr.url }).catch(() => {});
  const failed = `Couldn't open ${pr.name}. Log in and try again.`;
  const say = (error?: string) => { s.error = error; render(); };
  void call("site_preview_open", { id: pr.id }).then(() => { if (s.error === failed) say(); }, () => say(failed));
}

function builder(recorded: string | null): HTMLElement | null {
  const name = spelled(recorded ?? "");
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
    s.people = undefined;
    render();
    // The redraw replaced this button: focus goes into the panel it opened, or stays on the tile.
    if (s.open) focusInPanel(".side-panel-close");
    else focusTile(key);
  });
  return h("li", { class: s.open === key ? "shipped-tile open" : "shipped-tile" },
    open,
    pr.description ? h("p", { class: "shipped-desc" }, pr.description) : null,
    h("div", { class: "shipped-meta" }, status(pr, s.loading), h("span", {}, deployedLine(pr, now))),
    h("div", { class: "shipped-foot" }, builder(pr.built_by), visibility(pr, s, "tile", `shipped:${key}`)));
}

/** Who has a link to the open product, read once each time its panel opens. Only a private page
 *  that's up needs one. */
function peopleOf(pr: Product, s: Shelf): People | undefined {
  if (s.loading || pr.visibility !== "private" || pr.state !== "live") return undefined;
  if (!s.people) {
    const people: People = (s.people = {});
    queueMicrotask(() => void readLinks(pr, people));
  }
  return s.people;
}

function panel(pr: Product, s: Shelf, now: number): HTMLElement {
  const people = peopleOf(pr, s);
  const hint = s.loading ? null : switchHint(pr);
  const go = button([icon(Link, 14), "Go to"], () => goTo(pr, s), "btn primary shipped-go");
  go.disabled = s.loading || !canGo(pr);
  const el = sidePanel({ name: "shipped", label: `${pr.name} details`, title: pr.name, onClose: () => { s.open = undefined; render(); focusTile(productKey(pr)); } },
    thumbnail(pr, true),
    pr.description ? h("p", {}, pr.description) : null,
    h("dl", { class: "shipped-facts" },
      h("dt", {}, "Status"), h("dd", {}, status(pr, s.loading)),
      h("dt", {}, "Built by"), h("dd", {}, builder(pr.built_by) ?? "Unknown"),
      h("dt", {}, "Deployed"), h("dd", {}, deployedLine(pr, now).replace(/^Deployed /, "")),
      h("dt", {}, "Access"), h("dd", { class: "shipped-access" }, s.loading ? "Checking…" : accessLine(pr, people?.links)),
      h("dt", {}, "Address"), h("dd", { class: "shipped-url" }, pr.url.replace(/^https:\/\//, ""))),
    h("div", { class: "shipped-visibility-row" }, visibility(pr, s, "panel", "shipped-panel:close"), hint ? h("span", { class: "shipped-hint" }, hint) : null),
    people ? productPeople(pr, people) : null,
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
  if (!s) shelves.set(p.id, (s = { project: p.id, loading: false }));
  const shelf = s;
  if (!shelf.loading && !shelf.shown?.isConnected) {
    shelf.loading = true;
    queueMicrotask(() => void load(shelf));
  }
  const now = Date.now();
  const list = shelf.products ?? [];
  const openOne = list.find((pr) => productKey(pr) === shelf.open);
  let body: HTMLElement;
  if (shelf.error && !list.length) body = h("p", { class: "shipped-note", role: "alert" }, shelf.error);
  else if (!list.length && shelf.loading) body = h("ul", { class: "shipped-grid", "aria-busy": "true" }, h("li", { class: "shipped-tile loading" }, h("div", { class: "shipped-thumb none" }), h("p", {}, "Checking…")));
  else if (!list.length) body = emptyTab({
    title: "Nothing to use yet",
    says: "Use lists what this project has shipped from Yoke, ready to open and share.",
    next: [focusKeyed(button("Ship something first", () => setView("deploy"), "btn primary"), `empty-tab:${p.id}`)],
  });
  else body = h("div", {},
    shelf.error ? h("p", { class: "shipped-note", role: "alert" }, shelf.error) : null,
    h("ul", { class: "shipped-grid", ...(shelf.loading ? { "aria-busy": "true" } : {}) }, ...list.map((pr) => tile(pr, shelf, now))));
  const main = h("main", { class: "shipped" }, h("div", { class: "shipped-list" }, body), openOne ? panel(openOne, shelf, now) : null);
  shelf.shown = main;
  return main;
}
