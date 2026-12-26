// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const listed = vi.hoisted(() => ({ agents: [] as { id: string; name: string; life: string; at: number }[], backup: null as unknown }));
const app = vi.hoisted(() => ({
  call: vi.fn(async (cmd: string) => {
    if (cmd === "node_backup" && listed.backup instanceof Error) throw listed.backup;
    return cmd === "node_agents" ? structuredClone(listed.agents) : cmd === "node_backup" ? structuredClone(listed.backup) : null;
  }),
  render: vi.fn(),
  showNotice: vi.fn(),
}));
vi.mock("../app", () => app);
vi.mock("../role", () => ({ isGuestIn: () => false }));

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" } } as never;
const reads = () => app.call.mock.calls.filter((c) => c[0] === "node_agents").length;
const settle = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  app.call.mockClear();
  app.render.mockClear();
  listed.agents = [];
  listed.backup = null;
  document.body.replaceChildren();
});
afterEach(() => vi.useRealTimers());

it("reads the node again every 5 seconds while it shows, and redraws only on a change", async () => {
  const { nodeAgents } = await import("./nodeAgents");
  // No agents yet: the section is on the page, hidden, so one started later still shows.
  document.body.append(nodeAgents(p)!);
  await settle();
  expect(reads()).toBe(1);
  expect(document.querySelector<HTMLElement>(".node-agents")!.hidden).toBe(true);
  app.render.mockClear();

  await vi.advanceTimersByTimeAsync(5_000);
  expect(reads()).toBe(2);
  expect(app.render).not.toHaveBeenCalled();

  listed.agents = [{ id: "a1", name: "Atlas", life: "running", at: 1 }];
  await vi.advanceTimersByTimeAsync(5_000);
  expect(reads()).toBe(3);
  expect(app.render).toHaveBeenCalledTimes(1);

  // Closed, it stops reading.
  document.body.replaceChildren();
  await vi.advanceTimersByTimeAsync(15_000);
  expect(reads()).toBe(3);
});

it("draws nothing for a read that leaves the section empty, whether or not the node answered", async () => {
  const { nodeAgents } = await import("./nodeAgents");
  // While the project's swarm is being prepared the read fails, then it answers with no agents.
  app.call.mockImplementationOnce(async () => {
    throw new Error("being prepared");
  });
  document.body.append(nodeAgents(p)!);
  await settle();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(reads()).toBe(2);
  expect(app.render).not.toHaveBeenCalled();

  listed.agents = [{ id: "a1", name: "Atlas", life: "running", at: 1 }];
  await vi.advanceTimersByTimeAsync(5_000);
  expect(app.render).toHaveBeenCalledTimes(1);
});

it("doesn't keep saying Running once the node stops answering", async () => {
  const { nodeAgents } = await import("./nodeAgents");
  listed.agents = [{ id: "a1", name: "Atlas", life: "running", at: 1 }];
  document.body.append(nodeAgents(p)!);
  await settle();
  document.body.replaceChildren(nodeAgents(p)!);
  expect(document.querySelector(".node-agent-state")!.textContent).toBe("Running");

  app.call.mockImplementationOnce(async () => {
    throw new Error("no answer");
  });
  await vi.advanceTimersByTimeAsync(5_000);
  document.body.replaceChildren(nodeAgents(p)!);
  expect(document.querySelector(".node-agent-state")!.textContent).toBe("Node not answering");
  expect(document.querySelector(".node-life.green")).toBeNull();
  // The agent may still run, so its Stop stays.
  expect(document.querySelector(".node-agent-row-stop")).not.toBeNull();
  // One press stops it, so it is drawn red.
  expect(document.querySelector(".node-agent-row-stop")!.classList.contains("danger")).toBe(true);

  await vi.advanceTimersByTimeAsync(5_000);
  document.body.replaceChildren(nodeAgents(p)!);
  expect(document.querySelector(".node-agent-state")!.textContent).toBe("Running");
});

