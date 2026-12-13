// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
const app = vi.hoisted(() => {
  const state = { role: "host", projects: [{ id: "remote", name: "Pool House iMac", folder: "/Users/me/Plow/agents/pool-house", kitchen: { host: "imac", name: "pool-house" } }], status: new Map<string, unknown>() };
  return { state, call: vi.fn(), render: vi.fn(), statusWriter: (id: string) => (st: unknown) => state.status.set(id, st) };
});
vi.mock('./app', () => app);
vi.mock('./agentPrompts', () => ({ readPrompts: vi.fn(), waitingAgents: () => new Set(), waitingNames: () => new Set() }));
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });
it("reads remote task claims initially and refreshes them with the existing polling cadence", async () => {
  vi.useFakeTimers();
  const status = { kitchen_id: 'r', agents: [{ name: 'ph-1', role: 'eng', state: 'busy', active: 'r1' }] };
  app.state.status.set('remote', status);
  let task = 'yoke-ph1';
  app.call.mockImplementation(async (cmd: string) => cmd === 'kitchen_status' ? status : cmd === 'beads_list' ? [{ id: task, title: 'Work', description: '', status: 'in_progress', issue_type: 'task', priority: 2, assignee: 'ph-1', labels: [], dependencies: [], parent: null, created_at: null, updated_at: null, closed_at: null }] : null);
  const { ensureLights, startLights, LIGHT_MS, BEADS_EVERY } = await import('./statusLights');
  const { chat } = await import('./chat');
  ensureLights(); await vi.advanceTimersByTimeAsync(0);
  expect(app.call).toHaveBeenCalledWith('beads_list', { id: 'remote' });
  expect(chat.beadClaims.get('remote')?.get('ph-1')).toBe('yoke-ph1');
  task = 'yoke-ph2'; startLights(); await vi.advanceTimersByTimeAsync(LIGHT_MS * BEADS_EVERY);
  expect(chat.beadClaims.get('remote')?.get('ph-1')).toBe('yoke-ph2');
});
