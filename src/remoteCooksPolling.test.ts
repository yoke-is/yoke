// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const app = vi.hoisted(() => {
  const state = { role: "host", projects: [{ id: "remote", name: "Pool House iMac", folder: "/Users/me/Plow/agents/pool-house", kitchen: { host: "imac", name: "pool-house" } }], status: new Map<string, unknown>(), beads: new Map<string, unknown>() };
  return { state, call: vi.fn(), render: vi.fn(), swarmPreparing: () => false, statusWriter: (id: string) => (st: unknown) => state.status.set(id, st) };
});
vi.mock('./app', () => app);
vi.mock('./agentPrompts', () => ({ readPrompts: vi.fn(), tipAgents: () => [], leadAgents: () => [], waitingAgents: () => new Set(), waitingNames: () => new Set() }));
beforeEach(() => { vi.resetModules(); app.call.mockReset(); app.render.mockClear(); app.state.role = "host"; app.state.status.clear(); });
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
  expect(app.call).toHaveBeenCalledWith('beads_list', { id: 'remote', known: '' });
  expect(chat.beadClaims.get('remote')?.get('ph-1')).toBe('yoke-ph1');
  task = 'yoke-ph2'; startLights(); await vi.advanceTimersByTimeAsync(LIGHT_MS * BEADS_EVERY);
  expect(chat.beadClaims.get('remote')?.get('ph-1')).toBe('yoke-ph2');
});

it("does not poll remote task facts as a guest", async () => {
  vi.useFakeTimers(); app.state.role = "guest";
  app.state.status.set("remote", { kitchen_id: "r", agents: [] });
  app.call.mockResolvedValue({ kitchen_id: "r", agents: [] });
  const { ensureLights, startLights, LIGHT_MS, BEADS_EVERY } = await import("./statusLights");
  ensureLights(); startLights(); await vi.advanceTimersByTimeAsync(LIGHT_MS * BEADS_EVERY);
  expect(app.call.mock.calls.filter(([cmd]) => cmd === "beads_list")).toHaveLength(0);
});
it("clears stale remote claims quietly when its bead database cannot be read", async () => {
  vi.useFakeTimers(); app.state.status.set("remote", { kitchen_id: "r", agents: [] });
  app.call.mockRejectedValue({ kind: "failed", message: "no beads database found" });
  const { chat } = await import("./chat"); chat.beadClaims.set("remote", new Map([["ph-1", "yoke-old"]]));
  const { ensureLights } = await import("./statusLights"); ensureLights(); await vi.advanceTimersByTimeAsync(0);
  expect(app.call).toHaveBeenCalledWith("beads_list", { id: "remote", known: "" });
  expect(chat.beadClaims.has("remote")).toBe(false);
});
