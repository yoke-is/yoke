// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
type Asked = { id: string; have: Record<string, string> };
const app = vi.hoisted(() => ({
  call: vi.fn(), render: vi.fn(), refreshProject: vi.fn(), setView: vi.fn(), select: vi.fn(), showNotice: vi.fn(),
  state: { role: "host", joined: [] as unknown[], projects: [] as unknown[], selected: "p", mode: { kind: "view" }, view: "chat", status: new Map(), beads: new Map(), rooms: new Map() },
}));
vi.mock("../app", () => app);
const openLive = vi.hoisted(() => vi.fn());
vi.mock("./liveView", () => ({ openLive, liveCook: () => null, liveView: () => null }));

const project = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" }, chief: "AD" };
const agent = (name: string, state = "busy", role = "cook") => ({ name, role, backend: "claude", state, active: state === "busy" ? "t1" : null });
const image = "data:image/jpeg;base64,/9j/4AAQ";
const saved = (name: string, minutesAgo: number, words = `${name}'s page`, stamp = "1-1") => ({ agent: name, stamp, at: Date.now() - minutesAgo * 60_000, new: { words, image } });

beforeEach(() => {
  vi.useFakeTimers({ now: 1_800_000_000_000 });
  app.state.projects = [project];
  app.state.status.set("p", { kitchen_id: "k", agents: [agent("sous", "busy", "sous"), agent("Atlas"), agent("Birch"), agent("Moss"), agent("Wren", "idle")] });
});
afterEach(() => {
  document.body.replaceChildren();
  app.state.joined = [];
  vi.useRealTimers();
  // The last test's draw would open its panel again on this one's first redraw.
  app.render.mockReset();
  app.state.status.clear();
  vi.clearAllMocks();
  vi.resetModules();
});

/** Opens the panel from its button and draws it on the page, as main.ts does on each redraw. */
async function opened() {
  const { agentsPanel } = await import("./agentsPanel");
  const { agentPanel } = await import("./agentPanel");
  const draw = () => {
    const panel = agentPanel(project as never);
    document.body.replaceChildren(...(panel ? [panel] : []));
    return panel!;
  };
  app.render.mockImplementation(draw);
  agentsPanel(project as never).querySelector<HTMLButtonElement>(".panel-pictures")!.click();
  await vi.advanceTimersByTimeAsync(0);
  return () => document.querySelector<HTMLElement>(".side-panel")!;
}
const words = (el: HTMLElement) => [...el.querySelectorAll(".picture-words")].map((x) => x.textContent);
const asked = () => app.call.mock.calls.filter(([cmd]) => cmd === "progress_pictures").map(([, args]) => args as Asked);

it("shows each agent's picture, newest first, and names the agents working without one", async () => {
  app.call.mockImplementation(async (cmd: string) => (cmd === "progress_pictures" ? [saved("Birch", 26), saved("Atlas", 4), saved("Gone", 1)] : null));
  const panel = await opened();
  expect(words(panel())).toEqual(["Atlas's page", "Birch's page"]);
  expect([...panel().querySelectorAll(".picture-head .muted")].map((x) => x.textContent)).toEqual(["4 min ago", "26 min ago"]);
  expect(panel().querySelector<HTMLImageElement>(".picture img")!.src).toBe(image);
  expect(panel().querySelector(".pictures-without")!.textContent).toBe("Working, with no picture: Moss");
});

it("reads again every 15 seconds by itself, asking only for what changed, and stops once closed", async () => {
  let next: unknown[] = [saved("Atlas", 4, "First try", "1-1"), saved("Birch", 9, "Icons", "2-2")];
  app.call.mockImplementation(async (cmd: string) => (cmd === "progress_pictures" ? next : null));
  const panel = await opened();
  expect(asked()).toEqual([{ id: "p", have: {} }]);
  next = [saved("Atlas", 0, "Second try", "3-3"), { ...saved("Birch", 9, "Icons", "2-2"), new: null }];
  await vi.advanceTimersByTimeAsync(14_000);
  expect(words(panel())).toEqual(["First try", "Icons"]);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(asked()[1]).toEqual({ id: "p", have: { Atlas: "1-1", Birch: "2-2" } });
  expect(words(panel())).toEqual(["Second try", "Icons"]);
  panel().querySelector<HTMLButtonElement>(".side-panel-close")!.click();
  expect(document.querySelector(".side-panel")).toBeNull();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(asked()).toHaveLength(2);
});

