// The plan-limit banner across the top of every screen, from the same readings as
// Settings → Accounts. It polls once a minute on a host, and not while everything is stopped.
import { X } from "lucide";
import { call, refreshProject, render, setMode, state } from "../app";
import { SOON } from "../renderSoon";
import { beginAccountsRead, type AccountView } from "../accounts";
import { agents } from "../agents";
import { button, focusKeyed, h } from "../dom";
import { type AgentNames, announcement, handoffLines, type HandoffFailure, type HeldCook, type KeptCook, type LastMove, LEAD_PENDING_FOR_SEC, type LimitLevel, leadPendingLine, limitBanner, movedLine, moveProblem, pauseBanner, type PausedCook, pausedStillClosed, type PlannedAgent, planLines, signedOutBanner, type UsageLimitBanner, usageStillClosed, withPlanStep } from "../limitBannerLogic";
import { focusSettingsSection } from "../settings";
import { withSettingsLinks } from "../settingsLink";
import { stop } from "../stop";
import { closeControl, closedAs, forgetBanner, isClosed } from "./bannerClose";
import { iconButton } from "./icons";

const POLL_MS = 60_000;
const FAILURE_FOR_SEC = 24 * 3600;
const DISMISSED_MOVE_KEY = "yoke.dismissed-limit-move";
// The close controls' slots: each banner in the bar is closed on its own.
const USAGE = "limit-usage";
const PAUSED = "limit-paused";
const PROBLEMS = "limit-problems";
const SIGNED_OUT = "signed-out";
let accounts: AccountView[] = [];
let latestAccountsRead = 0;
let lastMove: LastMove | null = null;
let dismissedMove: string | null = null;
let held: HeldCook[] = [];
let kept: KeptCook[] = [];
/** Whether the watcher moves agents paused on a limit; off until the core says otherwise. */
let movePaused = false;
let failures: HandoffFailure[] = [];
let switchAt: number | null = null;
let switchRevision = 0;
let expanded = false;
/** Which agents a move would take and how, read only while the usage banner names a destination; null until read. */
let movePlan: PlannedAgent[] | null = null;

/** Use a saved Settings change immediately, even if an older poll is still running. */
export function setLimitSwitchAt(percent: number): void {
  switchRevision++;
  switchAt = percent;
  render(SOON);
}

/** Use a saved Settings change to moving paused agents immediately. */
export function setLimitMovePaused(on: boolean): void {
  switchRevision++;
  movePaused = on;
  render(SOON);
}

/** Whether the person keeps `cook` of `project` paused on its limit. */
export function keptPaused(project: string, cook: string): boolean {
  return kept.some((k) => k.project === project && k.cook === cook);
}

/** Keep an agent paused on its limit, or let moves take it again (its ⋯ menu). */
export async function setKeptPaused(project: string, cook: string, keep: boolean): Promise<void> {
  await call<boolean>("agent_keep_paused", { project, cook, keep });
  kept = keep ? [...kept.filter((k) => k.project !== project || k.cook !== cook), { project, cook }] : kept.filter((k) => k.project !== project || k.cook !== cook);
  render(SOON);
}

/** Accounts reads a fresh list after a settings change, before the next banner poll. */
export function setLimitAccountsFromSettings(list: AccountView[], read: number): void {
  if (applyAccountRead(list, read)) render(SOON);
}

function applyAccountRead(list: AccountView[], read: number): boolean {
  if (read <= latestAccountsRead) return false;
  latestAccountsRead = read;
  accounts = list;
  return true;
}

/** Read the accounts now; a failed read keeps the last good list. */
export async function refreshLimits(): Promise<void> {
  const revision = switchRevision;
  const read = beginAccountsRead();
  try {
    applyAccountRead(await call<AccountView[]>("accounts_list"), read);
  } catch {
    return;
  }
  // A failed read of the move log keeps the last one: the accounts still drew.
  const log = await call<{ last: LastMove | null; held: HeldCook[]; kept?: KeptCook[]; failures?: HandoffFailure[]; switch_at: number; move_paused?: boolean }>("agent_last_move").catch(() => null);
  if (log) {
    ({ last: lastMove, held, kept = [], failures = [] } = log);
    if (revision === switchRevision && typeof log.switch_at === "number") switchAt = log.switch_at;
    if (revision === switchRevision && typeof log.move_paused === "boolean") movePaused = log.move_paused;
  }
  // A failed press's reason goes once nothing it was about is left: no agent paused on a limit, no move to undo.
  const nowSec = Math.floor(Date.now() / 1000);
  // A failed read keeps the last plan, as the move log does.
  if (limitBanner(accounts, nowSec, usageSwitchAt())?.moveFrom) movePlan = await call<PlannedAgent[]>("agent_move_plan").catch(() => movePlan);
  else movePlan = null;
  if (!pauseBanner(accounts, pausedCooks(), nowSec, held, switchAt, false, kept, movePaused) && !movedLine(lastMove, nowSec)) problem = null;
  render(SOON);
}

