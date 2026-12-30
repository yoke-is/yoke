// The Instant replies switch, in Settings' Concierge section.

import { state } from "../app";
import { controlContext, withContext } from "../context";
import { h } from "../dom";
import { peopleOnly, plainSentence, type Project } from "../logic";
import type { Call } from "../settings";
import { settingsHelp } from "../settingsDetails";

/** What the core's `instant_replies` answers (src-tauri/src/chat/instant_replies.rs). */
export interface InstantStanding {
  on: boolean;
  /** Why messages take the usual path although it is on. */
  trouble: string | null;
}

/** How often the open switch reads whether it works, which can change by itself. */
const LOOK_MS = 3000;

/** The switch for the host's project `p`; null when it has no agents to hand a message to. */
export function instantReplies(p: Project, call: Call): HTMLElement | null {
  if (peopleOnly(p, state.status.get(p.id))) return null;
  const box = h("input", { type: "checkbox", name: "instant-replies" }) as HTMLInputElement;
  const note = h("p", { class: "help", role: "status" });
  const label = h("label", { class: "check" }, box, h("span", {}, "Instant replies"));
  let on = false;
  let changes = 0;
  let unsaved = false;
  const show = (now: InstantStanding) => {
    box.checked = on = now.on;
    unsaved = false;
    const said = now.trouble ? `${now.trouble} Until that changes, messages go without an instant reply.` : "";
    // Written again, a screen reader would read it again.
    if (note.textContent !== said) note.textContent = said;
    withContext(label, controlContext(`Turn Instant replies ${on ? "off" : "on"} for ${p.name}`, p));
  };
  const ask = async (cmd: string, args: object, failed: string) => {
    // Disabling it drops the keyboard's place, so that is put back.
    const focused = document.activeElement === box;
    box.disabled = true;
    changes++;
    try {
      show(await call<InstantStanding>(cmd, { id: p.id, ...args }));
      box.disabled = false;
    } catch (e) {
      box.checked = on;
      unsaved = true;
      note.textContent = plainSentence(call, e, { from: "Yoke", failed });
      // What it is now isn't known after a failed read, so it can't be changed either.
      box.disabled = cmd === "instant_replies";
    }
    if (focused) box.focus({ preventScroll: true });
  };
  box.addEventListener("change", () => void ask("set_instant_replies", { on: box.checked }, "Yoke couldn't change Instant replies."));
  // What it says while it is on. A look that a click overtook is dropped, as is one that fails, and
  // a change that wasn't saved stays said until the next one.
  const look = async () => {
    const before = changes;
    const now = on && !box.disabled && !unsaved ? await call<InstantStanding>("instant_replies", { id: p.id }).catch(() => null) : null;
    if (now && before === changes) show(now);
    if (row.isConnected) setTimeout(() => void look(), LOOK_MS);
  };
  void ask("instant_replies", {}, "Yoke couldn't check Instant replies.");
  setTimeout(() => void look(), LOOK_MS);
  const row = h(
    "div",
    { class: "instant-replies" },
    label,
    note,
    settingsHelp(
      `When you write in ${p.name}, a quick Claude session answers within seconds, or says which agent it passed your message to. It uses your own Claude accounts, and gets your message, the channel's recent chat, people's names, task titles and what each agent is doing.`,
      "Messages in private channels and from people you invited go straight to your agents. While it's on, the front desk agent isn't used. Turn it off any time: what was already passed on still gets its answer.",
    ),
  );
  return row;
}