it("opens an agent's live view, where a typed line reaches it, from under its picture", async () => {
  app.call.mockImplementation(async (cmd: string) => (cmd === "progress_pictures" ? [saved("Atlas", 4)] : null));
  const panel = await opened();
  [...panel().querySelectorAll("button")].find((b) => b.textContent === "Write to Atlas")!.click();
  expect(openLive).toHaveBeenCalledWith(project, "Atlas");
});

it("keeps the pictures it has when a read fails, says so, and doesn't ask again while one is out", async () => {
  app.call.mockImplementation(async (cmd: string) => (cmd === "progress_pictures" ? [saved("Atlas", 4)] : null));
  const panel = await opened();
  let fail = (_: unknown) => {};
  app.call.mockImplementation((cmd: string) => (cmd === "progress_pictures" ? new Promise((_, no) => { fail = no; }) : Promise.resolve(null)));
  await vi.advanceTimersByTimeAsync(45_000);
  expect(asked()).toHaveLength(2);
  fail({ kind: "unreachable" });
  await vi.advanceTimersByTimeAsync(0);
  expect(panel().querySelector(".pictures-note")!.textContent).toBe("Couldn't read the pictures from this project. Trying again every few seconds.");
  expect(words(panel())).toEqual(["Atlas's page"]);
});

it("keeps the pictures of a Mac whose agents can't be listed any more", async () => {
  app.call.mockImplementation(async (cmd: string) => (cmd === "progress_pictures" ? [saved("Atlas", 4), saved("Birch", 9)] : null));
  const panel = await opened();
  app.state.status.set("p", { kind: "unreachable", message: "can't reach imac" });
  app.call.mockImplementation(async (cmd: string) => { if (cmd === "progress_pictures") throw { kind: "unreachable" }; return null; });
  await vi.advanceTimersByTimeAsync(15_000);
  expect(words(panel())).toEqual(["Atlas's page", "Birch's page"]);
  expect(panel().querySelector(".pictures-note")!.textContent).toContain("Couldn't read the pictures from this project.");
  // Listed again without Birch, whose picture then goes.
  app.state.status.set("p", { kitchen_id: "k", agents: [agent("Atlas")] });
  await vi.advanceTimersByTimeAsync(15_000);
  expect(words(panel())).toEqual(["Atlas's page"]);
});

it("calls no agent working while the agents can't be listed, though their pictures can be read", async () => {
  app.call.mockImplementation(async (cmd: string) => (cmd === "progress_pictures" ? [saved("Atlas", 4)] : null));
  const panel = await opened();
  const pill = () => panel().querySelector<HTMLElement>(".picture-head > :first-child")!.outerHTML;
  const { agents } = await import("../agents");
  const { chat } = await import("../chat");
  agents.briefs.set("p", { tickets: { t1: "yoke-7 Draw the page" } } as never);
  chat.beadIds.set("p", new Set(["yoke-7"]));
  app.render();
  await vi.advanceTimersByTimeAsync(15_000);
  const working = pill();
  const foot = () => panel().querySelector(".picture-foot")!.textContent;
  expect(foot()).toContain("yoke-7");
  expect(panel().querySelector(".pictures-without")!.textContent).toContain("Birch");
  app.state.status.set("p", { kind: "not_running", message: "The swarm isn't running." });
  await vi.advanceTimersByTimeAsync(15_000);
  expect(words(panel())).toEqual(["Atlas's page"]);
  expect(panel().querySelector(".pictures-without")).toBeNull();
  expect(pill()).not.toBe(working);
  expect(pill()).not.toMatch(/working|busy/i);
  expect(foot()).toBe("Write to Atlas");
  expect(panel().querySelector(".pictures-note")!.textContent).toBe("Can't tell what the agents in this project are doing right now.");
});

it.each([["a picture", true], ["none", false]])("says it can't list the agents when it never could, with %s saved, and not that there are no pictures", async (_, some) => {
  app.call.mockImplementation(async (cmd: string) => (cmd === "progress_pictures" ? (some ? [saved("Atlas", 4)] : []) : null));
  app.state.status.delete("p");
  const panel = await opened();
  expect(panel().querySelector(".side-panel-body")!.textContent).toBe("Reading the latest pictures…");
  app.state.status.set("p", { kind: "not_running", message: "The swarm isn't running." });
  app.render();
  expect(panel().querySelector(".side-panel-body")!.textContent).toBe("Can't tell what the agents in this project are doing right now.");
});

