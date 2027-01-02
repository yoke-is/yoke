// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Project } from "./logic";

const invoke = vi.hoisted(() => vi.fn());
const pick = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: pick }));
vi.mock("./chat", () => ({ loadThreads: vi.fn(), ensureBeadIds: vi.fn() }));
vi.mock("./components/team", () => ({ noteLatest: vi.fn() }));
vi.mock("./components/toast", () => ({ toast: vi.fn() }));
const stored = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => void stored.set(k, v), removeItem: (k: string) => void stored.delete(k) });
const { state, addProject, loadProjects, refreshProject } = await import("./app");
const { SETUP_PENDING, resumeSetup, setupView, startSetup } = await import("./setup");

/** This Mac's projects as the app keeps them, one more for each command that makes one. */
let made: Project[] = [];
/** Holds a command that makes a project until it is called. */
let hold: Promise<void> | null = null;
let release = () => {};
/** List reads held by `holdLists`. */
let reads: (() => void)[] = [];
const project = (name: string, folder = `/Users/me/Projects/${name}`): Project => ({ id: name.toLowerCase(), name, folder, kitchen: { host: "local", name: name.toLowerCase() } }) as Project;

beforeEach(() => {
  made = [];
  hold = null;
  stored.clear();
  pick.mockReset().mockResolvedValue("/Users/me/shop");
  invoke.mockReset().mockImplementation(async (cmd: string, a: { name?: string; folder?: string }) => {
    if (cmd === "setup_status") return ["kitchen", "bd", "claude", "tmux", "sign_in"].map((id) => ({ id, done: true, detail: "" }));
    if (cmd === "list_projects" || cmd === "ensure_project_swarms") return [...made];
    if (cmd === "setup_open" || cmd === "add_project") {
      await hold;
      const p = project(a.name || a.folder!.split("/").pop()!, a.folder);
      made.push(p);
      return p;
    }
    return {};
  });
  Object.assign(state, { role: "host", projects: [], joined: [], selected: null, loaded: false, setup: false, mode: { kind: "view" }, notice: null });
});

// Setup and the app remember what is under way: each test ends with nothing left running.
afterEach(async () => {
  release();
  invoke.mockImplementation(async (cmd: string) => (cmd === "list_projects" || cmd === "ensure_project_swarms" ? [...made] : {}));
  for (const answer of reads) answer();
  reads = [];
  await settled();
});

const buttons = () => [...setupView().querySelectorAll<HTMLButtonElement>(".actions button")];
/** The main button of setup's last row, which finishes it. */
const finish = () => [...setupView().querySelectorAll(".actions")].at(-1)!.querySelector<HTMLButtonElement>(".btn")!;
const labels = () => buttons().map((b) => b.textContent);
const names = () => made.map((p) => p.name);
const settled = () => new Promise((r) => setTimeout(r, 20));
const add = (name: string) => addProject({ name, folder: "", host: "local", kitchen: "" });

it("a project added from the Add form during setup is the one setup opens", async () => {
  await loadProjects();
  await startSetup();
  state.mode = { kind: "add" };
  expect(await add("Launch")).toBeNull();
  await settled();
  expect(finish().textContent).toBe("Open Launch");
  finish().click();
  await settled();
  expect(names()).toEqual(["Launch"]);
  expect([state.setup, state.selected, stored.has(SETUP_PENDING)]).toEqual([false, "launch", false]);
});

it("a setup that comes back after its project was saved opens that project", async () => {
  made = [project("Launch")];
  stored.set(SETUP_PENDING, "1");
  await Promise.all([loadProjects(), resumeSetup()]);
  finish().click();
  await settled();
  expect(names()).toEqual(["Launch"]);
  expect([state.setup, state.selected]).toEqual([false, "launch"]);
});

it("going back while the first project is being made leaves only that one", async () => {
  await loadProjects();
  await startSetup();
  hold = new Promise((r) => (release = r));
  finish().click();
  await settled();
  expect(buttons().every((b) => b.disabled)).toBe(true);
  // ⌘N still opens the Add form.
  state.mode = { kind: "add" };
  const second = add("Launch");
  await settled();
  release();
  expect(await second).toMatchObject({ kind: "busy" });
  await settled();
  expect(names()).toEqual(["shop"]);
});

