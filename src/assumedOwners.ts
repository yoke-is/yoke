import { keyedSettingsDetails, settingsHelp } from "./settingsDetails";
import type { Call } from "./settings";
import { h } from "./dom";

/** How many are named before the rest fold away. */
const NAMED = 6;

/** `Assumed` in src-tauri/src/owners.rs. */
interface Assumed { me: string; was: string; yours: boolean; agents: [project: string, cook: string][] }

/**
 * Agents added while nobody was signed in, which Yoke took as this person's because no one else has
 * signed in on this Mac. Undo says they aren't, and the same button then takes them back.
 */
export function assumedOwners(call: Call, nameOf: (project: string, cook: string) => string): HTMLElement {
  const box = h("div", { class: "assumed-owners", "aria-live": "polite" });
  const show = (all: Assumed[], focus?: string, problem?: string) => {
    if (!all.length) return box.replaceChildren(...(problem ? [h("p", { class: "help", role: "alert" }, problem)] : []));
    const rows = all.map((a) => {
      const change = h("button", { type: "button" }, a.yours ? "Undo" : "They're mine");
      const all = a.agents.map(([project, cook]) => nameOf(project, cook));
      const more = all.length - NAMED;
      const names = more > 0 ? `${all.slice(0, NAMED).join(", ")} and ${more} more` : all.join(", ");
      change.setAttribute("aria-label", `${change.textContent}: ${names}`);
      change.dataset.was = a.was;
      change.addEventListener("click", () => {
        for (const b of box.querySelectorAll("button")) b.disabled = true;
        let problem: string | undefined;
        void call("agent_owner_claim", { me: a.me, was: a.was, yours: !a.yours })
          .catch((e: { message?: string } | null) => { problem = e?.message || "That wasn't saved. Try again."; })
          .then(() => read(a.was, problem));
      });
      return h("div", {},
        h("div", { class: "row" }, h("span", {}, h("strong", {}, a.yours ? "Yours: " : "Not yours: "), names), change),
        more > 0 ? keyedSettingsDetails(`assumed ${a.was}`, `All ${all.length} agents`, h("p", { class: "help" }, all.join(", "))) : "");
    });
    box.replaceChildren(
      h("h3", {}, "Added while signed out"),
      h("p", { class: "help" }, "These agents were added while nobody was signed in to Yoke. No one else had signed in on this Mac, so Yoke took them as yours."),
      ...rows,
      ...(problem ? [h("p", { class: "help", role: "alert" }, problem)] : []),
      settingsHelp("Yoke can move your agents off a full Claude account. Undo if someone else added these: they then stay on the account they use, and Yoke asks you about agents added while signed out from then on."),
    );
    if (focus) [...box.querySelectorAll<HTMLElement>("button")].find((b) => b.dataset.was === focus)?.focus();
  };
  const read = (focus?: string, problem?: string) =>
    call<Assumed[] | null>("agent_owner_assumed").then((all) => show(Array.isArray(all) ? all : [], focus, problem), () => show([], undefined, problem));
  void read();
  return box;
}
