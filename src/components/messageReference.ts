// A message reference keeps its full destination while showing a compact chat label.
import { MessageSquare } from "lucide";
import { button } from "../dom";
import { icon } from "./icons";

/** A full chat destination (including an optional reply index) behind its short label. */
export function messagePill(key: string, show: (key: string) => void): HTMLButtonElement {
  const id = key.split("#")[0];
  const pill = button([icon(MessageSquare, 12), `msg-${id.slice(-7)}`], () => show(key), "chip msg-pill");
  const reply = key.split("#")[1];
  // The label is too short to tell whether only the host sees that message (`hostOnlyParts` in drag/gesture.ts).
  pill.dataset.cites = id;
  pill.title = `Show Yoke message ${id}${reply === undefined ? "" : ` reply ${Number(reply) + 1}`} in chat`;
  pill.setAttribute("aria-label", `${pill.textContent}. ${pill.title}`);
  return pill;
}

/** Decorate explicit Yoke message citations; other text keeps its caller's bead/code rendering. One
 *  `known` turns down stays text. */
export function messageReferences(text: string, show: (id: string) => void, decorate: (text: string) => (Node | string)[] = (t) => [t], known: (id: string) => boolean = () => true): (Node | string)[] {
  const refs = /(?<![\w./:-])(?:Yoke msg |msg-)([0-7][0-9A-HJKMNP-TV-Z]{25})(?![\w-])/g;
  const parts: (Node | string)[] = [];
  let at = 0;
  for (const match of text.matchAll(refs)) {
    if (!known(match[1])) continue;
    parts.push(...decorate(text.slice(at, match.index)));
    at = match.index! + match[0].length;
    // `#n` after it names that reply to the message.
    const reply = /^#\d+(?![\w-])/.exec(text.slice(at))?.[0] ?? "";
    parts.push(messagePill(match[1] + reply, show));
    at += reply.length;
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
