// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { accountsSection, type AccountView } from "./accounts";
import { agentLimits, agentLimitsList } from "./agentLimits";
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

  it("says why there is no number: another Mac, another provider, signed out, or nothing read", () => {
    const far = project("r", "Pool House", "imac");
    expect(rowsOf([agent("ph", "claude")], [claude], far)[0].lines).toEqual(["Not shown for agents on imac"]);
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

it("lists the agents under the account cards once the accounts are read", async () => {
  const call = vi.fn(async (cmd: string) => (cmd === "accounts_list" ? [claude, codex] : undefined));
  const el = accountsSection(call as never, () => NOW * 1000, undefined, (list, nowSec) =>
    agentLimitsList(agentLimits([yoke], new Map([["y", status(agent("ada", "claude"), agent("cy", "codex"))]]), {}, list, nowSec)));
  expect(el.querySelector(".agent-limits")).toBeNull();
  await vi.waitFor(() => expect(el.querySelectorAll(".agent-limits-row")).toHaveLength(2));
  expect([...el.querySelectorAll(".agent-limits-row")].map((r) => [...r.children].map((c) => c.textContent))).toEqual([
    ["adaYoke", "Claude Code · This Mac's Claude login", "5h: 62% used, resets in 2h7d: 41% used, resets in 3d"],
    ["cyYoke", "Codex · This Mac's Codex login", "7d: 12% used, resets in 5d"],
  ]);
});
