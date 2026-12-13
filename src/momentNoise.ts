import type { Call } from "./settings";
import { h } from "./dom";

export interface MomentRate { kind: string; fires: number; dismissed: number }

/** Reads local history only; this view never changes a moment's enabled state. */
export function momentNoise(call: Call): HTMLElement {
  const box = h("div", { class: "moment-noise", "aria-label": "Moment noise", "aria-live": "polite" }, h("h3", {}, "Moment noise"), h("p", { class: "help" }, "Reading local counts…"));
  void call<MomentRate[]>("memory_noise").then((rows) => {
    const table = h("table", {}, h("thead", {}, h("tr", {}, ...["Moment", "Fires", "Dismissed", "Dismiss rate", "Suggestion"].map((text) => h("th", { scope: "col" }, text)))));
    const body = h("tbody");
    for (const row of rows) {
      body.append(h("tr", {}, h("th", { scope: "row" }, row.kind), h("td", {}, String(row.fires)), h("td", {}, String(row.dismissed)), h("td", {}, row.fires ? `${Math.round(row.dismissed / row.fires * 100)}%` : "—"), h("td", {}, row.dismissed * 2 > row.fires ? "Consider switching this moment off in Sparkle." : "")));
    }
    table.append(body);
    box.replaceChildren(h("h3", {}, "Moment noise"), h("p", { class: "help" }, "Unique finds kept on this Mac, across projects with Memory on. Dismiss a find in Memory to give feedback; Undo removes that dismissal from the rate. No moment is switched off automatically. Turning Memory off for a project clears its local history."), rows.length ? table : h("p", { class: "help" }, "No finds recorded yet."));
  }).catch(() => {
    box.replaceChildren(h("h3", {}, "Moment noise"), h("p", { class: "help" }, "Couldn't read local moment counts. Reopen Settings to try again."));
  });
  return box;
}
