// The Memory view: what the team decided, remembered and agreed to do, read from the
// project's chat by Sparkle. A graph of items around the tasks and epics they name, then a timeline.
import "../memory.css";
import { Bookmark, Bot, Gavel, SquareCheckBig, User, type IconNode } from "lucide";
import { call, render, setMode } from "../app";
import type { Bead } from "../boardLogic";
import { button, h } from "../dom";
import type { Project, UiError } from "../logic";
import { graphOf, memoryItems, type Category, type Filter, type Item, type MemoryState } from "../memoryLogic";
import { icon } from "./icons";

const KIND: Record<Category, { icon: IconNode; word: string }> = {
  decision: { icon: Gavel, word: "Decision" },
  memory: { icon: Bookmark, word: "Memory" },
  action: { icon: SquareCheckBig, word: "Action" },
};
const FILTERS: { key: Filter; label: string }[] = [
  { key: "all", label: "All" },
  { key: "people", label: "People" },
  { key: "agents", label: "Agents" },
];

interface Loaded {
  memory: MemoryState | "loading";
  beads: Bead[];
}
const loaded = new Map<string, Loaded>();
let filter: Filter = "all";
let picked: string | null = null;
/** The project the view was last drawn for; leaving and coming back reads again. */
let shown: string | null = null;

/** Forget what was read, so the next visit asks again (the core keeps its own copy until the chat changes). */
export function leaveMemory() {
  shown = null;
}

async function load(p: Project, redraw = true) {
  loaded.set(p.id, { memory: "loading", beads: loaded.get(p.id)?.beads ?? [] });
  if (redraw) render();
  const [memory, beads] = await Promise.allSettled([call<MemoryState>("memory_read", { id: p.id }), call<Bead[]>("beads_list", { id: p.id })]);
  loaded.set(p.id, {
    memory: memory.status === "fulfilled" ? memory.value : { state: "error", message: (memory.reason as UiError).message },
    beads: beads.status === "fulfilled" ? beads.value : [],
  });
  render();
}

const toSettings = () => button("Open Settings", () => setMode({ kind: "settings" }), "primary");

export function memoryView(p: Project): HTMLElement {
  if (shown !== p.id) {
    shown = p.id;
    picked = null;
    // This draw already shows "Reading the chat…".
    void load(p, false);
  }
  const got = loaded.get(p.id) ?? { memory: "loading", beads: [] };
  const m = got.memory;
  let body: HTMLElement;
  if (m === "loading") body = h("p", { class: "mem-note" }, "Reading the chat…");
  else if (m.state === "off") body = h("div", { class: "mem-note" }, h("p", {}, "Memory is off for this project. Turn it on in Settings to send its chat to Sparkle."), toSettings());
  else if (m.state === "no_key") body = h("div", { class: "mem-note" }, h("p", {}, "Add a Sparkle API key in Settings."), toSettings());
  else if (m.state === "error") body = h("div", { class: "mem-note" }, h("p", {}, m.message), button("Try again", () => void load(p), ""));
  else {
    const known = new Set(got.beads.map((b) => b.id));
    const items = memoryItems(m.moments, known, filter);
    body = items.length ? h("div", { class: "mem-body" }, graph(items, got.beads), timeline(items)) : h("p", { class: "mem-note" }, "Nothing decided, remembered or assigned yet.");
  }
  return h("main", { class: "memory" }, head(), body);
}

function head(): HTMLElement {
  const group = h("div", { class: "mem-filter", role: "group", "aria-label": "Said by" });
  for (const f of FILTERS) {
    const b = button(f.label, () => {
      filter = f.key;
      render();
    });
    b.setAttribute("aria-pressed", String(filter === f.key));
    group.append(b);
  }
  const by = h("a", { class: "mem-by", href: "https://sparkle.ai" }, "Powered by Sparkle");
  by.addEventListener("click", (e) => {
    e.preventDefault();
    void call("open_url", { url: "https://sparkle.ai" });
  });
  return h("div", { class: "mem-head" }, group, by);
}

function pick(id: string) {
  picked = picked === id ? null : id;
  render();
  if (picked) document.querySelector(`.mem-row[data-id="${CSS.escape(picked)}"]`)?.scrollIntoView({ block: "nearest" });
}

function credit(it: Item): HTMLElement {
  return h("span", { class: "mem-credit" }, icon(it.source === "agent" ? Bot : User, 12), it.by);
}

