// Opt-in, read-only design preview. The production Memory view is unchanged.
import './memoryPrototype.css';
import { ArrowLeft, Brain, Layers, MessageSquare, SquareCheckBig } from 'lucide';
import { setView } from '../src/app';
import { button, h } from '../src/dom';
import { icon } from '../src/components/icons';
import { INITIAL_FOCUS, neighborhood, previewGraph, type PreviewNode } from './memoryPrototypeLogic';

const date = (at: number) => new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(at);
const kind = (node: PreviewNode) => node.item ? (node.item.origin === 'saved' ? 'Saved memory' : `${node.kind[0].toUpperCase()}${node.kind.slice(1)} · Found in chat`) : node.kind === 'chat' ? 'Source message' : node.kind === 'epic' ? 'Epic' : 'Task';
const glyph = (node: PreviewNode) => node.kind === 'chat' ? MessageSquare : node.kind === 'epic' ? Layers : node.kind === 'task' ? SquareCheckBig : Brain;

export function installMemoryPrototype() {
  const graph = previewGraph();
  const pane = h('div', { class: 'mp-shell' });
  let focused = INITIAL_FOCUS;
  const history: string[] = [];
  let contextOnly = false;
  let resize: ResizeObserver | null = null;
  let refresh = () => {};

  const select = (id: string) => {
    if (id !== focused) { history.push(focused); focused = id; }
    draw();
    pane.querySelector<HTMLButtonElement>('.mp-active')?.focus({ preventScroll: true });
  };
  const pill = (node: PreviewNode) => button([icon(glyph(node), 12), node.label], () => select(node.id), 'mp-pill');
  const card = (node: PreviewNode, active = false) => {
    const el = button([
      h('span', { class: 'mp-kind' }, kind(node)),
      h('span', { class: 'mp-node-label' }, icon(glyph(node), 13), node.label),
      h('span', { class: 'mp-node-title' }, node.title),
      h('span', { class: 'mp-credit' }, node.credit),
    ], () => select(node.id), `mp-node${active ? ' mp-active' : ''}`);
    el.dataset.node = node.id;
    el.setAttribute('aria-label', `${active ? 'Focused' : 'Focus'} ${node.label}: ${node.title}`);
    if (active) el.setAttribute('aria-current', 'true');
    return el;
  };
  const group = (name: string, nodes: PreviewNode[], empty: string, cls: string) =>
    h('section', { class: cls }, h('h3', {}, name), ...(nodes.length ? nodes.map(node => card(node)) : [h('p', { class: 'mp-empty' }, empty)]));

  function draw(reveal = true) {
    const oldScroll = pane.querySelector<HTMLElement>('.mp-timeline-list')?.scrollTop ?? 0;
    resize?.disconnect();
    const view = neighborhood(graph, focused);
    const back = button([icon(ArrowLeft, 13), 'Back'], () => { focused = history.pop()!; draw(); pane.querySelector<HTMLButtonElement>('.mp-active')?.focus({ preventScroll: true }); }, 'mp-button');
    back.disabled = !history.length;
    const header = h('header', { class: 'mp-head' },
      h('div', {}, h('h1', {}, 'Memory'), h('p', {}, 'Hooli Search · connections and history')),
      h('span', { class: 'mp-preview' }, 'Design preview'), back);
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.classList.add('mp-links');
    svg.setAttribute('aria-hidden', 'true');
    const noContext = view.focus.kind === 'epic' ? 'Top-level epic' : view.focus.kind === 'task' ? 'No parent epic recorded' : 'No task reference recorded';
    const noSource = view.focus.kind === 'chat' ? 'This is the source message' : view.focus.item ? 'No source message recorded' : 'Source chats appear on connected memories';
    const map = h('div', { class: 'mp-map', role: 'region', 'aria-label': 'Focused memory connections' },
      svg,
      group('Task context', view.context, noContext, 'mp-context'),
      group('From chat', view.sources, noSource, 'mp-source'),
      h('section', { class: 'mp-center' }, h('h3', {}, 'In focus'), card(view.focus, true),
        h('p', { class: 'mp-focus-note' }, 'Choose a connected thought to see its neighborhood.')),
      group('Also connected', view.related, 'No other recorded connections', 'mp-related'));
    const mapSection = h('section', { class: 'mp-map-section' },
      h('div', { class: 'mp-section-title' }, h('h2', {}, 'Connections'), h('span', {}, 'One thought, several contexts')),
      map,
      h('p', { class: 'mp-legend' }, h('span', { class: 'mp-line-key' }), 'Task reference / epic membership', h('span', { class: 'mp-line-key mp-dashed' }), 'Source chat', h('span', { class: 'mp-legend-note' }, 'Links use recorded tasks and messages.')));

    const relatedItems = graph.items.filter(item => view.visible.has(`item:${item.id}`));
    const rows = contextOnly ? relatedItems : graph.items;
    const filters = h('div', { class: 'mp-filters', role: 'group', 'aria-label': 'Timeline scope' });
    for (const [label, value, count] of [['All history', false, graph.items.length], ['In this context', true, relatedItems.length]] as const) {
      const toggle = button(`${label} (${count})`, () => { contextOnly = value; draw(false); pane.querySelector<HTMLButtonElement>('.mp-filters [aria-pressed="true"]')?.focus({ preventScroll: true }); }, 'mp-button');
      toggle.setAttribute('aria-pressed', String(contextOnly === value));
      filters.append(toggle);
    }
    const list = h('ol', { class: 'mp-timeline-list', 'aria-label': 'Memory timeline' });
    for (const item of rows) {
      const node = graph.nodes.get(`item:${item.id}`)!;
      const current = node.id === focused;
      const refs = item.beads.map(id => graph.nodes.get(`bead:${id}`)!);
      for (const task of [...refs]) {
        const parent = graph.edges.find(edge => edge.to === task.id && graph.nodes.get(edge.from)?.kind === 'epic');
        if (parent && !refs.some(reference => reference.id === parent.from)) refs.push(graph.nodes.get(parent.from)!);
      }
      if (item.message) refs.push(graph.nodes.get(`chat:${item.message}`)!);
      const hasDate = Number.isFinite(item.at) && item.at > 0;
      const row = h('li', { class: `mp-timeline-row${current ? ' mp-selected' : ''}`, 'data-item': node.id },
        h('time', hasDate ? { datetime: new Date(item.at).toISOString() } : {}, hasDate ? date(item.at) : 'Date not recorded'),
        h('div', { class: 'mp-entry' }, h('div', { class: 'mp-entry-head' }, pill(node), h('span', { class: 'mp-kind' }, kind(node))),
          button(node.title, () => select(node.id), 'mp-entry-title'),
          h('div', { class: 'mp-entry-foot' }, h('span', { class: 'mp-credit' }, node.credit), ...refs.map(pill))));
      list.append(row);
    }
    const newest = button('Newest', () => (list.scrollTop = 0), 'mp-button');
    const timeline = h('section', { class: 'mp-timeline' },
      h('div', { class: 'mp-timeline-head' }, h('div', {}, h('h2', {}, 'Timeline'), h('span', {}, 'Newest first · selecting a row refocuses the map')), filters, newest), list);
    pane.replaceChildren(header, mapSection, timeline);

    const links = () => {
      if (!map.isConnected) return;
      const base = map.getBoundingClientRect();
      svg.setAttribute('width', String(base.width));
      svg.setAttribute('height', String(base.height));
      const scroller = map.querySelector<HTMLElement>('.mp-related');
      const clip = scroller?.getBoundingClientRect();
      const boxes = new Map<string, DOMRect>();
      for (const el of map.querySelectorAll<HTMLElement>('[data-node]')) {
        const box = el.getBoundingClientRect();
        const center = box.y + box.height / 2;
        if (scroller?.contains(el) && clip && (center < clip.top || center > clip.bottom)) continue;
        boxes.set(el.dataset.node!, box);
      }
      svg.replaceChildren(...view.edges.flatMap(edge => {
        const a = boxes.get(edge.from), b = boxes.get(edge.to);
        if (!a || !b) return [];
        const x1 = a.x + a.width / 2 - base.x, y1 = a.y + a.height / 2 - base.y;
        const x2 = b.x + b.width / 2 - base.x, y2 = b.y + b.height / 2 - base.y;
        const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        path.setAttribute('d', `M ${x1} ${y1} C ${x1} ${(y1 + y2) / 2}, ${x2} ${(y1 + y2) / 2}, ${x2} ${y2}`);
        path.setAttribute('class', edge.kind);
        return [path];
      }));
    };
    if (!reveal) list.scrollTop = oldScroll;
    let revealPending = reveal;
    refresh = () => requestAnimationFrame(() => {
      links();
      if (!list.isConnected || !revealPending) return;
      revealPending = false;
      const row = [...list.children].find(el => (el as HTMLElement).dataset.item === focused) as HTMLElement | undefined;
      if (row) {
        const index = [...list.children].indexOf(row);
        const start = list.children[Math.max(0, index - 2)] as HTMLElement;
        list.scrollTop = start.offsetTop;
      }
    });
    map.querySelector('.mp-related')?.addEventListener('scroll', links);
    resize = new ResizeObserver(links);
    resize.observe(map);
    refresh();
  }
  draw();
  const patch = () => {
    const main = document.querySelector<HTMLElement>('main.memory');
    if (!main || main.contains(pane)) return;
    main.classList.add('memory-prototype');
    main.replaceChildren(pane);
    refresh();
  };
  // Keep the existing app chrome and Memory tab while isolating all preview UI in dev/.
  // It lives for the opt-in page, including visits back from Chat or Board.
  const observer = new MutationObserver(patch);
  observer.observe(document.getElementById('app')!, { childList: true, subtree: true });
  setView('memory');
  patch();
}
