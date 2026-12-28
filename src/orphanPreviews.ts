import { settingsHelp } from "./settingsDetails";
import type { Call } from "./settings";
import { h } from "./dom";
import { packLine, type Pack } from "./components/deployPackLogic";

/** A preview the relay has up for the signed-in account whose project is no longer in Yoke. */
export interface Orphan extends Pack { id: string; url: string | null }
type Row = Orphan & { busy?: boolean; error?: string };

/** What the last check found; kept across redraws of Settings. null: the relay couldn't say. */
let found: Row[] | null | undefined;
let checking = false;
let failed: string | undefined;

const reason = (e: unknown, fallback: string) => {
  const err = e as { kind?: string; message?: string } | null;
  return (err?.kind === "stopped" || err?.kind === "invalid") && err.message ? err.message : fallback;
};

/**
 * Previews a project removed by an earlier Yoke left up: they renew with the account's credits, and
 * no Deploy tab lists them. Checking asks the relay only when the person presses Check.
 */
export function orphanPreviews(call: Call): HTMLElement {
  const box = h("section", { class: "orphan-previews" });
  const draw = () => {
    const check = h("button", { type: "button" }, checking ? "Checking…" : found === undefined ? "Check" : "Check again");
    check.disabled = checking || !!found?.some((o) => o.busy);
    check.addEventListener("click", () => void run());
    const parts: (Node | null)[] = [
      h("h2", {}, "Previews from removed projects"),
      h("p", { class: "help" }, "Find previews still up, and charging credits, from projects no longer in Yoke."),
      settingsHelp("A project removed before Yoke took previews down with it may have left its preview up, renewing with your credits. Check asks Yoke's server which previews your account has up, and lists those this Mac deployed whose project is no longer in Yoke. Previews deployed from your other Macs aren't listed here."),
      h("div", { class: "row" }, check),
      failed ? h("p", { role: "alert" }, failed) : null,
      found === null ? h("p", { class: "help" }, "Couldn't reach Yoke's server. Log in and try again.") : null,
      found?.length === 0 ? h("p", { class: "help" }, "None: every preview this Mac deployed that is up belongs to a project in Yoke.") : null,
      found?.length ? h("ul", { class: "orphan-preview-list" }, ...found.map(row)) : null,
    ];
    box.replaceChildren(...parts.filter((part): part is Node => part !== null));
  };
  const row = (o: Row) => {
    const address = o.url?.replace(/^https:\/\//, "") ?? "Address not recorded";
    const link = o.url ? h("a", { href: o.url }, address) : h("span", {}, address);
    link.addEventListener("click", (e) => { e.preventDefault(); if (o.url) void call("open_url", { url: o.url }).catch(() => {}); });
    const down = h("button", { type: "button", class: "danger" }, o.busy ? "Taking down…" : "Take down");
    down.disabled = !!o.busy;
    down.setAttribute("aria-label", `Take down ${address}`);
    down.addEventListener("click", () => void takeDown(o));
    // A removed project has no Deploy tab to deploy again from.
    const pack = o.state === "paused" ? "Paused: there weren't enough Yoke credits for its next 30 days, so its address shows a paused page until you take it down." : packLine(o, true).text;
    return h("li", {}, link, h("p", { class: "help" }, pack), down, o.error ? h("p", { role: "alert" }, o.error) : null);
  };
  const run = async () => {
    if (checking) return;
    checking = true; failed = undefined; draw();
    try { found = await call<Orphan[] | null>("orphan_previews"); }
    catch (e) { failed = reason(e, "That didn't go through. Try again."); }
    finally { checking = false; draw(); }
  };
  const takeDown = async (o: Row) => {
    if (o.busy) return;
    o.busy = true; o.error = undefined; draw();
    try {
      const entry = await call<{ ok: boolean; reason?: string }>("orphan_take_down", { id: o.id });
      if (entry.ok) found = found?.filter((x) => x.id !== o.id);
      else o.error = entry.reason ?? "That didn't go through. Try again.";
    } catch (e) { o.error = reason(e, "That didn't go through. Try again."); }
    finally { o.busy = false; draw(); }
  };
  draw();
  return box;
}
