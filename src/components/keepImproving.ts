// The agents panel's Keep improving switch: tasks end with a short look back, and the
// project's Concierge keeps an improver agent that works the lessons.

import { call, loadProjects, showNotice } from "../app";
import { tellConcierge } from "../chat";
import { controlContext, withContext } from "../context";
import { h } from "../dom";
import { improvingMessage } from "../improvingLogic";
import type { Project, UiError } from "../logic";
import { isGuestIn } from "../role";

/** The switch for `p`; null in a guest's window, which can't change the host's projects. */
export function keepImproving(p: Project): HTMLElement | null {
  if (isGuestIn(p.id)) return null;
  const box = h("input", { type: "checkbox", name: "keep-improving" }) as HTMLInputElement;
  box.checked = !!p.improving;
  box.addEventListener("change", () => void setImproving(p, box));
  return withContext(
    h(
      "label",
      { class: "keep-improving", title: "Every task ends with a short look back; an improver agent turns its lessons into small fixes" },
      box,
      h("span", {}, "Keep improving this project"),
    ),
    controlContext(`Turn Keep improving ${p.improving ? "off" : "on"} for ${p.name}`, p),
  );
}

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
    await loadProjects();
    // The Concierge sets up, or takes down, the improver; its reply shows in the thread.
    // Yoke's own setup: a paused Concierge takes it on resuming, without a note to the person.
    const told = await tellConcierge(p, improvingMessage(p, on), true).catch(() => false);
    if (!told) showNotice(`Keep improving is ${on ? "on" : "off"} for ${p.name}, but the Concierge didn't get the message to ${on ? "set up" : "remove"} the improver.`);
  } finally {
    box.disabled = false;
  }
}
