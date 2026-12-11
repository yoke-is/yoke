// Browser preview of the UI with the Tauri backend mocked: `npm run dev`, then
// open /dev/mock.html. Projects persist in localStorage so add/remove/reload
// can be exercised. `?unreachable=1` makes remote hosts unreachable.
import { mockIPC } from "@tauri-apps/api/mocks";
import type { KitchenStatus, Project } from "../src/logic";

const KEY = "yoke-mock-projects";
const params = new URLSearchParams(location.search);
const unreachable = params.has("unreachable");
// `?slow=1`: kitchen_status takes 1.5s, to exercise late refreshes.
const slow = params.has("slow");

const seed: Project[] = [
  { id: "01SEEDLOCAL", name: "Yoke", folder: "/Users/me/agents/yoke", kitchen: { host: "local", name: "yoke" } },
  { id: "01SEEDREMOTE", name: "Pool House iMac", folder: "/Users/me/agents/pool-house", kitchen: { host: "imac", name: "pool-house" } },
];

const status: KitchenStatus = {
  kitchen_id: "0000000000000000",
  agents: [
    { name: "sous", role: "sous", state: "idle", active: null },
    { name: "app", role: "eng", state: "busy", active: "424d9c61" },
    { name: "mock", role: "eng", state: "busy", active: "a0ec9e61" },
    { name: "reviewer", role: "reviewer", state: "idle", active: null },
  ],
};

const load = (): Project[] => JSON.parse(localStorage.getItem(KEY) ?? "null") ?? seed;
const save = (p: Project[]) => localStorage.setItem(KEY, JSON.stringify(p));
const find = (id: unknown) => load().find((p) => p.id === id);

mockIPC(async (cmd, args) => {
  const a = (args ?? {}) as Record<string, string>;
  switch (cmd) {
    case "list_projects": {
      const p = load();
      save(p);
      return p;
    }
    case "add_project": {
      const p: Project = { id: `01MOCK${Date.now()}`, name: a.name, folder: a.folder, kitchen: { host: a.host, name: a.kitchen } };
      save([...load(), p]);
      return p;
    }
    case "rename_project": {
      save(load().map((p) => (p.id === a.id ? { ...p, name: a.name } : p)));
      return find(a.id);
    }
    case "remove_project":
      save(load().filter((p) => p.id !== a.id));
      return null;
    case "list_kitchens":
      return [{ id: "09d9", name: "yoke", cwd: "/Users/me/agents/yoke", running: true }];
    case "kitchen_status": {
      if (slow) await new Promise((r) => setTimeout(r, 1500));
      const p = find(a.id);
      if (p && p.kitchen.host !== "local" && unreachable) {
        throw { kind: "unreachable", message: `can't reach ${p.kitchen.host}: ssh: connect to host ${p.kitchen.host} port 22: Operation timed out` };
      }
      return status;
    }
    case "has_beads":
      return find(a.id)?.kitchen.host === "local";
    case "plugin:dialog|open":
      return "/Users/me/projects/new-thing";
    default:
      throw { kind: "failed", message: `mock: no handler for ${cmd}` };
  }
});

await import("../src/main");
