// The line that says an agent waits on the person's answer in the chat, and opens the chat at
// the oldest of its questions.

import { select, setMode } from "../app";
import { waitingOnYouLine } from "../agentLogic";
import { button } from "../dom";
import type { AgentState, Project } from "../logic";
import { questionsOf } from "./agentColor";
import { showAnswerInChat } from "./chatView";

/** Open `p`'s chat at the oldest question `a` is waiting on an answer to. */
export function openQuestions(p: Project, a: Pick<AgentState, "name" | "role">) {
  const first = questionsOf(p, a)[0];
  if (!first || !("text" in first)) return;
  select(p.id);
  setMode({ kind: "view" });
  showAnswerInChat({ project: p.id, projectName: p.name, key: first.id, at: first.at, who: "", text: first.text });
}

/** "Waiting on your answer · 3 questions since Dec 20" as a link to the chat, or null when no
 *  question of `a`'s waits. `cls` is the line's class where it is drawn; `first` runs before
 *  the chat opens, as the live view closes itself so the chat shows. */
export function questionsLink(p: Project, a: Pick<AgentState, "name" | "role">, cls: string, first?: () => void): HTMLElement | null {
  const asked = questionsOf(p, a);
  if (!asked.length) return null;
  const b = button(waitingOnYouLine(asked), () => (first?.(), openQuestions(p, a)), `link ${cls}`);
  b.setAttribute("title", "Open the chat at the oldest question");
  return b;
}