export function watchLimits(): void {
  void refreshLimits();
  setInterval(() => {
    if (state.role === "host" && !stop.state?.stopped) void refreshLimits();
  }, POLL_MS);
}

/** The threshold the usage banner plans by: with running agents' moves off and paused agents'
 * off too, Yoke moves none on its own, so the banner promises no move. */
function usageSwitchAt(): number | null {
  return switchAt === 0 && !movePaused ? null : switchAt;
}

export function limitBar(now = Date.now()): HTMLElement | null {
  if (state.role !== "host") {
    expanded = false;
    if (live.textContent) live.textContent = "";
    return null;
  }
  const nowSec = Math.floor(now / 1000);
  const stopped = Boolean(stop.state?.stopped);
  const pausedNow = pauseBanner(accounts, pausedCooks(), nowSec, held, switchAt, stopped, kept, movePaused);
  // Seen clear only once every project's agents are read: a reload starts with none paused.
  if (!pausedNow && state.loaded && state.projects.every((p) => { const st = state.status.get(p.id); return !!st && typeof st === "object" && "agents" in st; })) forgetBanner(PAUSED);
  // A closed paused banner keeps its Move button, which is offered nowhere else.
  const pausedClosed = pausedNow?.key !== undefined && pausedStillClosed(closedAs(PAUSED), pausedNow.key);
  const paused = pausedClosed ? null : pausedNow;
  const usageNow = withPlanStep(limitBanner(accounts, nowSec, usageSwitchAt(), stopped), movePlan);
  const usage = usageNow?.key !== undefined && isClosed(USAGE, usageNow.key, usageStillClosed) ? null : usageNow;
  const outNow = signedOutBanner(accounts, nowSec);
  if (!outNow) forgetBanner(SIGNED_OUT);
  const signedOut = outNow?.key !== undefined && isClosed(SIGNED_OUT, outNow.key) ? null : outNow;
  const key = lastMove ? moveKey(lastMove) : null;
  const moved = key && !moveDismissed(key) ? movedLine(lastMove, nowSec, { given: givenName, project: projectName }) : null;
  const back = moved && lastMove && key
    ? h("div", { class: "limit-moved limit-info" }, h("span", {}, ...withSettingsLinks(moved)), moveActions(lastMove, key))
    : null;
  const recent = failures.filter(({ at }) => nowSec - at <= FAILURE_FOR_SEC);
  const handoffs = recent.map(({ detail }) => detail);
  const found = handoffLines(recent, { given: givenName, project: projectName });
  const manual = problem && (!problem.move || (moved && problem.move === key)) ? problem.text : null;
  if (manual && !handoffs.some((detail) => manual === detail || manual.endsWith(` ${detail}`))) found.unshift(manual);
  const problemsKey = JSON.stringify(found);
  const problems = found.length && !isClosed(PROBLEMS, problemsKey) ? found : [];
  const compact = pausedClosed && pausedNow?.moveTo ? pausedNow : null;
  // The note ends with its window, or as soon as the core reports a newer move of the lead or a
  // problem with it. Other agents' moves, which Move paused agents makes too, leave it be.
  const note = leadNote;
  const lead = (x: { project: string; cook: string }) => x.cook === "sous" && (!note?.project || x.project === note.project);
  if (note && (nowSec - note.at > LEAD_PENDING_FOR_SEC || (lastMove && lead(lastMove) && key !== note.offered) || failures.some((f) => lead(f) && f.at >= note.sent))) leadNote = null;
  const asked = leadNote?.text ?? null;
  announce([signedOut?.text, paused?.text ?? announcement(usage)].filter(Boolean).join(" "), [moved, asked].filter(Boolean).join(" ") || null, problems);
  if (!usage) expanded = false;
  if (!signedOut && !paused && !compact && !usage && !back && !asked && !problems.length) return null;
  const level = handoffs.length && problems.length ? "danger" : paused?.level ?? compact?.level ?? (usage ? "usage" : signedOut?.level ?? "info");
  // Limit pauses need an immediately visible action. Restore the disclosure state once they clear.
  const warning = paused
    ? [h("div", { class: "limit-main" }, h("span", {}, ...withSettingsLinks(paused.text)), paused.moveTo ? moveButton() : null, closeControl(PAUSED, paused.key ?? "", "Close paused-agents warning"))]
    : compact
      ? [h("div", { class: "limit-main" }, h("span", {}, "Agents paused on a limit."), moveButton())]
      : usage ? usageDetails(usage) : [];
  const last = problems.length - 1;
  return h(
    "div",
    { class: `limit-bar limit-${level}` },
    signedOut ? signedOutRow(signedOut.text, signedOut.key ?? "", signedOut.level) : null,
    ...warning,
    back,
    asked ? h("p", { class: "limit-asked" }, ...withSettingsLinks(asked)) : null,
    ...problems.map((text, i) => h("p", { class: "limit-problem" }, h("span", {}, ...withSettingsLinks(text)), i === last ? closeControl(PROBLEMS, problemsKey, "Close these problems") : null)),
  );
}

