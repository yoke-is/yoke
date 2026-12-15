import { settingsHelp } from "./settingsDetails";
import type { Call } from "./settings";
import { h } from "./dom";

export interface MomentRate { kind: string; fires: number; dismissed: number }

/** Reads local history only; this view never changes a moment's enabled state. */
export function momentNoise(call: Call, projects: readonly { id: string; name: string }[] = []): HTMLElement {
  const box = h("div", { class: "moment-noise", "aria-label": "Moment noise", "aria-live": "polite" }, h("h3", {}, "Moment noise"), h("p", { class: "help" }, "Reading local counts…"));
  void call<{ rates: MomentRate[]; unavailable: string[] }>("memory_noise").then(({ rates: rows, unavailable }) => {
    const warnings = unavailable.map((id) => h("p", { class: "help" }, `Local history for ${projects.find((project) => project.id === id)?.name ?? "a project"} couldn't be read. Its counts are excluded. Turn Memory off and on for that project above to reset its local history.`));
    const table = h("table", {}, h("thead", {}, h("tr", {}, ...["Moment", "Fires", "Dismissed", "Dismiss rate", "Suggestion"].map((text) => h("th", { scope: "col" }, text)))));
    const body = h("tbody");
    for (const row of rows) {
      body.append(h("tr", {}, h("th", { scope: "row" }, row.kind), h("td", {}, String(row.fires)), h("td", {}, String(row.dismissed)), h("td", {}, row.fires ? `${Math.round(row.dismissed / row.fires * 100)}%` : "—"), h("td", {}, row.dismissed * 2 > row.fires ? "Consider switching this moment off in Sparkle." : "")));
    }
    table.append(body);
    box.replaceChildren(h("h3", {}, "Moment noise"), settingsHelp("Unique finds kept on this Mac, across projects with Memory on. Dismiss a find in Memory to give feedback; Undo removes that dismissal from the rate. No moment is switched off automatically. Turning Memory off for a project clears its local history."), ...warnings, rows.length ? table : h("p", { class: "help" }, unavailable.length ? "No readable counts are available." : "No finds recorded yet."));
  }).catch(() => {
    box.replaceChildren(h("h3", {}, "Moment noise"), h("p", { class: "help" }, "Couldn't read local moment counts. Reopen Settings to try again."));
  });
  return box;
}
