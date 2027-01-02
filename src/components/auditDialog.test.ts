// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
import { chat } from "../chat";
import type { Project } from "../logic";
import { auditForm, refreshAudit } from "./auditDialog";

const { call, state, openAgentPanel, agentPanelFor } = vi.hoisted(() => ({
  call: vi.fn(),
  state: { selected: "p", projects: [] as unknown[], status: new Map<string, unknown>() },
  openAgentPanel: vi.fn(),
  agentPanelFor: vi.fn(),
}));
vi.mock("../app", async (actual) => ({ ...(await actual<object>()), call, state, showNotice: vi.fn() }));
vi.mock("./agentPanel", () => ({ openAgentPanel, agentPanelFor }));
vi.mock("./chatView", () => ({ showInChat: vi.fn() }));

const project = { id: "p", name: "Yoke", folder: "/work", kitchen: { host: "local", name: "yoke" } } as Project;
const swarm = { ...project, id: "01M9HVYV5NYG2WAZ2W2D2HCSFW", name: "Dragon Swarm" } as Project;
const agent = (name: string, state: string, role = "eng") => ({ name, role, state, backend: "claude", queue: 0 });
const entry = (over: object) => ({ id: "e1", at: 1, project: "p", kind: "message", action: "DROdio asked Concierge in p", actor: { name: "DROdio", kind: "person" }, credential: "not_recorded", retention: "keep", prev: "", link: "message:m1", ...over });
let entries: object[] = [];
const text = (words: string, host_only = false) => ({ text: { words, host_only } });
let words: unknown = text("Hello");
const settle = () => new Promise((r) => setTimeout(r, 0));
const open = async (...log: object[]) => {
  entries = log;
  const close = vi.fn();
  const el = auditForm(project, close);
  document.body.replaceChildren(el);
  await settle();
  return { el, close, pills: () => [...el.querySelectorAll<HTMLElement>(".agent-pill")].map((x) => x.textContent) };
};

beforeEach(() => {
  vi.clearAllMocks();
  state.projects = [project, swarm];
  state.status = new Map([
    ["p", { agents: [agent("sous", "idle", "sous"), agent("dragon", "busy"), agent("vale", "idle")] }],
    [swarm.id, { agents: [agent("sous", "idle", "sous"), agent("vale", "idle")] }],
  ]);
  call.mockImplementation(async (cmd: string) => cmd === "audit_page" ? { entries, from: 0, total: entries.length, broken_at: null, context: [] }
    : cmd === "audit_log" ? { entries, broken_at: null }
    : cmd === "channels_list" ? { channels: [{ id: "general", name: "General", at: 0 }], placed: {} }
    : cmd === "audit_message" ? words : null);
});

it("shows an agent's words without the marks and tickets agents add for Yoke", async () => {
  words = text("<!-- yoke:needs-answer -->\nShipped.");
  const { el } = await open(entry({ kind: "reply", action: "dragon answered a message", output: "sha256:1" }));
  el.querySelector<HTMLElement>(".audit-show")!.click();
  await settle();
  expect(el.querySelector(".audit-message")?.textContent).toBe("Shipped.");
});

it("marks a message and its answer as the host's own by what the read says, whatever the chat has loaded", async () => {
  const said = '<!-- yoke:imessage {"chat":"c","message":"m"} Private. -->\nBook it';
  const shown = async (read: unknown, over: object) => {
    words = read;
    const { el } = await open(entry(over));
    el.querySelector<HTMLElement>(".audit-show")!.click();
    await settle();
    const row = el.querySelector<HTMLElement>(".audit-message")!;
    return [row.textContent, row.dataset.hostOnly];
  };
  const reply = { kind: "reply", action: "Concierge answered a message", output: "sha256:1" };
  expect(chat.threads.get("p")).toBeUndefined();
  expect(await shown(text(said, true), {})).toEqual(["Book it", ""]);
  expect(await shown(text("Done", true), reply)).toEqual(["Done", ""]);
  expect(await shown(text("Hello"), { link: "message:m2" })).toEqual(["Hello", undefined]);
  // A copy of the thread that doesn't have the message yet.
  chat.threads.set("p", [{ type: "sent", id: "m0", at: 1, to: "p", label: "AD", text: "Earlier" }]);
  expect(await shown(text("Done", true), reply)).toEqual(["Done", ""]);
  chat.threads.delete("p");
});

it("makes no pill of another project's agent, or of a project's name", async () => {
  const there = await open(entry({ action: `DROdio asked Concierge in ${swarm.id}`, agent: "Concierge" }));
  expect(there.pills()).toEqual([]);
  expect(there.el.querySelector(".audit-action")?.textContent).toBe("DROdio asked Concierge in Dragon Swarm");
  const here = await open(entry({}));
  expect(here.pills()).toEqual(["Concierge"]);
  expect(here.el.querySelector(".audit-action")?.textContent).toBe("DROdio asked Concierge");
});