/** Each signed-out account, and each token about to end, with the way to Settings → Accounts, where Sign in again and Renew token are. */
function signedOutRow(text: string, key: string, level: LimitLevel): HTMLElement {
  const open = focusKeyed(button("Open Accounts", () => {
    setMode({ kind: "settings" });
    focusSettingsSection("Accounts");
  }, "btn signed-out-open"), "signed-out-open");
  return h("div", { class: `limit-main limit-signed-out limit-${level}` }, h("span", {}, ...withSettingsLinks(text)), open, closeControl(SIGNED_OUT, key, "Close sign-in warning"));
}

function usageDetails(b: UsageLimitBanner): HTMLElement[] {
  const tone = `limit-${b.level}`;
  const chip = focusKeyed(button(b.count, () => {
    expanded = !expanded;
    render();
  }, `limit-chip ${tone}`), "limit-chip");
  chip.setAttribute("aria-expanded", String(expanded));
  chip.setAttribute("aria-controls", "limit-details");
  const settings = focusKeyed(button("Open Settings", () => {
    setMode({ kind: "settings" });
    focusSettingsSection("Accounts");
  }, "btn limit-settings"), "limit-settings", "limit-chip");
  const reading = [b.reset, b.room].filter(Boolean).join(" · ");
  const agents = b.moveFrom ? planLines(movePlan ?? [], b.moveFrom, planNames()) : [];
  const details = h("div", { id: "limit-details", class: `limit-details ${tone}` },
    h("div", { class: "limit-copy" },
      h("div", { class: "limit-reading" }, h("strong", {}, ...withSettingsLinks(b.text)), reading ? h("span", {}, reading) : null),
      b.action ? h("div", { class: "limit-plan" },
        b.plan ? h("span", {}, h("strong", {}, "What Yoke will do"), " · ", ...withSettingsLinks(b.plan)) : null,
        h("span", {}, h("strong", {}, "What you can do"), " · ", ...withSettingsLinks(b.action), b.resets ? ` ${b.resets}` : null),
      ) : null,
      agents.length ? h("ul", { class: "limit-agents", "aria-label": "Agents on this account" }, ...agents.map((line) => h("li", {}, line))) : null,
    ),
    settings,
  );
  details.hidden = !expanded;
  return [h("div", { class: "limit-main" }, chip, closeControl(USAGE, b.key ?? "", "Close usage warning")), details];
}

/** A name the person gave the agent in Yoke; its kitchen name isn't one they know. */
function givenName(p: { project: string; cook: string }): string | null {
  return agents.aliases[p.project]?.[p.cook]?.trim() || null;
}

const projectName = (id: string) => state.projects.find((x) => x.id === id)?.name ?? "another project";

/** Agents in the plan, with their project when the plan spans more than one. */
function planNames(): AgentNames {
  const several = new Set(movePlan?.map((x) => x.project)).size > 1;
  return { given: givenName, project: (id) => (several ? projectName(id) : null) };
}

