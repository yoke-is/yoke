// The Inbox's card for a project with too many Urgent tasks: those nothing has happened on, to
// lower to High or keep, and what the last answers did, with their Undo.
import { inboxShown } from "../app";
import { beadTitle } from "../chat";
import { button, focusKeyed, h } from "../dom";
import { isRemoteAgent } from "../logic";
import { ownProjects } from "../role";
import { dismissUrgentProblem, keepUrgent, lookUrgent, lowerUrgent, undoUrgent, urgentBusy, urgentIn, urgentProblem } from "../urgent";
import { answerWords, rowWhy, type UrgentAnswer } from "../urgentLogic";
import { beadChip } from "./beadChip";


const hosted = () => ownProjects().filter((p) => !isRemoteAgent(p));

/** The projects that have a list waiting for an answer. */
export const urgentProjects = (): { project: string }[] => hosted().filter((p) => urgentIn(p.id).rows.length).map((p) => ({ project: p.id }));

function answered(project: string, a: UrgentAnswer): HTMLElement {
  const { words, unsure, undo } = answerWords(a);
  const b = undo ? focusKeyed(button("Undo", () => void undoUrgent(project, a.id), "link"), `urgent:${project}:undo:${a.id}`, `urgent:${project}:lower`) : null;
  if (b) b.disabled = urgentBusy(project);
  return h("p", { class: "urgent-answer muted" }, words, " ", ...unsure.flatMap((id) => [beadChip(id, project, { inInbox: inboxShown() }), " "]), b);
}

function card(project: string, name: string): HTMLElement | null {
  const { urgent, rows, answers } = urgentIn(project);
  const problem = urgentProblem(project);
  if (!rows.length && !answers.length && !problem) return null;
  const busy = urgentBusy(project);
  const ids = rows.map((r) => r.id);
  const one = rows.length === 1;
  const key = (what: string) => `urgent:${project}:${what}`;
  const press = (label: string, act: () => void, cls: string, what: string) => {
    const b = focusKeyed(button(label, act, cls), key(what), key("lower"), ...[...answers].reverse().map((a) => key(`undo:${a.id}`)));
    b.disabled = busy;
    return b;
  };
  return h("li", { class: "urgent-ask", "aria-label": name },
    rows.length ? h("p", { class: "urgent-says" }, h("b", {}, `${urgent} tasks in ${name} are Urgent.`), one ? " This one hasn't been edited or commented on for a day or more." : ` These ${rows.length} haven't been edited or commented on for a day or more.`) : h("p", { class: "urgent-says" }, h("b", {}, name)),
    rows.length ? h("ul", { class: "urgent-rows" }, ...rows.map((r) => h("li", {},
      h("div", { class: "urgent-about" }, beadChip(r.id, project, { inInbox: inboxShown() }), h("span", { class: "urgent-title" }, beadTitle(project, r.id) ?? r.id), h("span", { class: "muted" }, rowWhy(r))),
      one ? null : (() => {
        const keep = press("Keep", () => void keepUrgent(project, [r.id]), "link", `keep:${r.id}`);
        keep.setAttribute("aria-label", `Keep ${beadTitle(project, r.id) ?? r.id} Urgent`);
        return keep;
      })()))) : null,
    rows.length ? h("div", { class: "urgent-actions" },
      press(one ? "Lower it to High" : `Lower ${rows.length} to High`, () => void lowerUrgent(project, ids), "btn", "lower"),
      press(one ? "Keep it Urgent" : "Keep all Urgent", () => void keepUrgent(project, ids), "link", "keep"),
      busy ? h("span", { class: "muted", role: "status" }, "Saving…") : null) : null,
    ...answers.map((a) => answered(project, a)),
    problem ? h("p", { class: "urgent-problem", role: "alert" }, problem, " ", focusKeyed(button("Dismiss", () => dismissUrgentProblem(project), "link"), key("dismiss"), key("lower"))) : null);
}

/** The Inbox's section, for the projects `shows` lets through; null when none has anything. */
export function urgentSection(shows: (project: string) => boolean): HTMLElement | null {
  for (const p of hosted()) void lookUrgent(p.id);
  const shown = hosted().filter((p) => shows(p.id));
  const cards = shown.flatMap((p) => card(p.id, p.name) ?? []);
  if (!cards.length) return null;
  const waiting = shown.filter((p) => urgentIn(p.id).rows.length).length;
  // Once every list is answered there may no longer be too many.
  const title = waiting ? "Too many Urgent tasks" : "Urgent tasks";
  return h("section", { class: "inbox-section", "aria-label": title },
    h("h2", {}, title, waiting ? h("span", { class: "inbox-count" }, String(waiting)) : null),
    h("ul", { class: "inbox-items" }, ...cards));
}
