// A message reference keeps its full destination while showing a compact chat label.
import { MessageSquare } from "lucide";
import { button } from "../dom";
import { icon } from "./icons";

/** Decorate explicit Yoke message citations; other text keeps its caller's bead/code rendering. */
export function messageReferences(text: string, show: (id: string) => void, decorate: (text: string) => (Node | string)[] = (t) => [t]): (Node | string)[] {
  const refs = /\bYoke msg ([0-7][0-9A-HJKMNP-TV-Z]{25})\b/g;
  const parts: (Node | string)[] = [];
  let at = 0;
  for (const match of text.matchAll(refs)) {
    parts.push(...decorate(text.slice(at, match.index)));
    const id = match[1];
    const pill = button([icon(MessageSquare, 12), `msg-${id.slice(-7)}`], () => show(id), "chip msg-pill");
    pill.title = `Show Yoke message ${id} in chat`;
    pill.setAttribute("aria-label", `Show Yoke message ${id} in chat`);
    parts.push(pill);
    at = match.index! + match[0].length;
  }
  parts.push(...decorate(text.slice(at)));
  return parts;
}

/** Decorate prose text nodes while preserving any existing bead, PR or copy controls. */
export function decorateMessageReferences(root: HTMLElement, show: (id: string) => void): void {
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  while (walk.nextNode()) {
    const node = walk.currentNode as Text;
    if (node.data.includes("Yoke msg ") && !node.parentElement?.closest("button, a, code, pre")) nodes.push(node);
  }
  for (const node of nodes) node.replaceWith(...messageReferences(node.data, show));
}
