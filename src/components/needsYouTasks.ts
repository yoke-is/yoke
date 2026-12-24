import { chat } from "../chat";

/** The project's open tasks labelled needs-you, in id order, as the Inbox and the Board tab's label count them. An epic's
 *  label isn't a decision anyone can act on from here, so it isn't counted. */
export function needsYouTasks(project: string): string[] {
  const marks = chat.beadMarks.get(project);
  return [...(chat.beadNeedsYou.get(project) ?? [])]
    .filter((id) => marks?.get(id)?.epic === false)
    .sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
}
