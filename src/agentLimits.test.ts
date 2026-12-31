// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { accountsSection, type AccountView } from "./accounts";
import { agentLimits, agentLimitsList, codexElsewhere } from "./agentLimits";
import type { AgentState, KitchenStatus, Project } from "./logic";

const NOW = 1_000_000;
const HOUR = 3600;
const DAY = 24 * HOUR;
type Meter = NonNullable<AccountView["meter"]>;

const account = (id: string, provider: "claude" | "codex", label: string, meter: Meter | null, over: Partial<AccountView> = {}): AccountView =>
  ({ id, provider, label, dir: id.endsWith("-default") ? "" : `/a/${id}`, expected_email: null, logged_in: true, email: null, warning: null, meter, tap: false, pending: false, ...over });
const meter = (source: Meter["source"], windows: [string, number, number][], as_of = NOW): Meter =>
  ({ windows: windows.map(([name, used_percent, left]) => ({ name, used_percent, resets_at: NOW + left })), plan: null, as_of, source });
const agent = (name: string, backend: string | null, over: Partial<AgentState> = {}): AgentState => ({ name, role: "eng", state: "busy", active: null, backend, ...over });
const project = (id: string, name: string, host = "local"): Project => ({ id, name, folder: "/p", chief: "AD", kitchen: { host, name: "k" } });
const status = (...agents: AgentState[]): KitchenStatus => ({ kitchen_id: "k", agents });

const yoke = project("y", "Yoke");
const claude = account("claude-default", "claude", "This Mac's Claude login", meter("kitchen", [["5h", 62.4, 2 * HOUR], ["7d", 41, 3 * DAY]]));
const codex = account("codex-default", "codex", "This Mac's Codex login", meter("codex log", [["7d", 12, 5 * DAY]]));
const rowsOf = (agents: AgentState[], accounts: AccountView[], p = yoke) => agentLimits([p], new Map([[p.id, status(...agents)]]), {}, accounts, NOW).rows;

describe("agentLimits", () => {
  it("shows a Claude agent its login's limits and when each resets", () => {
    const [r] = rowsOf([agent("ada", "claude")], [claude, codex]);
    expect([r.name, r.project, r.kind?.label, r.account]).toEqual(["ada", "Yoke", "Claude Code", "This Mac's Claude login"]);
    expect(r.lines).toEqual(["5h: 62% used, resets in 2h", "7d: 41% used, resets in 3d"]);
  });

  it("shows a Codex agent its login's limit and when it resets", () => {
    const [r] = rowsOf([agent("cy", "codex")], [claude, codex]);
    expect([r.kind?.label, r.account]).toEqual(["Codex", "This Mac's Codex login"]);
    expect(r.lines).toEqual(["7d: 12% used, resets in 5d"]);
  });

  it("says when a reading is old", () => {
    const old = { ...codex, meter: meter("codex log", [["7d", 12, 5 * DAY]], NOW - 2 * HOUR) };
    expect(rowsOf([agent("cy", "codex")], [old])[0].lines).toEqual(["7d: 12% used, resets in 5d", "Stale: last reported 2h ago"]);
  });

  it("reads the saved account an agent runs on, never the usual login in its place", () => {
    const work = account("w", "claude", "Work", meter("kitchen", [["7d", 97, DAY]]), { spend: { used_percent: 30, as_of: NOW } });
    const [r, lost] = rowsOf([agent("lost", "claude", { account: "gone" }), agent("ada", "claude", { account: "w" })], [claude, work]);
    expect([r.name, r.account, r.lines]).toEqual(["ada", "Work", ["7d: 97% used, resets in 1d", "Monthly spend: 30% used"]]);
    expect([lost.account, lost.lines]).toEqual([null, ["Its account, gone, isn't saved in Yoke"]]);
  });

  it("names this Mac's login by the saved account it is signed in to, as the cards do", () => {
    const mine = account("m", "claude", "Personal", claude.meter, { mac_login: true });
    expect(rowsOf([agent("ada", "claude")], [{ ...claude, same_login_as: "Personal" }, mine])[0].account).toBe("Personal");
  });

  const far = project("r", "Pool House", "imac");
  it("shows a Claude agent on another Mac what it last reported, never this Mac's login", () => {
    const limits = [{ name: "5h", used_percent: 88, resets_at: NOW - 60 }, { name: "7d", used_percent: 33.3, resets_at: NOW + 2 * DAY }];
    const [r, quiet, over] = rowsOf([agent("quiet", "claude"), agent("over", "claude", { limits: limits.slice(0, 1) }), agent("ph", "claude", { limits })], [claude], far);
    expect([r.name, r.account, r.used, r.lines]).toEqual(["ph", null, 33.3, ["5h: reset since the last report", "7d: 33% used, resets in 2d", "As of its last reply"]]);
    // An older kitchen there, or an agent that hasn't replied yet, sends nothing.
    expect([quiet.used, quiet.lines]).toEqual([null, ["No limits reported from imac yet"]]);
    expect([over.used, over.lines]).toEqual([null, ["5h: reset since the last report"]]);
  });

  it("shows a Codex agent on another Mac what its login last logged there, never this Mac's login", () => {
    const cooks = [agent("quiet", "codex"), agent("ph", "codex"), agent("old", "codex")];
    const shown = (elsewhere?: Parameters<typeof agentLimits>[5]) =>
      agentLimits([far], new Map([["r", status(...cooks)]]), {}, [codex], NOW, elsewhere).rows.map((r) => [r.name, r.used, r.lines]);
    expect(shown()[0]).toEqual(["quiet", null, ["Reading its limits from imac…"]]);
    expect(shown(new Map([["r", "failed"]]))[0]).toEqual(["quiet", null, ["Yoke couldn't read its limits from imac"]]);
    const read = { ph: meter("codex log", [["7d", 55, 2 * DAY]], NOW - 60)!, old: meter("codex log", [["5h", 99, -60], ["7d", 70, DAY]], NOW - 2 * HOUR)! };
    expect(shown(new Map([["r", read]]))).toEqual([
      ["old", 70, ["5h: reset since the last report", "7d: 70% used, resets in 1d", "Stale: last reported 2h ago"]],
      ["ph", 55, ["7d: 55% used, resets in 2d"]],
      ["quiet", null, ["No limits reported from imac yet"]],
    ]);
  });

  it("reads each other Mac with a Codex agent, one read at a time, and says when each answers", async () => {
    const asked: string[] = [];
    const answers: Record<string, (v: unknown) => void> = {};
    const call = vi.fn((_: string, args?: Record<string, unknown>) => {
      const id = String(args?.id);
      asked.push(id);
      return id === "down" ? Promise.reject({ kind: "unreachable" }) : new Promise((done) => (answers[id] = done));
    });
    const projects = [yoke, far, project("down", "Shed", "shed"), project("cl", "Attic", "attic")];
    const all = new Map(projects.map((p) => [p.id, status(agent("a", p.id === "cl" ? "claude" : "codex"))]));
    const { limits, read } = codexElsewhere(call as never, () => projects, () => all);
    const changed = vi.fn();
    read(changed);
    read(changed);
    expect(asked).toEqual(["r", "down"]);
    await vi.waitFor(() => expect(limits.get("down")).toBe("failed"));
    expect([limits.has("r"), changed.mock.calls.length]).toEqual([false, 1]);
    answers.r({ a: codex.meter });
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(2));
    expect(limits.get("r")).toEqual({ a: codex.meter });
    read(changed);
    expect(asked).toEqual(["r", "down", "r", "down"]);
  });

  it("shows no number for a Mac that went offline", () => {
    const { rows, unread } = agentLimits([far], new Map([["r", { kind: "unreachable", message: "No route to host" }]]), {}, [claude], NOW);
    expect([rows, unread]).toEqual([[], ["Pool House"]]);
  });

  it("says why there is no number: another provider, signed out, or nothing read", () => {
    expect(rowsOf([agent("g", "gemini")], [claude])[0].lines).toEqual(["Yoke can't read Gemini limits"]);
    expect(rowsOf([agent("x", null)], [claude])[0].lines).toEqual(["Yoke doesn't know which provider runs it"]);
    expect(rowsOf([agent("a", "claude")], [{ ...claude, logged_in: false, sign_in: "out" }])[0].lines).toEqual(["Signed out"]);
    expect(rowsOf([agent("c", "codex")], [{ ...codex, meter: null }])[0].lines).toEqual(["No data yet"]);
  });

  it("puts the most used first, those with no reading last, and names projects it couldn't read", () => {
    const { rows, unread } = agentLimits([yoke, project("b", "Site"), project("c", "Docs")],
      new Map<string, never>([["y", status(agent("g", "gemini"), agent("cy", "codex"), agent("sous", "claude", { role: "sous" }))], ["b", "loading"], ["c", { kind: "failed", message: "x" }]] as never),
      { y: { cy: "Cyrus" } }, [claude, codex], NOW);
    expect(rows.map((r) => [r.name, r.used])).toEqual([["AD", 62.4], ["Cyrus", 12], ["g", null]]);
    expect(unread).toEqual(["Site", "Docs"]);
    expect(agentLimitsList({ rows, unread })!.textContent).toContain("Agents not read yet: Site, Docs");
  });
});