it("leaves a name two projects' agents share as text between agents, where it can't say whose it is", async () => {
  const { pills } = await open(entry({ kind: "agent_message", action: "dragon wrote to vale", actor: { name: "dragon", kind: "agent" }, link: "agent:c1" }));
  expect(pills()).toEqual(["dragon", "dragon"]);
});

it("makes no pill of another project's agent in a reply, a steer or an interruption", async () => {
  const { pills } = await open(
    entry({ action: `DROdio asked Concierge in ${swarm.id}`, link: "message:m1" }),
    entry({ kind: "reply", action: "Concierge answered a message", actor: { name: "Concierge", kind: "agent" }, link: "message:m1" }),
    entry({ kind: "steer", action: `DROdio steered vale in ${swarm.id}`, link: "message:s1" }),
    entry({ kind: "interrupt", action: `DROdio interrupted vale in ${swarm.id}`, link: "message:i1" }),
    // An older entry doesn't say whose vale it was, and both projects have one.
    entry({ kind: "steer", action: "DROdio steered vale", link: "message:s2" }),
    // Nor does a reply whose message the log doesn't hold.
    entry({ kind: "reply", action: "vale answered a message", link: "message:gone" }),
  );
  expect(pills()).toEqual([]);
  const here = await open(entry({ link: "message:m2" }), entry({ kind: "reply", action: "vale answered a message", link: "message:m2" }), entry({ kind: "steer", action: "DROdio steered vale in p", link: "message:s3" }));
  expect(here.pills()).toEqual(["vale", "vale", "Concierge"]);
});

it("makes no pill of a person whose name an agent shares, wherever the entry names them", async () => {
  state.status.set("p", { agents: [agent("Iris", "idle"), agent("vale", "idle"), agent("Iris-2", "idle")] });
  const person = (name: string) => ({ name, kind: "person" });
  const asked = await open(entry({ action: "Iris Chen asked vale in p", actor: person("Iris Chen"), requester: "Iris Chen", agent: "vale", agent_owner: { name: "Iris Ito" }, first_asked_by: "Iris", accountable: "Iris Ode" }));
  expect(asked.pills()).toEqual(["vale", "vale"]);
  expect(asked.el.querySelector(".audit-action")?.textContent).toBe("Iris Chen asked vale");
  expect(asked.el.querySelector(".audit-who")?.textContent).toBe("By Iris Chen · Rvale (Iris Ito's agent) · Task: Not known · First asked by: Iris · AIris Ode");
  const approved = await open(entry({ kind: "approval", action: "DROdio approved vale working on this for Iris Chen", actor: person("DROdio"), requester: "Iris Chen", agent: "vale" }));
  expect(approved.pills()).toEqual(["vale", "vale"]);
  const yolo = await open(entry({ kind: "approval", action: "Approved automatically: Iris answering Iris Chen", actor: { name: "Iris", kind: "agent" }, requester: "Iris Chen", agent: "Iris" }));
  expect(yolo.pills()).toEqual(["Iris", "Iris"]);
  const longer = await open(entry({ action: "Iris asked Iris-2 in p", actor: person("Iris"), requester: "Iris", agent: "Iris-2" }));
  expect(longer.pills()).toEqual(["Iris-2", "Iris-2"]);
  // The sentence can't say which vale is the agent; the line under it does.
  const same = await open(entry({ action: "vale asked vale in p", actor: person("vale"), requester: "vale", agent: "vale" }));
  expect(same.el.querySelector(".audit-action .agent-pill")).toBeNull();
  expect(same.el.querySelector(".audit-who")?.textContent).toBe("By vale · Rvale · Task: Not known · First asked by: Not known · ANot known");
  expect(same.pills()).toEqual(["vale"]);
});

it("keeps the pills of agents that wrote, whoever is Accountable", async () => {
  const { pills } = await open(entry({ kind: "agent_message", action: "dragon wrote to sous", actor: { name: "dragon", kind: "agent" }, agent: "dragon", requester: "dragon", accountable: "dragon", link: "agent:c1" }));
  expect(pills()[0]).toBe("dragon");
  expect(pills().filter((x) => x === "dragon")).toHaveLength(2);
});

