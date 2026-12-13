// Read-only graph for the Memory design preview, built from the existing demo records.
import { memoryItems, savedItems, creditLine, type Item } from '../src/memoryLogic';
import { beadLabel } from '../src/boardLogic';
import { HOOLI_BEADS, SAVED_MEMORIES, hooliMoments } from './memoryFixture';

export interface PreviewNode {
  id: string;
  kind: Item['category'] | 'task' | 'epic' | 'chat';
  label: string;
  title: string;
  credit: string;
  item?: Item;
  bead?: string;
  message?: string;
}
export interface PreviewGraph {
  nodes: Map<string, PreviewNode>;
  items: Item[];
  edges: { from: string; to: string; kind: 'context' | 'source' }[];
}
export const INITIAL_FOCUS = 'item:mem:crawl-rate-cap';

export function previewGraph(): PreviewGraph {
  const known = new Set(HOOLI_BEADS.map(b => b.id));
  const moments = hooliMoments();
  const items = [...memoryItems(moments, known, 'all'), ...savedItems(SAVED_MEMORIES, known)]
    .sort((a, b) => b.at - a.at || a.id.localeCompare(b.id));
  const nodes = new Map<string, PreviewNode>();
  const edges: PreviewGraph['edges'] = [];
  for (const bead of HOOLI_BEADS) {
    const id = `bead:${bead.id}`;
    nodes.set(id, { id, bead: bead.id, kind: bead.issue_type === 'epic' ? 'epic' : 'task', label: beadLabel(bead.id, bead.issue_type === 'epic'), title: bead.title, credit: 'Recorded task context' });
    if (bead.parent) edges.push({ from: `bead:${bead.parent}`, to: id, kind: 'context' });
  }
  for (const item of items) {
    const id = `item:${item.id}`;
    nodes.set(id, { id, kind: item.category, label: `mem-${item.key ?? item.id}`, title: item.text, credit: creditLine(item), item });
    for (const bead of item.beads) edges.push({ from: `bead:${bead}`, to: id, kind: 'context' });
    if (item.message) {
      const chat = `chat:${item.message}`;
      // The earliest recorded line is the source, rather than an agent's later reply.
      const source = moments.filter(moment => moment.message === item.message).sort((a, b) => a.at - b.at)[0];
      nodes.set(chat, { id: chat, kind: 'chat', label: 'Source chat', title: source?.text ?? 'Source text is not included in the sample', credit: source?.speaker.name ?? 'Author not recorded', message: item.message });
      edges.push({ from: chat, to: id, kind: 'source' });
    }
  }
  return { nodes, items, edges };
}

/** Related means a shared recorded task or source message, never a guessed causal link. */
export function neighborhood(graph: PreviewGraph, id: string) {
  const focus = graph.nodes.get(id);
  if (!focus) throw new Error('Unknown preview node');
  const context = new Set<string>();
  const sources = new Set<string>();
  const related = new Set<string>();
  const addContext = (bead: string) => {
    context.add(`bead:${bead}`);
    const parent = HOOLI_BEADS.find(b => b.id === bead)?.parent;
    if (parent) context.add(`bead:${parent}`);
  };
  if (focus.item) {
    for (const bead of focus.item.beads) addContext(bead);
    if (focus.item.message) sources.add(`chat:${focus.item.message}`);
    for (const item of graph.items) {
      if (item.id !== focus.item.id && (item.beads.some(b => focus.item!.beads.includes(b)) || (item.message && item.message === focus.item.message))) related.add(`item:${item.id}`);
    }
  } else if (focus.bead) {
    const parent = HOOLI_BEADS.find(b => b.id === focus.bead)?.parent;
    if (parent) addContext(parent);
    for (const bead of HOOLI_BEADS) if (bead.parent === focus.bead) related.add(`bead:${bead.id}`);
    for (const item of graph.items) if (item.beads.includes(focus.bead)) related.add(`item:${item.id}`);
  } else if (focus.message) {
    for (const item of graph.items) if (item.message === focus.message) {
      related.add(`item:${item.id}`);
      for (const bead of item.beads) addContext(bead);
    }
  }
  const select = (ids: Set<string>) => [...ids].map(key => graph.nodes.get(key)!);
  const visible = new Set([id, ...context, ...sources, ...related]);
  return { focus, context: select(context), sources: select(sources), related: select(related), visible,
    edges: graph.edges.filter(edge => visible.has(edge.from) && visible.has(edge.to)) };
}
