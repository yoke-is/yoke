// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

const { loadProjects, onRender, state } = await import("./app");
const { ensureLights } = await import("./statusLights");
const { chat } = await import("./chat");

it("reads each project's task list once at launch, as soon as its swarm is ready", async () => {
  const project = (id: string, host: string) => ({ id, name: id, folder: `/work/${id}`, kitchen: { host, name: id } });
  const projects = [project("site", "studio"), project("yoke", "imac")];
  const ready = new Map<string, () => void>();
  const lists: string[] = [];
  invoke.mockImplementation(async (cmd: string, args: { id: string; host: string }) => {
    if (cmd === "list_projects") return projects;
    if (cmd === "ensure_project_swarms") {
      await new Promise<void>((done) => ready.set(args.host, done));
      return { projects, ready: projects.filter((p) => p.kitchen.host === args.host), failed: [], blocked: [], message: null };
    }
    if (cmd === "kitchen_status") return { kitchen_id: "k", agents: [] };
    if (cmd === "beads_list") {
      lists.push(args.id);
      // Slow enough that the project on screen is asked for again while its read is out.
      await new Promise((done) => setTimeout(done, 100));
      return { version: "1", beads: [{ id: `${args.id}-1`, title: "Fix it", status: "open", labels: ["blocked"] }] };
    }
    return null;
  });
  // The sidebar asks on every draw.
  onRender(() => ensureLights());
  void loadProjects();
  await vi.waitFor(() => expect([...ready.keys()]).toEqual(["studio", "imac"]));
  expect(state.selected).toBe("site");
  expect(lists).toEqual([]);
  // One Mac's swarms can be ready while another's are still being prepared.
  ready.get("imac")!();
  await vi.waitFor(() => expect(chat.blocked.get("yoke")).toBe(1));
  expect(lists).toEqual(["yoke"]);
  ready.get("studio")!();
  await vi.waitFor(() => expect(chat.blocked.get("site")).toBe(1));
  // Neither later draws nor a read queued behind the first ask again.
  ensureLights();
  await new Promise((done) => setTimeout(done, 150));
  expect(lists).toEqual(["yoke", "site"]);
});
