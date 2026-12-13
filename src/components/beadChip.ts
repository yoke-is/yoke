// A bead's pill, the same wherever it shows (a chat message, the composer, an agent's row):
// its status mark, its priority and size badge and its id; a click opens its card on the Board.

import { setView } from "../app";
import { openBead } from "../board";
import { beadLabel, pillDot, pillWords, priorityLabel } from "../boardLogic";
import { chat } from "../chat";
import { controlContext, withContext } from "../context";
import { button } from "../dom";
import { markIcon } from "./beadMark";
import { chiclet } from "./chiclet";

/** A bead’s status, priority, known size and id; a click opens its card on the Board. */
export function beadChip(id: string, project: string): HTMLElement {
  const open = () => {
    setView("board");
    void openBead(id);
  };
  const column = chat.beadColumns.get(project)?.get(id);
  // Its column alone, until the marks are worked out from the project's beads.
  const needsYou = chat.beadNeedsYou.get(project)?.has(id) ?? false;
  const mark = chat.beadMarks.get(project)?.get(id) ?? (column ? { epic: false, color: pillDot(column, needsYou), words: pillWords(column, needsYou) } : undefined);
  const priority = chat.beadPriority.get(project);
  const dot = markIcon(mark, column);
  // Before the project's beads are read there's no priority to show.
  const size = chat.beadSize.get(project)?.get(id);
  const prio = priority?.has(id) ? chiclet(priority.get(id) ?? null, size) : null;
  const kids: (HTMLElement | SVGElement | string)[] = [dot];
  if (prio) {
    prio.setAttribute("aria-hidden", "true");
    kids.push(prio);
  }
  kids.push(beadLabel(id, chat.beadMarks.get(project)?.get(id)?.epic));
  const pill = button(kids, open, "chip bead-pill");
  const name = priority?.has(id) ? (priorityLabel(priority.get(id) ?? null) ?? "No priority") : null;
  pill.title = `${id}${mark ? ` · ${mark.words}${name ? ` · ${name}` : ""}${size ? ` · Size ${size}` : ""}` : ""} · open on the board`;
  return withContext(pill, controlContext(`Open bead ${id} on the board`));
}
