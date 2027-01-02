import { settingsHelp } from "./settingsDetails";
import type { Call } from "./settings";
import { signedInPerson } from "./signin";

/** Announced on the document with each AI Enabled status read or saved, for whatever follows it. */
export const AI_STATUS_EVENT = "yoke-ai-status";

export interface AiStatus {
  enabled: boolean;
  active: boolean;
  balance_units: number | null;
  units_per_credit: number;
  problem: string | null;
  /** Where to verify the account's email address, when that is what credits wait for. */
  verify_email_url?: string | null;
}

export const NO_CREDITS_NOTICE = "Credit-based AI is paused: no credits left. It resumes when credits are added.";
export const AI_OFF_NOTICE = "AI Enabled is off on this Mac.";
/** As the core words it for the Credits section (`VERIFY_EMAIL` in src-tauri/src/ai.rs). */
export const VERIFY_EMAIL_NOTICE = "To use credits, verify your email address in Settings, under Credits.";
export const CREDITS_UNREADABLE_NOTICE = "Can't read your credits. Try again shortly.";

function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string>, ...children: (Node | string)[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, value);
  el.append(...children);
  return el;
}

/** The core supplies availability. A missing balance is never shown as zero or free credits. */
export function aiSettings(call: Call): { element: HTMLElement; dispose: () => void } {
  const element = h("section", { "aria-label": "Credits" });
  let status: AiStatus | null = null;
  let message = "";
  let readProblem = "";
  let saving = false;
  let disposed = false;
  let revision = 0;
  let loading = false;

  const load = async () => {
    const current = ++revision;
    loading = true;
    try {
      const result = await call<AiStatus>("ai_status");
      if (disposed || current !== revision) return;
      status = result;
      readProblem = "";
      document.dispatchEvent(new CustomEvent(AI_STATUS_EVENT, { detail: result }));
    } catch {
      if (disposed || current !== revision) return;
      readProblem = CREDITS_UNREADABLE_NOTICE;
      if (status) status = { ...status, active: false, balance_units: null, problem: readProblem, verify_email_url: null };
    } finally {
      if (!disposed && current === revision) {
        loading = false;
        draw();
      }
    }
  };

  const save = async (on: boolean) => {
    saving = true;
    ++revision;
    message = "";
    draw();
    try {
      await call("set_ai_enabled", { on });
      if (disposed) return;
      if (status) status = { ...status, enabled: on, active: on && status.balance_units !== null && status.balance_units > 0 };
      document.dispatchEvent(new CustomEvent(AI_STATUS_EVENT, { detail: status ?? { enabled: on } }));
      message = on ? "AI Enabled is on." : AI_OFF_NOTICE;
    } catch {
      if (disposed) return;
      message = "Couldn't save AI Enabled. Your choice hasn't changed.";
    }
    if (disposed) return;
    saving = false;
    await load();
  };

  function draw() {
    const box = h("input", { type: "checkbox", role: "switch", "aria-label": "AI Enabled" });
    box.checked = status?.enabled ?? false;
    box.disabled = saving || status === null;
    box.onchange = () => void save(box.checked);
    const balance = status?.balance_units;
    const balanceText = balance == null ? "Credit balance unavailable" : `${new Intl.NumberFormat("en-US", { maximumFractionDigits: 6 }).format(balance / status!.units_per_credit)} credits`;
    const notice = readProblem || status?.problem || (balance === 0
      ? status?.enabled ? NO_CREDITS_NOTICE : "AI Enabled is off. No credits left."
      : status?.enabled === false ? AI_OFF_NOTICE : status?.active ? "Credit-based AI is available." : "Reading your credits…");
    const refresh = h("button", { type: "button" }, "Refresh balance");
    refresh.disabled = saving || loading;
    refresh.onclick = () => { message = ""; void load(); };
    const verifyUrl = status?.verify_email_url;
    const verify = verifyUrl ? h("button", { type: "button" }, "Verify email address") : null;
    if (verify) verify.onclick = () => {
      // The page checks that the browser is logged in to this same account.
      const url = `${verifyUrl}#${signedInPerson()?.user_id ?? ""}`;
      void call("open_url", { url }).catch(() => { message = `Couldn't open the page. Go to ${verifyUrl} in your browser.`; draw(); });
    };
    element.replaceChildren(
      h("h2", {}, "Credits"),
      h("p", { role: "status", "aria-label": "Credit balance", class: "credit-balance" }, balanceText),
      h("p", { class: "help", "aria-live": "polite" }, verify ? "To use credits, verify your email address." : notice),
      ...(verify ? [h("p", {}, verify)] : []),
      h("label", { class: "check" }, box, "AI Enabled"),
      h("p", { class: "help" }, "1 credit = $0.01; Memory uses 3/minute."),
      settingsHelp("On by default on this Mac. Credit-based AI pauses at zero credits. Turning it off here keeps it off when credits return. 1 credit = $0.01.", "Memory costs 3 credits per minute of Sparkle’s measured text use. Unused reserved credits are returned after each reading."),
      ...(message ? [h("p", { role: "status" }, message)] : []),
      refresh,
    );
  }

  draw();
  void load();
  const timer = setInterval(() => {
    if (element.isConnected && !saving && !loading) void load();
  }, 30_000);
  return { element, dispose: () => { disposed = true; ++revision; clearInterval(timer); } };
}