it("makes no pill of an agent an Owner offered, from the ask to its end", async () => {
  const bo = { name: "Bo", kind: "person" };
  const offer = { agent: "vale", requester: "Bo" };
  const { el, pills } = await open(
    entry({ ...offer, kind: "request", action: "Bo asked to let their agent vale join", actor: bo, link: "message:o1" }),
    entry({ ...offer, kind: "approval", action: "DROdio approved their agent vale joining for Bo", link: "message:o1" }),
    entry({ ...offer, kind: "denial", action: "DROdio denied their agent vale joining for Bo", link: "message:o2" }),
    entry({ ...offer, kind: "request", action: "Bo asked to let their agent vale join", actor: bo, link: "message:o3" }),
    entry({ ...offer, kind: "withdrawal", action: "Withdrawn: Bo took their agent back", actor: bo, link: "message:o3" }),
    entry({ agent: "vale", kind: "join", action: "Bo brought their own agent vale, which runs on their Mac", actor: bo, link: undefined }),
  );
  expect(el.querySelectorAll(".audit-row")).toHaveLength(6);
  expect(pills()).toEqual([]);
  // The host's own vale keeps its pill, in an entry with no link too.
  const own = await open(
    entry({ agent: "vale", kind: "join", action: "Bo brought their own agent vale, which runs on their Mac", actor: bo, link: undefined }),
    entry({ agent: "vale", kind: "start", action: "Started vale on this Mac's node; Stop it ends it", link: undefined }),
  );
  expect(own.pills()).toEqual(["vale", "vale"]);
});

it("shows a Plow agent's words without its marks too", async () => {
  words = text("<!-- yoke:needs-answer -->\nOn it.");
  const { el } = await open(entry({ kind: "bot", action: "@ap replied", actor: { name: "ap", kind: "agent" }, link: "bot:b1", output: "sha256:1" }));
  el.querySelector<HTMLElement>(".audit-show")!.click();
  await settle();
  expect(el.querySelector(".audit-message")?.textContent).toBe("On it.");
});

it("keeps the pill the person is on true when the agents change, without taking it away", async () => {
  const { el } = await open(entry({ action: "DROdio asked dragon in p" }));
  const pill = el.querySelector<HTMLElement>(".agent-pill")!;
  pill.focus();
  state.status.set("p", { agents: [{ ...agent("dragon", "blocked"), blocked: "permission prompt" }, agent("newcomer", "idle")] });
  refreshAudit();
  expect(document.activeElement).toBe(pill);
  expect(pill.className).toContain("mark-red");
});

it("keeps the pill the person is on true when another project gains an agent by that name", async () => {
  const { el } = await open(entry({ kind: "agent_message", action: "dragon wrote to sage", actor: { name: "oak", kind: "agent" }, link: "agent:c1" }));
  const pill = el.querySelector<HTMLElement>(".agent-pill")!;
  pill.focus();
  state.status.set(swarm.id, { agents: [agent("dragon", "idle")] });
  state.status.set("p", { agents: [{ ...agent("dragon", "blocked"), blocked: "permission prompt" }] });
  refreshAudit();
  expect(document.activeElement).toBe(pill);
  expect(pill.className).toContain("mark-red");
});

it("keeps its pills to the agents' state while open, and makes them once the agents are read", async () => {
  const status = state.status.get("p");
  state.status.delete("p");
  const { el, pills } = await open(entry({ action: "DROdio asked dragon in p" }));
  expect(pills()).toEqual([]);
  state.status.set("p", status);
  refreshAudit();
  expect(pills()).toEqual(["dragon"]);
  const pill = el.querySelector<HTMLElement>(".agent-pill")!;
  expect(pill.className).toContain("mark-green");
  state.status.set("p", { agents: [{ ...agent("dragon", "blocked"), blocked: "permission prompt" }, agent("sous", "idle", "sous"), agent("vale", "idle")] });
  refreshAudit();
  expect(el.querySelector(".agent-pill")!.className).toContain("mark-red");
});

it("offers no Show for an interruption, which has no words", async () => {
  const { el } = await open(entry({ kind: "interrupt", action: "DROdio interrupted dragon" }));
  expect(el.querySelector(".msg-pill")).not.toBeNull();
  expect(el.querySelector(".audit-show")).toBeNull();
});

it("opens an agent's panel from its pill, and leaves one already open as it is", async () => {
  const press = async () => {
    const { el, close } = await open(entry({ action: "DROdio asked dragon in p" }));
    el.querySelector<HTMLElement>(".agent-pill")!.click();
    expect(close).toHaveBeenCalledOnce();
  };
  await press();
  expect(openAgentPanel).toHaveBeenCalledWith(project, "dragon");
  openAgentPanel.mockClear();
  agentPanelFor.mockReturnValue({ project: "p", cook: "dragon" });
  await press();
  expect(openAgentPanel).not.toHaveBeenCalled();
});