it("still shows a running agent, with Stop, when only the read of its saved work fails", async () => {
  const { nodeAgents } = await import("./nodeAgents");
  listed.agents = [{ id: "a1", name: "Atlas", life: "running", at: 1 }];
  // A stopped node older than this app refuses the request it doesn't know as it does any other.
  listed.backup = new Error("Everything is stopped.");
  nodeAgents(p);
  await settle();
  const el = nodeAgents(p)!;
  expect(el.hidden).toBe(false);
  expect(el.querySelector(".node-agent-state")!.textContent).toBe("Running");
  expect(el.querySelector(".node-agent-row-stop")).not.toBeNull();
  expect(el.querySelector(".node-stale")!.textContent).toContain("couldn't be checked just now");
});

it("says so when the first read of the saved work fails with no agent running, until one is answered", async () => {
  const { nodeAgents } = await import("./nodeAgents");
  listed.backup = new Error("busy");
  document.body.append(nodeAgents(p)!);
  await settle();
  const el = nodeAgents(p)!;
  expect(el.hidden).toBe(false);
  expect(el.querySelector(".node-stale")).not.toBeNull();
  listed.backup = null;
  await vi.advanceTimersByTimeAsync(5_000);
  expect(nodeAgents(p)!.hidden).toBe(true);
});

it("still says the saved work couldn't be checked when the node then answers nothing at all", async () => {
  const { nodeAgents } = await import("./nodeAgents");
  listed.backup = new Error("busy");
  document.body.append(nodeAgents(p)!);
  await settle();
  app.call.mockImplementationOnce(async () => {
    throw new Error("no answer");
  });
  await vi.advanceTimersByTimeAsync(5_000);
  expect(reads()).toBe(2);
  const el = nodeAgents(p)!;
  expect(el.hidden).toBe(false);
  expect(el.querySelector(".node-stale")).not.toBeNull();
});

it("shows the question, and says the agents didn't answer, when only the read of the agents fails", async () => {
  const { nodeAgents } = await import("./nodeAgents");
  listed.backup = { ask: "https://example.com/x.git" };
  app.call.mockImplementationOnce(async () => {
    throw new Error("no answer");
  });
  nodeAgents(p);
  await settle();
  const el = nodeAgents(p)!;
  expect(el.hidden).toBe(false);
  expect(el.querySelector(".node-backup")!.textContent).toContain("https://example.com/x.git");
  expect(el.querySelector(".node-stale")!.textContent).toBe("The agents on this Mac's node couldn't be listed just now. They are read again every few seconds.");
});

it("draws nothing when neither first read is answered, as while the project is being prepared", async () => {
  const { nodeAgents } = await import("./nodeAgents");
  listed.backup = new Error("being prepared");
  app.call.mockImplementationOnce(async () => {
    throw new Error("being prepared");
  });
  nodeAgents(p);
  await settle();
  expect(nodeAgents(p)!.hidden).toBe(true);
});

it("keeps what isn't backed up, as out of date, once the node isn't running", async () => {
  const { nodeAgents } = await import("./nodeAgents");
  listed.backup = { not_saved: [{ task: "t-1", name: "Atlas", why: "Not yet." }] };
  document.body.append(nodeAgents(p)!);
  await settle();
  expect(nodeAgents(p)!.querySelector(".node-stale")).toBeNull();
  listed.backup = null;
  await vi.advanceTimersByTimeAsync(5_000);
  const el = nodeAgents(p)!;
  expect(el.hidden).toBe(false);
  expect(el.querySelector(".node-not-saved")!.textContent).toContain("Not backed up t-1");
  expect(el.querySelector(".node-stale")).not.toBeNull();
  listed.backup = { not_saved: [] };
  await vi.advanceTimersByTimeAsync(5_000);
  expect(nodeAgents(p)!.hidden).toBe(true);
});

it("keeps the question and what isn't backed up when a later read of the saved work fails", async () => {
  const { nodeAgents } = await import("./nodeAgents");
  listed.agents = [{ id: "a1", name: "Atlas", life: "running", at: 1 }];
  listed.backup = { ask: "https://example.com/x.git", not_saved: [{ task: "t-1", name: "Atlas", why: "Not yet." }] };
  document.body.append(nodeAgents(p)!);
  await settle();
  listed.backup = new Error("busy");
  await vi.advanceTimersByTimeAsync(5_000);
  expect(reads()).toBe(2);
  const el = nodeAgents(p)!;
  expect(el.querySelector(".node-backup")!.textContent).toContain("https://example.com/x.git");
  expect(el.querySelector(".node-not-saved")!.textContent).toContain("Not backed up t-1");
  expect(el.querySelector(".node-stale")).not.toBeNull();
  expect(el.querySelector(".node-agent-state")!.textContent).toBe("Running");
});

