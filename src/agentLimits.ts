// Settings > Accounts > Agents: every agent in the projects this Mac hosts, with how much of its
// account's limits is used and when they reset. This Mac's agents show the numbers on their account's
// card; a Claude agent on another Mac, what it last reported itself, and a Codex agent there, what
// its login's log on that Mac last held, read while this list is open.
import { meterHint, meterSource, meterStale, showsMeter, spendLine, windowLine, type AccountView } from "./accounts";
import { savedTwin } from "./addAgent";
import { agentName, kindOf, type Kind } from "./agentLogic";
import { kindIcon } from "./components/kindIcon";
import { h } from "./dom";
import { worstWindow } from "./limitBannerLogic";
import { isRemote, macName, type AgentState, type KitchenStatus, type Project, type UiError } from "./logic";
import type { Call } from "./settings";

export interface AgentLimits {
  name: string;
  project: string;
  kind: Kind | null;
  /** The account it runs on, as its card names it; null when Yoke can't tell or doesn't meter it. */
  account: string | null;
  /** One line per limit, or the one reason there is none. */
  lines: string[];
  /** Its most-used current limit, in percent; null when nothing current is known. */
  used: number | null;
}

type Status = KitchenStatus | UiError | "loading" | undefined;

const agentsIn = (st: Status): AgentState[] | null => (st && typeof st === "object" && "agents" in st ? st.agents : null);

type Meter = NonNullable<AccountView["meter"]>;
/** Per project on another Mac, its Codex agents' limits by agent name, or that they couldn't be read. */
export type CodexElsewhere = ReadonlyMap<string, Record<string, Meter> | "failed">;

/** Reads the limits of the Codex agents on other Macs. `read` asks each Mac at most once at a time and
 *  calls `changed` as each answers, so a slow Mac holds up neither the accounts nor another Mac. */
export function codexElsewhere(call: Call, projects: () => Project[], status: () => ReadonlyMap<string, Status>): { limits: CodexElsewhere; read: (changed: () => void) => void } {
  const limits = new Map<string, Record<string, Meter> | "failed">();
  const asking = new Set<string>();
  const read = (changed: () => void) => {
    for (const { id, kitchen } of projects()) {
      if (!isRemote(kitchen.host) || asking.has(id) || !agentsIn(status().get(id))?.some((a) => kindOf(a.backend)?.key === "codex")) continue;
      asking.add(id);
      void call<Record<string, Meter>>("codex_limits", { id })
        .then((got) => limits.set(id, got), () => limits.set(id, "failed"))
        .then(() => {
          asking.delete(id);
          changed();
        });
    }
  };
  return { limits, read };
}

const meterLines = (m: Meter, nowSec: number): string[] =>
  [...m.windows.map((w) => windowLine(w, nowSec)), ...(meterStale(m, nowSec) ? [meterSource(m, nowSec)] : [])];

function limitsOf(p: Project, a: AgentState, accounts: AccountView[], nowSec: number, elsewhere: CodexElsewhere): Pick<AgentLimits, "account" | "lines" | "used"> {
  const none = (line: string, account: string | null = null) => ({ account, lines: [line], used: null });
  const kind = kindOf(a.backend);
  if (!kind) return none("Yoke doesn't know which provider runs it");
  if (kind.key !== "claude" && kind.key !== "codex") return none(`Yoke can't read ${kind.label} limits`);
  // Another Mac's usual login isn't this Mac's, so only what the agent itself reported speaks for it.
  if (isRemote(p.kitchen.host)) {
    const codex = kind.key === "codex" ? elsewhere.get(p.id) : null;
    if (codex === undefined) return none(`Reading its limits from ${macName(p)}…`);
    if (codex === "failed") return none(`Yoke couldn't read its limits from ${macName(p)}`);
    const logged = codex?.[a.name];
    const windows = codex ? logged?.windows : a.limits;
    if (!windows?.length) return none(`No limits reported from ${macName(p)} yet`);
    const lines = logged ? meterLines(logged, nowSec) : windows.map((w) => windowLine(w, nowSec));
    const current = windows.filter((w) => w.resets_at > nowSec).map((w) => w.used_percent);
    if (!current.length) return { account: null, lines, used: null };
    return { account: null, lines: logged ? lines : [...lines, "As of its last reply"], used: Math.max(...current) };
  }
  const own = accounts.find((x) => x.provider === kind.key && x.id === (a.account ?? `${kind.key}-default`));
  if (!own) return none(a.account ? `Its account, ${a.account}, isn't saved in Yoke` : "No data yet");
  const acc = savedTwin(own, accounts) ?? own;
  if (!acc.meter?.windows.length || !showsMeter(acc)) return none(meterHint(acc), acc.label);
  const spend = spendLine(acc);
  const lines = [...acc.meter.windows.map((w) => windowLine(w, nowSec)), ...(spend ? [spend] : [])];
  if (meterStale(acc.meter, nowSec)) lines.push(meterSource(acc.meter, nowSec));
  return { account: acc.label, lines, used: worstWindow(acc, nowSec)?.used_percent ?? null };
}

/** Each agent of `projects` with its limits, the most used first and those with no reading last,
 *  and the projects whose agents Yoke hasn't read. */
export function agentLimits(projects: Project[], status: ReadonlyMap<string, Status>, aliases: Record<string, Record<string, string>>, accounts: AccountView[], nowSec: number, elsewhere: CodexElsewhere = new Map()): { rows: AgentLimits[]; unread: string[] } {
  const rows: AgentLimits[] = [];
  const unread: string[] = [];
  for (const p of projects) {
    const list = agentsIn(status.get(p.id));
    if (!list) unread.push(p.name);
    for (const a of list ?? []) rows.push({ name: agentName(p, a, aliases[p.id]), project: p.name, kind: kindOf(a.backend), ...limitsOf(p, a, accounts, nowSec, elsewhere) });
  }
  rows.sort((x, y) => (y.used ?? -1) - (x.used ?? -1));
  return { rows, unread };
}

/** The list under the account cards; null when there is no agent, and none unread, to list. */
export function agentLimitsList({ rows, unread }: { rows: AgentLimits[]; unread: string[] }): HTMLElement | null {
  if (!rows.length && !unread.length) return null;
  return h("div", { class: "agent-limits" },
    h("h3", {}, "Agents"),
    rows.length ? h("ul", { class: "agent-limits-list" }, ...rows.map((r) => h("li", { class: "agent-limits-row" },
      h("span", { class: "agent-limits-who" }, r.kind ? kindIcon(r.kind) : null, h("b", {}, r.name), h("span", { class: "muted" }, r.project)),
      h("span", { class: "muted" }, [r.kind?.label, r.account].filter(Boolean).join(" · ")),
      h("span", { class: "agent-limits-lines" }, ...r.lines.map((l) => h("span", {}, l))),
    ))) : null,
    unread.length ? h("p", { class: "muted" }, `Agents not read yet: ${unread.join(", ")}`) : null,
  );
}