it("setup waits for a project the Add form is still making, then opens it", async () => {
  await loadProjects();
  await startSetup();
  hold = new Promise((r) => (release = r));
  const first = add("Launch");
  finish().click();
  await settled();
  expect(setupView().querySelector(".error")!.textContent).toContain("Another project is still being added");
  release();
  expect(await first).toBeNull();
  await settled();
  expect([names(), finish().textContent, setupView().querySelector(".error")]).toEqual([["Launch"], "Open Launch", null]);
});

/** Holds each `list_projects` from now on: calling one answers it with the list as it was when it began. */
function holdLists() {
  const now = invoke.getMockImplementation()!;
  invoke.mockImplementation((cmd: string, a: object) => {
    if (cmd !== "list_projects") return now(cmd, a);
    const list = [...made];
    return new Promise((r) => reads.push(() => r(list)));
  });
}

it("setup knows a project just added before the list has been read again", async () => {
  await loadProjects();
  await startSetup();
  holdLists();
  expect(await add("Launch")).toBeNull();
  expect(reads).toHaveLength(1);
  finish().click();
  await settled();
  expect(names()).toEqual(["Launch"]);
  expect([state.setup, state.selected]).toEqual([false, "launch"]);
});

it("setup started again knows the project it just made when the list couldn't be read again", async () => {
  await loadProjects();
  await startSetup();
  const now = invoke.getMockImplementation()!;
  invoke.mockImplementation((cmd: string, a: object) => (cmd === "list_projects" ? Promise.reject({ kind: "failed", message: "timed out" }) : now(cmd, a)));
  finish().click();
  await settled();
  expect([names(), state.setup]).toEqual([["shop"], false]);
  pick.mockResolvedValue("/Users/me/other");
  await startSetup();
  finish().click();
  await settled();
  expect(names()).toEqual(["shop"]);
});

it("a list read from before the project was added doesn't take it out again", async () => {
  made = [project("Theirs")];
  state.joined = [{ room: "theirs" }] as never;
  await loadProjects();
  await startSetup();
  holdLists();
  // Coming back to the window reads the joined project's status, then the list.
  const refresh = refreshProject("theirs");
  await settled();
  expect(await add("Launch")).toBeNull();
  await settled();
  expect(reads).toHaveLength(2);
  reads[1]();
  await settled();
  reads[0]();
  await refresh;
  expect(finish().textContent).toBe("Open Launch");
});

it("the folder window makes no second project when one was added while it was open", async () => {
  await loadProjects();
  await startSetup();
  let choose!: (folder: string) => void;
  pick.mockReturnValue(new Promise((r) => (choose = r)));
  finish().click();
  await add("Launch");
  await settled();
  choose("/Users/me/shop");
  await settled();
  expect(names()).toEqual(["Launch"]);
});

it("pressed twice, setup makes one project", async () => {
  await loadProjects();
  await startSetup();
  finish().click();
  finish().click();
  await settled();
  expect(names()).toEqual(["shop"]);
});

it("a project this Mac joined isn't its own: setup still makes the first", async () => {
  made = [project("Theirs")];
  state.joined = [{ room: "theirs" }] as never;
  await loadProjects();
  await startSetup();
  finish().click();
  await settled();
  expect(names()).toEqual(["Theirs", "shop"]);
});

it("waits for the project list before offering to make one", async () => {
  await startSetup();
  expect(finish().disabled).toBe(true);
  await loadProjects();
  expect(finish().disabled).toBe(false);
});

it("a project made without agents is the one setup keeps: it opens it or starts its agents, and makes no other", async () => {
  made = [{ ...project("Launch"), kitchen: { host: "local", name: "no-swarm:launch" } }];
  await loadProjects();
  await startSetup();
  expect(labels()).toEqual(["Open Launch", "Start agents in Launch", "Skip"]);
  // Why they didn't start still shows, though the project is there.
  const now = invoke.getMockImplementation()!;
  invoke.mockImplementation((cmd: string, a: object) => (cmd === "give_own_team" ? Promise.reject({ kind: "failed", message: "Claude is signed out." }) : now(cmd, a)));
  buttons().find((b) => b.textContent === "Start agents in Launch")!.click();
  await settled();
  expect(setupView().querySelector(".error")!.textContent).toBe("Agents didn't start in Launch: Claude is signed out. ");
  expect(names()).toEqual(["Launch"]);
});

it("offers a project without agents only while there is none, once the list is read", async () => {
  await startSetup();
  const make = () => buttons().find((b) => b.textContent === "Make a project without agents");
  expect(make()!.disabled).toBe(true);
  await loadProjects();
  expect(make()!.disabled).toBe(false);
  await add("Launch");
  expect(make()).toBeUndefined();
});
