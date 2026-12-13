import { describe, expect, it } from 'vitest';
import { INITIAL_FOCUS, neighborhood, previewGraph } from './memoryPrototypeLogic';
import { SAVED_MEMORIES } from './memoryFixture';

describe('Memory design preview data', () => {
  it('uses the saved record and its real task, epic and source message', () => {
    const graph = previewGraph();
    const view = neighborhood(graph, INITIAL_FOCUS);
    expect(view.focus.title).toBe(SAVED_MEMORIES.find(m => m.key === 'crawl-rate-cap')!.text);
    expect(view.context.map(n => n.bead).sort()).toEqual(['srch-41', 'srch-44']);
    expect(view.sources.map(n => n.message)).toEqual(['hooli-m06']);
    expect(view.sources[0].title).toBe("Infra can take up to 4x today's crawl rate");
    expect(view.related.map(n => n.item?.id).sort()).toEqual(['m06', 'm07', 'm08', 'm09']);
    expect(view.edges.every(edge => graph.edges.includes(edge))).toBe(true);
    expect(view.edges.every(edge => !(edge.from.startsWith('item:') && edge.to.startsWith('item:')))).toBe(true);
  });
  it('keeps one thought in multiple recorded task contexts', () => {
    const graph = previewGraph();
    const view = neighborhood(graph, 'item:m02');
    expect(view.context.map(node => node.bead).sort()).toEqual(['srch-41', 'srch-42', 'srch-43']);
    expect([...graph.nodes.values()].filter(node => node.item?.id === 'm02')).toHaveLength(1);
    expect(view.edges.filter(edge => edge.kind === 'context' && edge.to === 'item:m02')).toHaveLength(2);
  });
  it('resolves every displayed provenance pill and edge to a fixture node', () => {
    const graph = previewGraph();
    for (const item of graph.items) {
      for (const bead of item.beads) expect(graph.nodes.has(`bead:${bead}`)).toBe(true);
      if (item.message) expect(graph.nodes.has(`chat:${item.message}`)).toBe(true);
    }
    for (const edge of graph.edges) {
      expect(graph.nodes.has(edge.from)).toBe(true);
      expect(graph.nodes.has(edge.to)).toBe(true);
    }
  });
  it('refocuses on task context and keeps unlinked memories in the complete history', () => {
    const graph = previewGraph();
    const view = neighborhood(graph, 'bead:srch-44');
    expect(view.focus.kind).toBe('task');
    expect(view.context.map(n => n.bead)).toEqual(['srch-41']);
    expect(view.related.map(n => n.item?.id)).toContain('mem:crawl-rate-cap');
    expect(graph.items.some(item => item.id === 'm15')).toBe(true);
    expect(view.visible.has('item:m15')).toBe(false);
    expect(graph.items.every((item, i) => !i || graph.items[i - 1].at >= item.at)).toBe(true);
  });
});
