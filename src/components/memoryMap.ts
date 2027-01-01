// A project plex of compact thoughts, with full records kept in the side detail.
import { Gavel, MessageSquare, Users, SlidersHorizontal, ShieldCheck, Network } from "lucide";
import { button, h, type Child } from "../dom";
import { groupMembers, plexLayout, thoughtTitle, routeUpperLink, placeTag, type LinkSegment, type MemoryGraph, type MemoryNavigation, type Thought } from "../memoryMapLogic";
import { icon, MemoryIcon, type Icon } from "./icons";
import { sidePanel } from "./sidePanel";

let resize: ResizeObserver | null = null;
let frame: number | null = null;
let animations: Animation[] = [];
export function disposeMemoryMap() {
  resize?.disconnect(); resize = null;
  if (frame !== null) cancelAnimationFrame(frame);
  frame = null;
  animations.forEach((animation) => animation.cancel()); animations = [];
}
const groupIcon: Record<string, Icon> = { rules: ShieldCheck, decisions: Gavel, preferences: SlidersHorizontal, people: Users, knowledge: MemoryIcon };
const glyph = (n: Thought): Icon => n.kind === "group" ? groupIcon[n.group!] ?? MemoryIcon : n.kind === "project" ? Network : n.kind === "person" ? Users : n.kind === "chat" ? MessageSquare : n.kind === "decision" ? Gavel : MemoryIcon;
const kind = (n: Thought) => n.item ? n.item.origin === "saved" ? "Saved memory" : `${n.kind} · Found in ${n.item.libraryItem ? "the Library" : "chat"}` : n.kind === "chat" ? "Source message" : n.kind;

/** What opens beside the map or the timeline, and what its controls do. `editor` gives a thought
 *  open for editing its form, shown in place of the read-only detail. */
export interface ThoughtActions {
  select: (id: string) => void;
  close: () => void;
  destination: (node: Thought) => HTMLElement;
  editor?: (node: Thought) => HTMLElement | null;
  prose?: (text: string) => Child[];
  librarySource?: (id: string) => HTMLElement | null;
}

/** The detail of an open thought or group in a closable side panel; none for the whole project. */
export function thoughtPanel(graph: MemoryGraph, focus: Thought, { select, close, destination, editor, prose = (t) => [t], librarySource }: ThoughtActions): HTMLElement | null {
  if (focus.kind === "project") return null;
  const detail = h("div", { class: "mem-map-detail" });
  if (focus.kind === "group") {
    const members = groupMembers(graph, focus.id);
    const list = h("ul", { class: "mem-group-list" });
    for (const member of members) {
      const open = button([icon(glyph(member), 13), h("span", { class: "mem-thought-title", ...member.only }, member.title)], () => select(member.id), `mem-group-member mem-tone-${member.group ?? "knowledge"}`);
      open.dataset.memoryFocus = `${member.id}:member`;
      list.append(h("li", {}, open));
    }
    detail.append(h("p", {}, `${members.length} ${members.length === 1 ? "thought" : "thoughts"}. ${focus.credit}`), members.length ? list : h("p", { class: "mem-map-empty" }, "Nothing here yet."));
  } else {
    const form = editor?.(focus) ?? null;
    if (form) detail.append(form);
    else detail.append(h("p", { class: "mem-detail-text", ...focus.only }, ...prose(focus.title)), h("p", { class: "mem-thought-credit" }, focus.credit));
    if (!form && (focus.item || focus.message)) {
      const route = destination(focus); route.dataset.memoryFocus = `${focus.id}:route`;
      detail.append(h("div", { class: "mem-thought-route" }, route));
    }
    if (focus.item?.libraryItem) {
      const source = librarySource?.(focus.item.libraryItem);
      if (source) detail.append(h("div", { class: "mem-thought-route" }, source));
    } else if (focus.item && !graph.edges.some((edge) => edge.to === focus.id && edge.kind === "source")) {
      detail.append(h("p", { class: "mem-map-empty" }, focus.item.message || focus.item.turnIds?.length ? "Source message unavailable" : "No source message recorded"));
    }
  }
  const panel = sidePanel({ name: "memory", label: focus.kind === "group" ? `${focus.title} panel` : "Thought detail", kicker: kind(focus), title: thoughtTitle(focus), onClose: close }, detail);
  for (const mark in focus.only) panel.querySelector("h3")?.setAttribute(mark, "");
  // A redraw puts keyboard focus back on the panel's X or resize edge, as on any map control.
  panel.querySelector<HTMLElement>(".side-panel-close")?.setAttribute("data-memory-focus", "panel:close");
  panel.querySelector<HTMLElement>(".side-panel-resize")?.setAttribute("data-memory-focus", "panel:resize");
  return panel;
}

/** Notes the control inside `old` that has keyboard focus; the function it returns gives focus to
 *  the same control in the redrawn `section`, or to `fallback` when that one is gone or off. */