it("stops its timer as it closes", async () => {
  app.call.mockResolvedValue([]);
  const panel = await opened();
  const { polling } = await import("./previewPoll");
  expect(polling("pictures")).toBe(true);
  panel().querySelector<HTMLButtonElement>(".side-panel-close")!.click();
  expect(polling("pictures")).toBe(false);
});

it("lists the agents on the person's other Macs too", async () => {
  const mac = { id: "m", name: "imac", folder: "/y", kitchen: { host: "imac", name: "yoke" }, chief: "AD", remote_agent: true };
  const { isRemoteAgent } = await import("../logic");
  expect(isRemoteAgent(mac as never)).toBe(true);
  app.state.projects = [project, mac];
  app.state.status.set("m", { kitchen_id: "k2", agents: [agent("Cedar")] });
  app.call.mockImplementation(async (cmd: string, args: Asked) => (cmd !== "progress_pictures" ? null : args.id === "m" ? [saved("Cedar", 1)] : [saved("Atlas", 4)]));
  const panel = await opened();
  expect(words(panel())).toEqual(["Cedar's page", "Atlas's page"]);
});

it("draws this Mac's pictures while another Mac's read is out, and calls no agent pictureless until its Mac is read", async () => {
  app.state.projects = [project, { id: "m", name: "imac", folder: "/y", kitchen: { host: "imac", name: "yoke" }, chief: "AD", remote_agent: true }];
  app.state.status.set("m", { kitchen_id: "k2", agents: [agent("Cedar")] });
  const held = () => {
    let resolve!: (x: unknown) => void, reject!: (x: unknown) => void;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
  };
  const here = held(), there = held();
  app.call.mockImplementation((cmd: string, args: Asked) => (cmd !== "progress_pictures" ? Promise.resolve(null) : args.id === "m" ? there.promise : here.promise));
  const panel = await opened();
  expect(panel().querySelector(".side-panel-body")!.textContent).toBe("Reading the latest pictures…");
  here.resolve([saved("Atlas", 4)]);
  await vi.advanceTimersByTimeAsync(0);
  expect(words(panel())).toEqual(["Atlas's page"]);
  expect(panel().querySelector(".pictures-without")!.textContent).toBe("Working, with no picture: Birch, Moss");
  there.reject({ kind: "unreachable" });
  await vi.advanceTimersByTimeAsync(0);
  expect(panel().querySelector(".pictures-note")!.textContent).toContain("Couldn't read the pictures from imac.");
  expect(panel().querySelector(".pictures-without")!.textContent).toBe("Working, with no picture: Birch, Moss");
});

/** Makes this person someone invited to the project. */
const invited = (access: string, admitted = true) => { app.state.joined = [{ room: "p", name: "Ana", connected: true, host_online: true, admitted, access, removed: false }]; };

it("shows an invited Owner the pictures the host's app sends, with no way to write to an agent there", async () => {
  invited("owner");
  app.call.mockImplementation(async (cmd: string) => (cmd === "room_pictures" ? [saved("Atlas", 4)] : null));
  const panel = await opened();
  expect(app.call).toHaveBeenCalledWith("room_pictures", { id: "p", have: {} });
  expect(asked()).toEqual([]);
  expect(words(panel())).toEqual(["Atlas's page"]);
  expect(panel().textContent).not.toContain("Write to");
  app.call.mockImplementation(async (cmd: string) => { if (cmd === "room_pictures") throw { kind: "room", message: "The owner's Yoke has to be open and online to share the agents' pictures." }; return null; });
  await vi.advanceTimersByTimeAsync(15_000);
  expect(panel().querySelector(".pictures-note")!.textContent).toBe("The owner's Yoke has to be open and online to share the agents' pictures.");
  expect(words(panel())).toEqual(["Atlas's page"]);
  // Made a Collaborator with the panel open, they see no more of it.
  invited("collaborator");
  app.render();
  expect(document.querySelector(".side-panel")).toBeNull();
});

it.each([["lead", true], ["collaborator", true], ["viewer", true], ["owner", false]])("offers no pictures to an invited %s (let in: %s)", async (access, admitted) => {
  invited(access, admitted);
  const { agentsPanel } = await import("./agentsPanel");
  expect(agentsPanel(project as never).querySelector(".panel-pictures")).toBeNull();
});
