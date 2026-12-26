// A message reference keeps its full destination while showing a compact chat label.
import { MessageSquare } from "lucide";
import { button } from "../dom";
import { icon } from "./icons";

/** A full chat destination (including an optional reply index) behind its short label. */
export function messagePill(key: string, show: (key: string) => void): HTMLButtonElement {
  const id = key.split("#")[0];
  const pill = button([icon(MessageSquare, 12), `msg-${id.slice(-7)}`], () => show(key), "chip msg-pill");
  const reply = key.split("#")[1];
  pill.title = `Show Yoke message ${id}${reply === undefined ? "" : ` reply ${Number(reply) + 1}`} in chat`;
  pill.setAttribute("aria-label", `${pill.textContent}. ${pill.title}`);
  return pill;
}

/** Decorate explicit Yoke message citations, each a message's id or its reply's `id#n`
 *  (`s-` starts the id of one read from the project's server);
 *  other text keeps its caller's bead/code rendering. */
export function messageReferences(text: string, show: (id: string) => void, decorate: (text: string) => (Node | string)[] = (t) => [t]): (Node | string)[] {
  const refs = /(?<![\w./:-])(?:Yoke msg |msg-)((?:s-)?[0-7][0-9A-HJKMNP-TV-Z]{25}(?:#\d+)?)(?![\w-])/g;
  const parts: (Node | string)[] = [];
  let at = 0;
  for (const match of text.matchAll(refs)) {
    parts.push(...decorate(text.slice(at, match.index)));
    const id = match[1];
    const pill = messagePill(id, show);
    parts.push(pill);
    at = match.index! + match[0].length;
  }
  parts.push(...decorate(text.slice(at)));
  return parts;
}

/** Decorate prose text nodes while preserving any existing bead, PR or copy controls. */
export function decorateMessageReferences(root: HTMLElement, show: (id: string) => void): void {
  // A caller's own decorating can leave one citation in several text nodes.
  root.normalize();
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  while (walk.nextNode()) {
    const node = walk.currentNode as Text;
    if ((node.data.includes("Yoke msg ") || node.data.includes("msg-")) && !node.parentElement?.closest("button, a, code, pre")) nodes.push(node);
  }
  for (const node of nodes) node.replaceWith(...messageReferences(node.data, show));
}
