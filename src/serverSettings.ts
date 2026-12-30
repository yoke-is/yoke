// Settings > Server: use a Yoke server the person runs instead of yoke.is. Before Yoke keeps
// one, the person confirms its address and the domain its sign-in page is on, and again
// whenever the server names a different sign-in.
import { button, h } from "./dom";
import { confirmDialog } from "./components/confirmDialog";
import { settingsHelp } from "./settingsDetails";
import type { Call } from "./settings";

export type Choice = { address: string; issuer: string; client_id: string };
type View = { chosen: Choice | null; overridden_by: string | null; problem?: string | null };

function msg(e: unknown): string {
  return e && typeof e === "object" && "message" in e ? String((e as { message: unknown }).message) : String(e);
}

const host = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

export function serverSection(call: Call): HTMLElement {
  const el = h("section", { class: "server", "aria-label": "Server" });
  const address = h("input", { name: "server_address", type: "url", "aria-label": "Server address", placeholder: "https://example.com", spellcheck: "false" });
  const shown = h("p", { role: "status" });
  const notice = h("div", {});
  // What the latest check of the chosen server found, apart from the notice and its Undo.
  const checked = h("div", {});
  let busy = false;

  // What leaving the chosen server costs: what is shared there waits until it is chosen again.
  let current: string | null = null;
  let leaving = "";
  // Asks the person to confirm `c`, then keeps it, with Undo.
  const confirm = (c: Choice, from: HTMLElement) =>
    confirmDialog({
      title: `Use ${c.address}?`,
      detail: `Projects you share, invites, credits and your sign-in will go to ${c.address}. You'll sign in on a page at ${host(c.issuer)}, which that server names. Continue only if you run this server or trust who does.${c.address === current ? "" : leaving}`,
      yes: "Use this server",
      from,
      act: () => void keep(c, `Now using ${c.address}. Sign in to it from the account menu.`),
    });

  // Each save or Undo first takes away the last Undo, so one press undoes one change.
  const keep = async (choice: Choice | null, done: string) => {
    notice.replaceChildren();
    try {
      await call("server_set", { choice });
      notice.replaceChildren(h("p", {}, done, " ", button("Undo", () => void undo())));
    } catch (e) {
      notice.replaceChildren(h("p", { class: "notice" }, msg(e)));
    }
    await draw();
  };

  const undo = async () => {
    notice.replaceChildren();
    try {
      const now = await call<Choice | null>("server_undo");
      notice.replaceChildren(h("p", {}, `Back to ${now?.address ?? "yoke.is"}.`));
    } catch (e) {
      notice.replaceChildren(h("p", { class: "notice" }, msg(e)));
    }
    await draw();
  };

  const check = button("Use this server", () => void (async () => {
    if (busy) return;
    busy = true;
    check.disabled = true;
    notice.replaceChildren(h("p", {}, "Asking the server how to sign in…"));
    try {
      const c = await call<Choice>("server_check", { address: address.value });
      notice.replaceChildren();
      confirm(c, check);
    } catch (e) {
      notice.replaceChildren(h("p", { class: "notice" }, msg(e)));
    } finally {
      busy = false;
      check.disabled = false;
    }
  })());
  const useYoke = button("Use yoke.is", () => {
    const go = () => void keep(null, "Now using yoke.is.");
    if (leaving) confirmDialog({ title: "Use yoke.is?", detail: leaving.trim(), yes: "Use yoke.is", from: useYoke, act: go });
    else go();
  });
  useYoke.hidden = true; // until the first draw knows the choice and what leaving it costs

  // Only the latest draw writes, so a slow check of a server the person just left says nothing.
  let draws = 0;
  async function draw() {
    const mine = ++draws;
    let view: View | null;
    try {
      view = await call<View | null>("server_get");
    } catch (e) {
      shown.textContent = `Yoke couldn't read which server it uses: ${msg(e)}`;
      [useYoke.hidden, leaving] = [false, ""]; // the way back to yoke.is stays open
      return;
    }
    if (mine !== draws) return;
    checked.replaceChildren();
    const c = view?.chosen ?? null;
    current = c?.address ?? null;
    leaving = c && !view?.overridden_by ? ` Anything shared on ${c.address} stops working until you choose it again and reopen Yoke. Nothing is deleted.` : "";
    if (view?.problem) checked.replaceChildren(h("p", { class: "notice" }, view.problem));
    shown.textContent = c ? `Using ${c.address}, signing in at ${host(c.issuer)}.` : "Using yoke.is.";
    if (view?.overridden_by) shown.textContent += ` YOKE_RELAY sets ${view.overridden_by} instead while it's set.`;
    useYoke.hidden = !c;
    if (!c) return;
    // A server that now names a different sign-in is asked about again before Yoke uses it.
    try {
      const now = await call<Choice>("server_check", { address: c.address });
      if (mine !== draws) return;
      if (now.issuer !== c.issuer || now.client_id !== c.client_id) {
        const review = button("Review", () => confirm(now, review));
        checked.replaceChildren(h("p", { class: "notice" }, `${c.address} now asks you to sign in at ${host(now.issuer)}. `, review));
      }
    } catch (e) {
      if (mine === draws) checked.replaceChildren(h("p", { class: "notice" }, `Couldn't check ${c.address}'s sign-in just now: ${msg(e)}`));
    }
  }

  el.append(
    h("h2", {}, "Server"),
    h("p", { class: "help" }, "Use a Yoke server you run instead of yoke.is."),
    settingsHelp(
      "Projects you share from now on, invites, credits and your sign-in go to the server you choose. Projects you already shared stay on the server they're on. The address must start with https:// (http:// works only for localhost or 127.0.0.1).",
    ),
    shown,
    h("div", { class: "row" }, address, check, useYoke),
    notice,
    checked,
  );
  void draw();
  return el;
}