it("leaves its next read alone once the page is gone, as after a test file's environment is torn down", async () => {
  const { nodeAgents } = await import("./nodeAgents");
  document.body.append(nodeAgents(p)!);
  await settle();
  expect(reads()).toBe(1);

  vi.stubGlobal("document", undefined);
  try {
    await expect(vi.advanceTimersByTimeAsync(5_000)).resolves.not.toThrow();
  } finally {
    vi.unstubAllGlobals();
  }
  expect(reads()).toBe(1);
});

it("asks about a public remote with no agent running, sends the answer for that remote, and offers its undo", async () => {
  const { nodeAgents } = await import("./nodeAgents");
  const remote = "https://github.com/o/r.git";
  listed.backup = { ask: remote, not_saved: [{ task: "t-1", name: "Atlas", why: "You haven't said yet." }] };
  nodeAgents(p);
  await settle();
  const el = nodeAgents(p)!;
  expect(el.hidden).toBe(false);
  expect(el.querySelector(".node-backup p")!.textContent).toContain(`${remote} as they work? Check the address: anyone may be able to read it, or an agent may have set it. Any commits of yours it is built on go too. Recommended`);
  expect(el.querySelector(".node-not-saved")!.textContent).toBe("Not backed up t-1 (Atlas). You haven't said yet.");
  const buttons = () => [...nodeAgents(p)!.querySelectorAll<HTMLButtonElement>(".node-backup button")];
  expect(buttons().map((b) => b.textContent)).toEqual(["Save them there", "Don't save"]);

  listed.backup = { public: remote, not_saved: [] };
  buttons()[0].click();
  await settle();
  expect(app.call).toHaveBeenCalledWith("node_backup_public", { id: "p", remote, allow: true });
  expect(buttons().map((b) => b.textContent)).toEqual(["Stop saving"]);
  buttons()[0].click();
  await settle();
  expect(app.call).toHaveBeenCalledWith("node_backup_public", { id: "p", remote, allow: false });
});

it("says where work is saved with no question asked, and offers to stop it", async () => {
  const { nodeAgents } = await import("./nodeAgents");
  const remote = "git@github.com:o/r.git";
  listed.backup = { ask: null, refused: null, public: null, saved: remote, not_saved: [] };
  nodeAgents(p);
  await settle();
  const el = nodeAgents(p)!;
  expect(el.hidden).toBe(false);
  expect(el.querySelector(".node-backup p")!.textContent).toBe(`What is committed in agents' folders is saved to ${remote}, with any commits of yours it is built on.`);
  const [stop, ...more] = el.querySelectorAll<HTMLButtonElement>(".node-backup button");
  expect(stop.textContent).toBe("Stop saving");
  expect(more).toEqual([]);
  stop.click();
  await settle();
  expect(app.call).toHaveBeenCalledWith("node_backup_public", { id: "p", remote, allow: false });
});

it("keeps the question open when the answer couldn't be saved", async () => {
  const { nodeAgents } = await import("./nodeAgents");
  listed.backup = { ask: "https://github.com/o/r.git" };
  nodeAgents(p);
  await settle();
  const el = nodeAgents(p)!;
  const [yes] = el.querySelectorAll<HTMLButtonElement>(".node-backup button");
  app.call.mockImplementationOnce(async () => {
    throw { message: "Not confirmed with Touch ID or your password." };
  });
  yes.click();
  await settle();
  expect(app.showNotice).toHaveBeenCalledWith("Your choice wasn't saved: Not confirmed with Touch ID or your password.");
  expect(yes.disabled).toBe(false);
  expect(nodeAgents(p)!.querySelectorAll(".node-backup button")).toHaveLength(2);
});
