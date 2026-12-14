// The plan-limit banner across the top of every screen, from the same readings as
// Settings → Accounts. It polls once a minute on a host, and not while everything is stopped.
import { call, render, state } from "../app";
import type { AccountView } from "../accounts";
import { h } from "../dom";
import { limitBanner } from "../limitBannerLogic";
import { stop } from "../stop";

const POLL_MS = 60_000;
let accounts: AccountView[] = [];

/** Read the accounts now; a failed read keeps the last good list. */
export async function refreshLimits(): Promise<void> {
  try {
    accounts = await call<AccountView[]>("accounts_list");
  } catch {
    return;
  }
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
  const b = limitBanner(accounts, Math.floor(now / 1000));
  return b ? h("div", { class: `limit-bar limit-${b.level}`, role: b.level === "info" ? "status" : "alert" }, h("span", {}, b.text)) : null;
}

/** Tests only: set the readings the bar draws from. */
export function setLimitAccounts(list: AccountView[]): void {
  accounts = list;
}
