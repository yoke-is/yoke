// The plan-limit banner across the top of every screen, from the same readings as
// Settings → Accounts. It polls once a minute on a host, and not while everything is stopped.
import { call, refreshProject, render, state } from "../app";
import type { AccountView } from "../accounts";
import { button, h } from "../dom";
import { type LastMove, limitBanner, movedLine, pauseBanner, type PausedCook } from "../limitBannerLogic";
import { stop } from "../stop";

const POLL_MS = 60_000;
let accounts: AccountView[] = [];
let lastMove: LastMove | null = null;

/** Read the accounts now; a failed read keeps the last good list. */
export async function refreshLimits(): Promise<void> {
  try {
    accounts = await call<AccountView[]>("accounts_list");
  } catch {
    return;
  }
  // A failed read of the move log keeps the last one: the accounts still drew.
  lastMove = await call<LastMove | null>("agent_last_move").catch(() => lastMove);
  render();
}

export function watchLimits(): void {
  void refreshLimits();
  setInterval(() => {
    if (state.role === "host" && !stop.state?.stopped) void refreshLimits();
  }, POLL_MS);
}

export function limitBar(now = Date.now()): HTMLElement | null {
  if (state.role !== "host") return null;
  const nowSec = Math.floor(now / 1000);
  const b = pauseBanner(accounts, pausedCooks(), nowSec) ?? limitBanner(accounts, nowSec);
  const moved = movedLine(lastMove, nowSec);
  const back = moved && lastMove ? h("div", { class: "limit-moved" }, h("span", {}, moved), backButton(lastMove)) : null;
  if (!b) return back ? h("div", { class: "limit-bar limit-info", role: "status" }, back) : null;
  return h(
    "div",
    { class: `limit-bar limit-${b.level}`, role: b.level === "info" ? "status" : "alert" },
    h("div", { class: "limit-main" }, h("span", {}, b.text), b.moveTo ? moveButton() : null),
    back,
  );
}

/** Undoes the latest move: the agent goes back to the account it left. */
function backButton(last: LastMove): HTMLElement {
  const b = button("Move back", () => void moveBack(last), "btn limit-back");
  b.disabled = moving;
  return b;
}

async function moveBack(last: LastMove): Promise<void> {
  if (moving) return;
  moving = true;
  render();
  try {
    await call("agent_move_back", { project: last.project, cook: last.cook });
  } catch {
    // The line stays while the move is still the latest; a refusal while stopped says so in the Stop bar.
  } finally {
    moving = false;
    await Promise.all([...state.status.keys()].map((id) => refreshProject(id)));
    void refreshLimits();
  }
}

let moving = false;

/** Moves the paused agents now instead of waiting for Yoke's next minute-long check. */
function moveButton(): HTMLElement {
  const b = button("Move paused agents", () => void move(), "btn limit-move");
  b.disabled = moving;
  return b;
}

async function move(): Promise<void> {
  if (moving) return;
  moving = true;
  render();
  try {
    await call("agent_move_paused");
  } catch {
    // Still-paused agents keep the banner up; a refusal while stopped says so in the Stop bar.
  } finally {
    moving = false;
    // Moved agents read as working again only once their projects' status is read anew.
    await Promise.all([...state.status.keys()].map((id) => refreshProject(id)));
    void refreshLimits();
  }
}

/** Every cook kitchen reports as paused, across the projects whose status Yoke has read. */
function pausedCooks(): PausedCook[] {
  const out: PausedCook[] = [];
  for (const st of state.status.values()) {
    if (typeof st !== "object" || !("agents" in st)) continue;
    for (const a of st.agents) if (a.state === "paused" && a.paused) out.push({ paused: a.paused, backend: a.backend, account: a.account });
  }
  return out;
}

/** Tests only: set the latest move the bar offers to undo. */
export function setLastMove(last: LastMove | null): void {
  lastMove = last;
}

/** Tests only: set the readings the bar draws from. */
export function setLimitAccounts(list: AccountView[]): void {
  accounts = list;
}
