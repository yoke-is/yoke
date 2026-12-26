// Settings' Concierge section: what the Concierge of the project open behind Settings runs on.

import { state } from "../app";
import { h } from "../dom";
import { plainSentence } from "../logic";
import { isGuestIn } from "../role";
import type { Call } from "../settings";
import { settingsHelp } from "../settingsDetails";

/** What the core's `concierge_model` answers (src-tauri/src/concierge_model.rs). */
export interface ConciergeOffer {
  picks: { id: string; unavailable: string | null }[];
  chosen: string;
  shared_with: string[];
}

const LABELS: Record<string, string> = {
  default: "Claude Code's default model",
  opus: "Claude Opus",
  fable: "Claude Fable",
  codex: "Codex",
};

/** The section, or null when no project is open or it is someone else's. Built once for each opening of
 *  Settings, since reading the picks asks each runtime whether it is signed in. */
export function conciergeModelSection(call: Call): HTMLElement | null {
  const p = state.projects.find((x) => x.id === state.selected);
  if (!p || isGuestIn(p.id)) return null;
  const select = h("select", { name: "concierge-model" }) as HTMLSelectElement;
  const note = h("p", { class: "help", role: "status" });
  const again = h("button", { type: "button" }, "Try again");
  const shared = h("p", { class: "help" });
  let chosen = "";

  const load = async () => {
    select.disabled = true;
    again.hidden = shared.hidden = true;
    note.textContent = "Checking what it can run on…";
    try {
      const offer = await call<ConciergeOffer>("concierge_model", { id: p.id });
      select.replaceChildren(...offer.picks.map(({ id, unavailable }) => {
        const option = h("option", { value: id }, (LABELS[id] ?? id) + (unavailable ? `: ${unavailable}` : ""));
        option.disabled = !!unavailable;
        return option;
      }));
      select.value = chosen = offer.chosen;
      select.disabled = false;
      note.textContent = "";
      shared.hidden = !offer.shared_with.length;
      shared.textContent = `This also changes ${offer.shared_with.join(", ")}: same Concierge.`;
    } catch (e) {
      note.textContent = plainSentence(call, e, { from: "Yoke", failed: "Yoke couldn't check what it can run on." });
      again.hidden = false;
    }
  };

  select.addEventListener("change", async () => {
    const pick = select.value;
    // Disabling it drops the keyboard's place, so that is put back.
    const focused = document.activeElement === select;
    select.disabled = true;
    try {
      await call("set_concierge_model", { id: p.id, pick });
      chosen = pick;
      note.textContent = `Saved for ${p.name}. Its Concierge doesn't switch to it yet.`;
    } catch (e) {
      select.value = chosen;
      note.textContent = plainSentence(call, e, { from: "Yoke", failed: "Yoke couldn't save that." });
    }
    select.disabled = false;
    if (focused) select.focus({ preventScroll: true });
  });
  again.addEventListener("click", () => void load());
  void load();
  return h(
    "section",
    { class: "concierge-model-settings" },
    h("h2", {}, "Concierge"),
    h("label", {}, "Model ", select),
    note,
    again,
    shared,
    settingsHelp(`The model you want for ${p.name}'s Concierge. Yoke only saves the choice for now: the Concierge keeps running as it is. Each project keeps its own choice, except that projects with the same Concierge share one. What can't run on the project's Mac is greyed out, with the reason.`),
  );
}
