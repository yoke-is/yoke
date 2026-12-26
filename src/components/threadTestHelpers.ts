// For tests of how an answer is drawn: the chat with each thread's own messages laid out under the
// message it hangs from, as the thread panel draws them. Use it in place of "./chatView".
import type { Project } from "../logic";
import { chatView as chat, threadMessages } from "./chatView";
import { placeHelpEmails } from "./helpCard";

export * from "./chatView";

export function chatView(p: Project): HTMLElement {
  const el = chat(p);
  for (const bar of el.querySelectorAll<HTMLElement>(".thread-bar")) bar.after(...(threadMessages(p, bar.dataset.thread!)?.replies ?? []));
  placeHelpEmails(el);
  return el;
}
