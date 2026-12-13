// The focused thought and its recorded context; destination pills route independently.
import { ArrowLeft, Layers, MessageSquare, SquareCheckBig } from "lucide";
import { button, h } from "../dom";
import { neighborhood, type MemoryGraph, type MemoryNavigation, type Thought } from "../memoryMapLogic";
import { icon } from "./icons";
import { momentIcon } from "./memoryKind";
import { momentLabel } from "../memory/momentCatalogLogic";

let resize: ResizeObserver | null = null;
let frame: number | null = null;
export function disposeMemoryMap() {
  resize?.disconnect(); resize = null;
  if (frame !== null) cancelAnimationFrame(frame);
  frame = null;
}
const glyph = (n: Thought) => n.item ? momentIcon(n.item.kind ?? n.item.category) : n.kind === "chat" ? MessageSquare : n.kind === "epic" ? Layers : n.kind === "task" || n.kind === "action" ? SquareCheckBig : momentIcon(n.kind);
const kind = (n: Thought) => n.item ? n.item.origin === "saved" ? "Saved memory" : `${momentLabel(n.item.kind ?? n.item.category)} · Found in chat` : n.kind === "chat" ? "Source message" : n.kind;

export function memoryMap(graph: MemoryGraph, nav: MemoryNavigation, select: (id: string) => void, back: () => void, destination: (node: Thought) => HTMLElement): HTMLElement {
  const previousControl = document.activeElement instanceof HTMLElement && document.activeElement.closest(".mem-map") ? document.activeElement : null;
  const focusKey = previousControl?.dataset.memoryFocus;
  disposeMemoryMap();
  const view = neighborhood(graph, nav.focus);
  const previous = button([icon(ArrowLeft, 13), "Back"], back, "mem-map-back");
  previous.dataset.memoryFocus = "back";
  previous.setAttribute("aria-label", "Back through Memory connections");
  previous.disabled = !nav.history.some((id) => graph.nodes.has(id));
  const header = h("header", { class: "mem-map-head" }, h("h2", {}, "Connections"), h("span", {}, "One thought, several contexts"), previous);
  const section = h("section", { class: "mem-map", "aria-label": "Memory map" }, header);
  if (!view) { section.append(h("p", { class: "mem-map-empty" }, "Connections appear when there are memories to explore.")); return section; }
  const sourceNote = view.focus.kind === "chat" ? "This is the source message"
    : !view.focus.item ? "Source chats appear on connected memories"
    : view.focus.item.message || view.focus.item.turnIds?.length ? "Source message unavailable" : "No source message recorded";
  const card = (node: Thought, active = false) => {
    const pick = button([
      h("span", { class: "mem-thought-kind" }, kind(node)),
      h("span", { class: "mem-thought-label" }, icon(glyph(node), 13), node.label),
      h("span", { class: "mem-thought-title" }, node.title),
      h("span", { class: "mem-thought-credit" }, node.credit),
    ], () => select(node.id), "mem-thought-select");
    pick.dataset.memoryFocus = `${node.id}:select`;
    if (active) pick.setAttribute("aria-current", "true");
    const route = destination(node);
    route.dataset.memoryFocus = `${node.id}:route`;
    return h("article", { class: `mem-thought${active ? " mem-thought-active" : ""}`, "data-node": node.id }, pick, h("div", { class: "mem-thought-route" }, route));
  };
  const group = (title: string, nodes: Thought[], empty: string, cls: string) => h("section", { class: cls }, h("h3", {}, title), ...(nodes.length ? nodes.map((n) => card(n)) : [h("p", { class: "mem-map-empty" }, empty)]));
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.classList.add("mem-map-lines"); svg.setAttribute("aria-hidden", "true");
  const map = h("div", { class: "mem-connections" }, svg,
    group("Task context", view.context, "No task context recorded", "mem-map-context"),
    group("From chat", view.sources, sourceNote, "mem-map-sources"),
    h("section", { class: "mem-map-center" }, h("h3", {}, "In focus"), card(view.focus, true)),
    group("Also connected", view.related, "No other recorded connections", "mem-map-related"));
  section.append(map, h("p", { class: "mem-map-legend" }, h("span", { class: "mem-map-line-key" }), "Task reference / epic membership", h("span", { class: "mem-map-line-key mem-map-dashed" }), "Source chat"));
  const lines = () => {
    if (!map.isConnected) return;
    const base = map.getBoundingClientRect();
    svg.setAttribute("width", String(base.width)); svg.setAttribute("height", String(base.height));
    const boxes = new Map<string, DOMRect>();
    for (const el of map.querySelectorAll<HTMLElement>("[data-node]")) {
      const box = el.getBoundingClientRect();
      const clip = el.parentElement!.getBoundingClientRect();
      if (box.bottom <= clip.top || box.top >= clip.bottom) continue;
      boxes.set(el.dataset.node!, box);
    }
    svg.replaceChildren(...view.edges.flatMap((edge) => {
      const a = boxes.get(edge.from), b = boxes.get(edge.to);
      if (!a || !b) return [];
      const x1 = a.x + a.width / 2 - base.x, y1 = a.y + a.height / 2 - base.y;
      const x2 = b.x + b.width / 2 - base.x, y2 = b.y + b.height / 2 - base.y;
      const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
      path.setAttribute("d", `M ${x1} ${y1} C ${x1} ${(y1 + y2) / 2}, ${x2} ${(y1 + y2) / 2}, ${x2} ${y2}`);
      path.setAttribute("class", edge.kind);
      return [path];
    }));
  };
  frame = requestAnimationFrame(() => {
    frame = null;
    if (!map.isConnected) return;
    lines(); resize = new ResizeObserver(lines); resize.observe(map);
    // A polling redraw replaces controls; restore only focus that was actually lost.
    if (focusKey && !previousControl?.isConnected && document.activeElement === document.body) {
      section.querySelector<HTMLElement>(`[data-memory-focus="${CSS.escape(focusKey)}"]`)?.focus({ preventScroll: true });
    }
  });
  map.addEventListener("scroll", lines, true);
  return section;
}