export function keepFocus(old: HTMLElement | null): (section: HTMLElement, fallback: string) => void {
  const was = document.activeElement instanceof HTMLElement && old?.contains(document.activeElement) ? document.activeElement : null;
  const key = was?.dataset.memoryFocus;
  return (section, fallback) => {
    if (!key || was?.isConnected || document.activeElement !== document.body) return;
    const same = section.querySelector<HTMLButtonElement>(`[data-memory-focus="${CSS.escape(key)}"]`);
    const target = same && !same.disabled ? same : section.querySelector<HTMLElement>(fallback);
    target?.focus({ preventScroll: true });
  };
}

/** The map around the open thought; anything but the whole project also opens its detail in a
 *  closable side panel, which returns the map to the whole project. */
export function memoryMap(graph: MemoryGraph, nav: MemoryNavigation, actions: ThoughtActions): HTMLElement {
  const { select } = actions;
  const old = document.querySelector<HTMLElement>(".mem-map");
  const oldFocus = old?.dataset.focus;
  const sameProject = old?.dataset.project === graph.nodes.get("project")?.title;
  const positions = new Map<string, DOMRect>();
  if (sameProject) for (const el of old!.querySelectorAll<HTMLElement>("[data-node]")) positions.set(el.dataset.node!, el.getBoundingClientRect());
  const refocus = keepFocus(old);
  disposeMemoryMap();
  const layout = plexLayout(graph, nav);
  const focus = layout.nodes[0].node;
  const home = button([icon(Network, 13), graph.nodes.get("project")!.title], () => select("project"), "mem-map-home");
  home.dataset.memoryFocus = "home"; home.disabled = focus.kind === "project";
  const header = h("header", { class: "mem-map-head" }, h("h2", {}, "Project memory"), home,
    h("span", { class: "mem-map-count" }, `${graph.items.length} saved or found ${graph.items.length === 1 ? "memory" : "memories"}`));
  const map = h("div", { class: "mem-project-plex", "aria-label": "Connected thoughts" });
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.classList.add("mem-project-lines"); svg.setAttribute("aria-hidden", "true");
  const tags = h("div", { class: "mem-plex-tags", "aria-hidden": "true" });
  map.append(svg, tags);
  for (const placed of layout.nodes) {
    const node = placed.node;
    const control = button([icon(glyph(node), placed.role === "focus" ? 19 : 13), h("span", { class: "mem-thought-title" }, thoughtTitle(node))], () => select(node.id), `mem-thought-select mem-plex-${placed.role} mem-tone-${node.group ?? "knowledge"}`);
    for (const mark in node.only) control.setAttribute(mark, "");
    control.title = node.title; control.dataset.node = node.id;
    control.dataset.memoryFocus = `${node.id}:select`;
    control.setAttribute("aria-label", `${kind(node)}: ${node.title}`);
    control.style.left = `${placed.x}%`; control.style.top = `${placed.y}%`;
    if (placed.role === "focus") { control.setAttribute("aria-current", "true"); control.classList.add("mem-thought-active"); }
    if (placed.count !== undefined) control.append(h("small", {}, String(placed.count)));
    map.append(control);
  }
  for (const more of layout.more) {
    const control = button(`+${more.count} more`, () => select(more.group), `mem-plex-more mem-tone-${graph.nodes.get(more.group)?.group}`);
    control.setAttribute("aria-label", `Explore ${more.count} more in ${graph.nodes.get(more.group)!.title}`);
    control.dataset.memoryFocus = `${more.group}:more`;
    control.style.left = `${more.x}%`; control.style.top = `${more.y}%`;
    map.append(control);
  }
  const changePage = (delta: number) => {
    (nav.pages ??= {})[focus.id] = layout.page + delta;
    select(focus.id);
  };
  const pagination = h("div", { class: "mem-plex-pagination" });
  if (layout.pages > 1) {
    const prev = button("Previous titles", () => changePage(-1)); prev.disabled = layout.page === 0;
    const next = button("Next titles", () => changePage(1)); next.disabled = layout.page + 1 === layout.pages;
    prev.dataset.memoryFocus = "page:previous"; next.dataset.memoryFocus = "page:next";
    pagination.append(prev, h("span", { "aria-live": "polite" }, `Page ${layout.page + 1} of ${layout.pages}`), next);
  }
  const panel = thoughtPanel(graph, focus, actions);
  const section = h("section", { class: "mem-map", "aria-label": "Memory map", "data-focus": focus.id, "data-project": graph.nodes.get("project")!.title }, header,
    h("div", { class: "mem-plex" }, h("div", { class: "mem-plex-viewport" }, map),
      panel),
    h("footer", { class: "mem-map-legend" }, h("span", {}, "Explore any title to open it beside the map · Esc closes it"), pagination));
  const lines = () => {
    if (!map.isConnected) return;
    const base = map.getBoundingClientRect();
    svg.setAttribute("width", String(base.width)); svg.setAttribute("height", String(base.height));
    const boxes = new Map<string, DOMRect>();
    for (const el of map.querySelectorAll<HTMLElement>("[data-node]")) boxes.set(el.dataset.node!, el.getBoundingClientRect());
    svg.replaceChildren(); tags.replaceChildren();
    const tagged = new Set<string>();
    const labels: { tag: HTMLElement; at: { x: number; y: number }; segments: LinkSegment[] }[] = [];
    for (const edge of layout.edges) {
      const a = boxes.get(edge.from), b = boxes.get(edge.to);
      if (!a || !b) continue;
      const ax = a.x + a.width / 2, ay = a.y + a.height / 2;
      const bx = b.x + b.width / 2, by = b.y + b.height / 2;
      // Terminate on the boundary nearest the other title, never at a guessed offset.
      const horizontal = Math.abs(bx - ax) > Math.abs(by - ay);
      const x1 = (horizontal ? bx > ax ? a.right : a.left : ax) - base.x;
      const y1 = (horizontal ? ay : by > ay ? a.bottom : a.top) - base.y;
      const x2 = (horizontal ? bx > ax ? b.left : b.right : bx) - base.x;
      const y2 = (horizontal ? by : by > ay ? b.top : b.bottom) - base.y;
      const path = document.createElementNS(svg.namespaceURI, "path");
      let tagX = (x1 + x2) / 2, tagY = (y1 + y2) / 2;
      let segments: LinkSegment[] = [];
      const upper = (focus.kind === "project" && graph.nodes.get(edge.to)?.kind === "group") || (!horizontal && Math.abs(ax - bx) < 2)
        ? routeUpperLink(a, b, [...boxes.values()], base) : null;
      if (upper) {
        path.setAttribute("d", upper.path);
        tagX = upper.tagX; tagY = upper.tagY; segments = upper.segments;
      } else path.setAttribute("d", horizontal ? `M ${x1} ${y1} C ${(x1 + x2) / 2} ${y1}, ${(x1 + x2) / 2} ${y2}, ${x2} ${y2}` : `M ${x1} ${y1} C ${x1} ${(y1 + y2) / 2}, ${x2} ${(y1 + y2) / 2}, ${x2} ${y2}`);
      path.setAttribute("class", `mem-tone-${edge.tone ?? "knowledge"}`); svg.append(path);
      if (focus.kind !== "project" && tagged.has(edge.label)) continue;
      tagged.add(edge.label);
      const tag = h("span", { class: `mem-project-tag mem-tone-${edge.tone ?? "knowledge"}` }, edge.label);
      tags.append(tag);
      labels.push({ tag, at: { x: tagX, y: tagY }, segments });
    }
    // A label sits on its own link, clear of every title and every label placed before it.
    const taken = [...boxes.values(), ...[...map.querySelectorAll<HTMLElement>(".mem-plex-more")].map((el) => el.getBoundingClientRect())].map((r) => ({ left: r.left - base.x, right: r.right - base.x, top: r.top - base.y, bottom: r.bottom - base.y }));
    for (const { tag, at, segments } of labels) {
      const size = { width: tag.offsetWidth, height: tag.offsetHeight };
      const spot = placeTag(at, segments, size, taken);
      tag.style.left = `${spot.x}px`; tag.style.top = `${spot.y}px`;
      taken.push({ left: spot.x - size.width / 2, right: spot.x + size.width / 2, top: spot.y - size.height / 2, bottom: spot.y + size.height / 2 });
    }
  };
  frame = requestAnimationFrame(() => {
    frame = null;
    if (!map.isConnected) return;
    lines(); resize = new ResizeObserver(() => { if (!animations.some((animation) => animation.playState === "running")) lines(); }); resize.observe(map);
    if (sameProject && oldFocus !== focus.id && !window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches) {
      for (const el of map.querySelectorAll<HTMLElement>("[data-node]")) {
        const before = positions.get(el.dataset.node!) ?? positions.get(focus.id);
        if (!before || typeof el.animate !== "function") continue;
        const after = el.getBoundingClientRect();
        const dx = before.x + before.width / 2 - after.x - after.width / 2;
        const dy = before.y + before.height / 2 - after.y - after.height / 2;
        animations.push(el.animate([{ transform: `translate(-50%, -50%) translate(${dx}px, ${dy}px)` }, { transform: "translate(-50%, -50%)" }], { duration: 360, easing: "cubic-bezier(.2,.7,.2,1)" }));
      }
      if (typeof svg.animate === "function") animations.push(svg.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 360 }));
      void Promise.allSettled(animations.map((animation) => animation.finished)).then(() => { if (map.isConnected) lines(); });
    }
    refocus(section, '.mem-plex-focus[aria-current="true"]');
  });
  return section;
}
