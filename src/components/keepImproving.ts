// The Keep improving switch, at the top of Settings: tasks end with a short look back, and the
// project's Concierge keeps an improver agent that works the lessons.

import { call, loadProjects, showNotice, state } from "../app";
import { tellConcierge } from "../chat";
import { controlContext, withContext } from "../context";
import { h } from "../dom";
import { improvingMessage } from "../improvingLogic";
import { peopleOnly, type Project, type UiError } from "../logic";
import { isGuestIn } from "../role";
import { settingsHelp } from "../settingsDetails";

/** The project open behind Settings when it is this Mac's own: some sections are about it. */
export const ownProjectOpen = (): Project | undefined => state.projects.find((p) => p.id === state.selected && !isGuestIn(p.id));

/** Settings' first section: the switch for the project open behind Settings, or nothing when
 *  none is open or it is someone else's project. */
export function keepImprovingSection(): HTMLElement | null {
  const p = ownProjectOpen();
  const box = p && keepImproving(p);
  if (!p || !box) return null;
  return h(
    "section",
    { class: "keep-improving-settings" },
    h("h2", {}, "Keep improving"),
    settingsHelp(
      `For ${p.name}. Every task ends with a short look back at what would have made it easier, and each lesson is filed as a task. An improver agent turns those lessons into small fixes.`,
      "New projects start with it on.",
    ),
    box,
  );
}

/** The switch for `p`; null in a guest's window, which can't change the host's projects. */
export function keepImproving(p: Project): HTMLElement | null {
  if (isGuestIn(p.id)) return null;
  const box = h("input", { type: "checkbox", name: "keep-improving" }) as HTMLInputElement;
  box.checked = !!p.improving;
  box.addEventListener("change", () => void setImproving(p, box));
  const label = h(
    "label",
    { class: "check keep-improving-switch", title: "Every task ends with a short look back; an improver agent turns its lessons into small fixes" },
    box,
    h("span", {}, "Keep improving this project"),
  );
  return stamp(label, p, !!p.improving);
}

/** Names what the next click does, so a person asking about the switch hears the current state. */
const stamp = <E extends Element>(label: E, p: Project, on: boolean) =>
  withContext(label, controlContext(`Turn Keep improving ${on ? "off" : "on"} for ${p.name}`, p));

async function setImproving(p: Project, box: HTMLInputElement) {
  const on = box.checked;
  // Held until the Concierge has the message, so a second click can't cross it.
  box.disabled = true;
  try {
    try {
      await call("set_improving", { id: p.id, on });
    } catch (e) {
      box.checked = !on;
      showNotice(`Couldn't change Keep improving for ${p.name}: ${(e as UiError).message}`);
      return;
    }
    if (box.parentElement) stamp(box.parentElement, p, on);
    await loadProjects();
    // The Concierge sets up, or takes down, the improver; its reply shows in the thread.
    // Yoke's own setup: a paused Concierge takes it on resuming, without a note to the person.
    // With no agents yet, the Concierge that comes later has the choice in its instructions.
    const told = peopleOnly(p, state.status.get(p.id)) || await tellConcierge(p, improvingMessage(p, on), true).catch(() => false);
    if (!told) showNotice(`Keep improving is ${on ? "on" : "off"} for ${p.name}, but the Concierge didn't get the message to ${on ? "set up" : "remove"} the improver.`);
  } finally {
    box.disabled = false;
  }
}