it("draws each recorded role as the chat's letter square, before its name", async () => {
  const { el } = await open(entry({ kind: "request", action: "Megan asked dragon", actor: { name: "Megan", kind: "person" }, agent: "dragon", accountable: "DROdio" }));
  const letters = [...el.querySelectorAll<HTMLElement>(".audit-who .arci")];
  expect(letters.map((x) => [x.className, x.getAttribute("aria-label"), x.nextSibling?.textContent])).toEqual([
    ["arci arci-r", "Responsible:", "dragon"],
    ["arci arci-a", "Accountable:", "DROdio"],
  ]);
});

it("shows an Accountable person the log doesn't know as the A and plain words, not as anyone's pill", async () => {
  const { el, pills } = await open(entry({ kind: "request", action: "Megan asked dragon", actor: { name: "Megan", kind: "person" }, agent: "dragon", accountable: "Not known" }));
  const who = el.querySelector(".audit-who")!;
  expect(who.querySelector(".arci-a")?.getAttribute("aria-label")).toBe("Accountable:");
  expect(who.textContent).toBe("By Megan · Rdragon · Task: Not known · First asked by: Not known · ANot known");
  expect(pills()).toEqual(["dragon", "dragon"]);
});

it("reads older entries a page at a time, and the whole log only to download it", async () => {
  const at = (i: number) => entry({ id: `e${i}`, kind: "steer", action: `DROdio steered agent${i} in p`, link: `message:m${i}` });
  const pages: Record<string, unknown> = {
    newest: { entries: [at(3), at(4)], from: 3, total: 5, broken_at: 1, context: [] },
    3: { entries: [at(1), at(2)], from: 1, total: 5, broken_at: 1, context: [] },
    1: { entries: [at(0)], from: 0, total: 5, broken_at: 1, context: [] },
  };
  let fail = false;
  const saved: string[] = [];
  call.mockImplementation(async (cmd: string, args: { before?: number | null; text?: string }) => {
    if (cmd === "audit_page") {
      if (fail) throw { kind: "failed", message: "disk gone" };
      return pages[args.before ?? "newest"];
    }
    if (cmd === "audit_log") return { entries: [0, 1, 2, 3, 4].map(at), broken_at: 1 };
    if (cmd === "audit_download") { saved.push(args.text!); return "log.md"; }
    return { channels: [], placed: {} };
  });
  const { el } = await open();
  const shown = () => [...el.querySelectorAll(".audit-action")].map((x) => x.textContent);
  const older = el.querySelector<HTMLButtonElement>(".audit-older")!;
  expect(shown()).toEqual(["DROdio steered agent4", "DROdio steered agent3"]);
  expect(older.textContent).toBe("Show older entries (3 more)");
  expect(el.querySelector(".error")?.textContent).toContain("from entry 2 of 5");
  expect(call.mock.calls.some(([cmd]) => cmd === "audit_log")).toBe(false);

  fail = true;
  older.click();
  await settle();
  expect(el.textContent).toContain("Couldn't read older entries: disk gone");
  fail = false;
  // Pressed twice, it reads the page once.
  older.click();
  older.click();
  await settle();
  expect(el.textContent).not.toContain("disk gone");
  expect(shown()).toEqual(["DROdio steered agent4", "DROdio steered agent3", "DROdio steered agent2", "DROdio steered agent1"]);
  older.click();
  await settle();
  expect(shown()).toHaveLength(5);
  expect(older.hidden).toBe(true);

  el.querySelector<HTMLElement>(".audit-download")!.click();
  await settle();
  expect(saved[0]).toContain("5 entries, newest first.");
});

it("knows a reply went to another project's agent when its message is on an older page", async () => {
  call.mockImplementation(async (cmd: string) => cmd === "audit_page" ? {
    entries: [entry({ id: "e2", kind: "reply", action: "dragon answered a message", actor: { name: "dragon", kind: "agent" }, link: "message:m1" })],
    from: 1, total: 2, broken_at: null,
    context: [entry({ action: `DROdio asked dragon in ${swarm.id}`, link: "message:m1" })],
  } : { channels: [], placed: {} });
  const { el, pills } = await open();
  expect(el.querySelectorAll(".audit-row")).toHaveLength(1);
  expect(pills()).toEqual([]);
});

it("gives a joining agent no role when the ask to add it is on an older page", async () => {
  const megan = { name: "Megan", kind: "person" };
  call.mockImplementation(async (cmd: string) => cmd === "audit_page" ? {
    entries: [entry({ id: "e2", kind: "withdrawal", action: "Megan withdrew their request", actor: megan, agent: "dragon", link: "ask:1" })],
    from: 1, total: 2, broken_at: null,
    context: [entry({ kind: "request", action: "Megan asked to add dragon", actor: megan, agent: "dragon", link: "ask:1" })],
  } : { channels: [], placed: {} });
  const { el } = await open();
  expect(el.querySelector(".audit-who")?.textContent).toBe("By Megan · Agent dragon · Task: Not known · First asked by: Not known · ANot known");
});