it("adds another Mac's Codex limits to the list when that Mac answers", async () => {
  let answer = (_: unknown) => {};
  const call = vi.fn((cmd: string) => (cmd === "accounts_list" ? Promise.resolve([claude]) : new Promise((done) => (answer = done))));
  const far = project("r", "Pool House", "imac");
  const all = new Map([["r", status(agent("ph", "codex"))]]);
  const { limits, read } = codexElsewhere(call as never, () => [far], () => all);
  const el = accountsSection(call as never, () => NOW * 1000, undefined, { read, list: (list, nowSec) => agentLimitsList(agentLimits([far], all, {}, list, nowSec, limits)) });
  document.body.append(el);
  const lines = () => el.querySelector(".agent-limits-lines")?.textContent;
  await vi.waitFor(() => expect(lines()).toBe("Reading its limits from imac…"));
  answer({ ph: codex.meter });
  await vi.waitFor(() => expect(lines()).toBe("7d: 12% used, resets in 5d"));
  el.remove();
});

it("lists the agents under the account cards once the accounts are read", async () => {
  const call = vi.fn(async (cmd: string) => (cmd === "accounts_list" ? [claude, codex] : undefined));
  const el = accountsSection(call as never, () => NOW * 1000, undefined, { list: (list, nowSec) =>
    agentLimitsList(agentLimits([yoke], new Map([["y", status(agent("ada", "claude"), agent("cy", "codex"))]]), {}, list, nowSec)) });
  expect(el.querySelector(".agent-limits")).toBeNull();
  await vi.waitFor(() => expect(el.querySelectorAll(".agent-limits-row")).toHaveLength(2));
  expect([...el.querySelectorAll(".agent-limits-row")].map((r) => [...r.children].map((c) => c.textContent))).toEqual([
    ["adaYoke", "Claude Code · This Mac's Claude login", "5h: 62% used, resets in 2h7d: 41% used, resets in 3d"],
    ["cyYoke", "Codex · This Mac's Codex login", "7d: 12% used, resets in 5d"],
  ]);
});
