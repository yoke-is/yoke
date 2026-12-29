// Draws each placeholder the server left where it hid something as a blur, wherever the page shows
// text. It looks at what was drawn rather than at each renderer, so none can be missed. Only the live
// stream's page starts it: anywhere else a placeholder is just characters someone typed.
import { redactedParts } from '../redactedText';

const MARK = /[\uE000\uE001]/;

/** `text` for where no blur can be drawn, as in a tooltip: what was hidden, in words. */
export function redactedWords(text: string): string {
  const doc = { createElement: () => ({ className: '', textContent: '', dataset: {}, label: '', setAttribute(name: string, value: string) { if (name === 'aria-label') this.label = value; } }) };
  return redactedParts(text, doc).map((p) => (typeof p === 'string' ? p : (p as unknown as { label: string }).label.toLowerCase())).join('').replace(/\uE001/g, '');
}

function drawText(node: Text) {
  if (!MARK.test(node.data) || !node.parentNode) return;
  // A renderer may have kept only a first letter, as an avatar does: half a mark says nothing.
  if (!node.data.replace(/[\uE000\uE001]/g, '')) return void (node.data = '');
  // These hold characters alone.
  if (node.parentElement?.closest('title, option, textarea, svg')) return void (node.data = redactedWords(node.data));
  node.replaceWith(...(redactedParts(node.data, document as unknown as Parameters<typeof redactedParts>[1]) as (string | Node)[]));
}

function drawAttribute(el: Element, name: string) {
  const value = el.getAttribute(name);
  if (!value) return;
  // A hidden address leads nowhere.
  if ((name === 'href' || name === 'src') && (MARK.test(value) || /%EE%80%8[01]/i.test(value))) el.removeAttribute(name);
  else if (MARK.test(value)) el.setAttribute(name, redactedWords(value));
}
const drawAttributes = (el: Element) => el.getAttributeNames().forEach((name) => drawAttribute(el, name));

function draw(root: Node) {
  if (root instanceof Text) return drawText(root);
  if (!(root instanceof Element)) return;
  drawAttributes(root);
  for (const el of root.querySelectorAll('*')) drawAttributes(el);
  const texts: Text[] = [], walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  while (walk.nextNode()) texts.push(walk.currentNode as Text);
  texts.forEach(drawText);
}

/** Draws what is on the page and whatever comes, before it is painted. */
export function drawBlurs() {
  new MutationObserver((changes) => {
    for (const c of changes) {
      if (c.type === 'attributes') drawAttribute(c.target as Element, c.attributeName!);
      else if (c.type === 'characterData') drawText(c.target as Text);
      else c.addedNodes.forEach(draw);
    }
  }).observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true });
  draw(document.documentElement);
  // What the app copies for someone is the words as it holds them.
  const { clipboard } = navigator, write = clipboard?.writeText.bind(clipboard);
  if (write) clipboard.writeText = (text) => write(redactedWords(text));
}