let moving = false;
/** Why the latest press of Move paused agents or Move back failed, shown under the buttons. */
let problem: { text: string; move?: string } | null = null;
// A lead move the swarm took: when its answer came back, the project it was pressed for (empty for
// Move paused agents) and the move the banner offered then, so a newer one ends the note.
// `sent` is when the request went, so a problem the core logged before the answer came back counts.
let leadNote: { text: string; at: number; sent: number; project: string; offered: string | null } | null = null;

/** One press of either button: once at a time, its failure in plain words under the buttons. */
async function runMove(command: string, args?: Record<string, unknown>, move?: string): Promise<void> {
  if (moving) return;
  moving = true;
  problem = null;
  render();
  const back = command === "agent_move_back" ? lastMove : null;
  const offered = lastMove ? moveKey(lastMove) : null;
  leadNote = null;
  const sent = Math.floor(Date.now() / 1000);
  try {
    const text = leadPendingLine(await (args ? call(command, args) : call(command)), back);
    const project = typeof args?.project === "string" ? args.project : "";
    if (text) leadNote = { text, at: Date.now() / 1000, sent, project, offered };
  } catch (e) {
    problem = { text: moveProblem(e), move };
  } finally {
    moving = false;
    // Moved agents read as working again only once their projects' status is read anew.
    await Promise.all([...state.status.keys()].map((id) => refreshProject(id)));
    void refreshLimits();
  }
}

function moveKey(move: LastMove): string {
  return JSON.stringify([move.at, move.project, move.cook, move.from, move.to, move.renamed]);
}

function moveDismissed(key: string): boolean {
  if (dismissedMove === key) return true;
  try { return localStorage.getItem(DISMISSED_MOVE_KEY) === key; } catch { return false; }
}

function moveActions(last: LastMove, key: string): HTMLElement {
  const details = focusKeyed(h("a", { href: "#settings-usage-limits", class: "limit-move-details", "aria-label": "Usage limit details" }, "Details"), "limit-move-details");
  details.addEventListener("click", (event) => {
    event.preventDefault();
    setMode({ kind: "settings" });
    focusSettingsSection("Usage limits");
  });
  const back = focusKeyed(
    button("Move back", () => void runMove("agent_move_back", { project: last.project, cook: last.cook }, key), "btn limit-back"),
    "limit-back",
  );
  back.disabled = moving;
  const dismiss = focusKeyed(iconButton(X, "Dismiss move notice", () => {
    dismissedMove = key;
    try { localStorage.setItem(DISMISSED_MOVE_KEY, key); } catch { /* still dismissed in this window */ }
    render();
  }, "limit-move-dismiss"), "limit-move-dismiss", "limit-chip");
  return h("div", { class: "limit-moved-actions" }, details, back, dismiss);
}

/** Moves the paused agents now instead of waiting for Yoke's next minute-long check. */
function moveButton(): HTMLElement {
  const b = button("Move paused agents", () => void runMove("agent_move_paused"), "btn limit-move");
  b.disabled = moving;
  return b;
}

// The bar is rebuilt on every render and poll, and a new alert node is read out again each time,
// so screen readers hear the banner from one region outside the redrawn window instead, made once
// and empty so its first message is a change, and told only when what it says changes.
const live = document.body.appendChild(h("div", { class: "visually-hidden limit-live", "aria-live": "assertive" }));
function announce(bannerText: string, moved: string | null, problems: string[]): void {
  const text = [bannerText, moved, ...problems].filter(Boolean).join(" ");
  if (live.textContent !== text) live.textContent = text;
}

/** Every cook kitchen reports as paused, across the projects whose status Yoke has read. */
function pausedCooks(): PausedCook[] {
  const out: PausedCook[] = [];
  for (const [project, st] of state.status) {
    if (typeof st !== "object" || !("agents" in st)) continue;
    const host = state.projects.find((p) => p.id === project)?.kitchen.host;
    for (const a of st.agents) if (a.state === "paused" && a.paused) out.push({ paused: a.paused, backend: a.backend, account: a.account, host, project, name: a.name });
  }
  return out;
}

/** Tests only: set the latest move the bar offers to undo, and the agents the watcher holds. */
export function setLastMove(last: LastMove | null, hold: HeldCook[] = [], keep: KeptCook[] = [], moves = true): void {
  lastMove = last;
  held = hold;
  kept = keep;
  movePaused = moves;
}

/** Tests only: set the readings the bar draws from. */
export function setLimitAccounts(list: AccountView[]): void {
  accounts = list;
}