function node(it: Item): HTMLElement {
  const k = KIND[it.category];
  const b = button([h("span", { class: "mem-kind" }, icon(k.icon, 12), k.word), h("span", { class: "mem-text" }, it.text), credit(it)], () => pick(it.id), `mem-node ${it.category}${picked === it.id ? " on" : ""}`);
  b.dataset.id = it.id;
  b.setAttribute("title", `${k.word} by ${it.by}: ${it.text}`);
  return b;
}

/** One column per task: decisions above it, actions and memories below; topics (epics) head their tasks. */
function graph(items: Item[], beads: Bead[]): HTMLElement {
  const g = graphOf(items, beads);
  const home = new Map<string, string>();
  for (const it of g.linked) home.set(it.id, it.beads[0]);
  const cols: HTMLElement[] = [];
  for (const t of g.topics) {
    const tasks = t.beads.map((b) => {
      const mine = g.linked.filter((it) => home.get(it.id) === b.id);
      const hub = h("div", { class: "mem-hub", "data-bead": b.id, title: b.title }, h("span", { class: "mem-id" }, b.id), h("span", { class: "mem-text" }, b.title));
      return h(
        "div",
        { class: "mem-col" },
        h("div", { class: "mem-up" }, ...mine.filter((it) => it.category === "decision").map(node)),
        hub,
        h("div", { class: "mem-down" }, ...mine.filter((it) => it.category !== "decision").map(node)),
      );
    });
    cols.push(h("section", { class: "mem-topic" }, h("h3", {}, t.title), h("div", { class: "mem-cols" }, ...tasks)));
  }
  if (g.loose.length) {
    cols.push(h("section", { class: "mem-topic loose" }, h("h3", {}, "Not tied to a task"), h("div", { class: "mem-cols" }, h("div", { class: "mem-col" }, h("div", { class: "mem-down" }, ...g.loose.map(node))))));
  }
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.classList.add("mem-links");
  svg.setAttribute("aria-hidden", "true");
  const wrap = h("div", { class: "mem-graph", role: "region", "aria-label": "How decisions, memories and actions connect to tasks" }, svg, ...cols);
  // Lines are drawn once the boxes have their places.
  requestAnimationFrame(() => drawLinks(wrap, svg, g.edges));
  return wrap;
}

function drawLinks(wrap: HTMLElement, svg: SVGSVGElement, edges: { from: string; to: string }[]) {
  if (!wrap.isConnected) return;
  const base = wrap.getBoundingClientRect();
  svg.setAttribute("width", String(wrap.scrollWidth));
  svg.setAttribute("height", String(wrap.scrollHeight));
  const at = (el: Element) => {
    const r = el.getBoundingClientRect();
    return { x: r.left - base.left + wrap.scrollLeft + r.width / 2, top: r.top - base.top + wrap.scrollTop, bottom: r.bottom - base.top + wrap.scrollTop };
  };
  svg.replaceChildren();
  for (const e of edges) {
    const a = wrap.querySelector(`.mem-node[data-id="${CSS.escape(e.from)}"]`);
    const b = wrap.querySelector(`.mem-hub[data-bead="${CSS.escape(e.to)}"]`);
    if (!a || !b) continue;
    const p = at(a);
    const q = at(b);
    const [y1, y2] = p.bottom <= q.top ? [p.bottom, q.top] : [p.top, q.bottom];
    const line = document.createElementNS("http://www.w3.org/2000/svg", "path");
    const mid = (y1 + y2) / 2;
    line.setAttribute("d", `M${p.x},${y1} C${p.x},${mid} ${q.x},${mid} ${q.x},${y2}`);
    if (picked === e.from) line.classList.add("on");
    svg.append(line);
  }
}

const day = (ms: number) => new Date(ms).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
const time = (ms: number) => new Date(ms).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });

function timeline(items: Item[]): HTMLElement {
  const list = h("ol", { class: "mem-timeline", "aria-label": "Timeline" });
  let last = "";
  for (const it of items) {
    const d = day(it.at);
    if (d !== last) {
      list.append(h("li", { class: "mem-day" }, d));
      last = d;
    }
    const k = KIND[it.category];
    const row = h(
      "li",
      { class: `mem-row ${it.category}${picked === it.id ? " on" : ""}`, "data-id": it.id },
      h("time", {}, time(it.at)),
      h("span", { class: "mem-kind", title: k.word }, icon(k.icon, 14)),
      h("span", { class: "mem-text" }, it.text),
      ...it.beads.map((b) => h("span", { class: "mem-id" }, b)),
      credit(it),
    );
    list.append(row);
  }
  return list;
}

/** For tests. */
export function resetMemory() {
  loaded.clear();
  filter = "all";
  picked = null;
  shown = null;
}
