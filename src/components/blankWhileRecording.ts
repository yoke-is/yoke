// While a video of a selected area records, what only the host sees is blank in the whole window, not only
// in the area: a scroll can show a row before the page hears of it, and a blank row has nothing to show.
// Rows marked as the host's alone are blank from the style sheet, as they are drawn. Words that repeat one
// are found and marked in the same step as the change that brought them, before the browser paints it.
import { chat } from "../chat";
import { HOST_ONLY, type Said, hasRun, hostOnlyIds, hostOnlyRuns } from "../imessageLogic";
import "./blankWhileRecording.css";

const REPEATS = "data-repeats-host-only";
const BLANK = `[${HOST_ONLY}], [${REPEATS}]`;
/** A piece of text shorter than this is read with what is around it, while that is shorter than `AROUND`:
 *  a sentence can come a word at a time. */
const SHORT = 300;
const AROUND = 3000;

type Field = HTMLInputElement | HTMLTextAreaElement;
const FIELDS = "input:not([type='password']), textarea";
const shown = (field: Field): string => field.value || field.placeholder;

/** The words in `el` and, after them, those of its fields and hover texts, which would part a sentence. */
function wordsIn(el: Element): Said[] {
  const words: Said[] = [];
  const beside: Said[] = [];
  const read = (node: Node, blank: boolean) => {
    if (node.nodeType === Node.TEXT_NODE) words.push({ text: node.textContent!, blank });
    if (!(node instanceof Element) || node.hasAttribute(HOST_ONLY)) return;
    blank ||= node.hasAttribute(REPEATS);
    if (node.matches(FIELDS)) beside.push({ text: shown(node as Field), blank });
    const title = node.getAttribute("title");
    if (title) beside.push({ text: title, blank });
    node.childNodes.forEach((child) => read(child, blank));
  };
  read(el, false);
  return [...words, ...beside];
}

/** Whether `el` takes up room in the page. One that is `display: contents` has none, but what it holds does. */
const drawn = (el: Element): boolean => el.getClientRects().length > 0 || [...el.childNodes].some((node) => {
  if (node instanceof Element) return drawn(node);
  const text = document.createRange();
  text.selectNode(node);
  return text.getClientRects().length > 0;
});

/** Keep the window blank where only the host sees it. `said` is called once, when something is. Returns
 *  what ends it: call that only when nothing records any more. */
export function blankWhileRecording(said: () => void): () => void {
  const root = document.documentElement;
  let threads: unknown[] = [];
  let runs = new Set<string>();
  let ids = new Set<string>();
  let told = false;
  const values = new WeakMap<Field, string>();

  /** Mark the smallest parts of `el` that hold the words, whole: a copy that goes on past a marked
   *  part (a bold phrase, a link, one of two paragraphs) marks what holds all of it. */
  function mark(el: Element) {
    if (el.matches(BLANK) || !hasRun(runs, wordsIn(el))) return;
    for (const child of el.children) mark(child);
    if (hasRun(runs, wordsIn(el))) el.setAttribute(REPEATS, "");
  }
  function tell() {
    if (told || ![...document.querySelectorAll(BLANK)].some(drawn)) return;
    told = true;
    said();
  }
  function check(changed: Iterable<Node>) {
    const now = [...chat.threads.values()].filter((events) => hostOnlyIds(events).size);
    const all = now.length !== threads.length || now.some((events, i) => events !== threads[i]);
    if (all) {
      threads = now;
      runs = new Set(now.flatMap((events) => [...hostOnlyRuns(events)]));
      ids = new Set(now.flatMap((events) => [...hostOnlyIds(events)]));
    }
    // A row can be the host's alone with no such message in a thread read so far.
    if (!ids.size) return tell();
    const parts = new Set<Element>(all ? document.body.children : []);
    const add = (node: Node | null) => {
      let el = node instanceof Element ? node : node?.parentElement;
      if (!el?.isConnected || el.closest(".screen-video-bar")) return;
      // Its words may be others now.
      for (let old = el.closest(`[${REPEATS}]`); old; old = el.closest(`[${REPEATS}]`)) (el = old).removeAttribute(REPEATS);
      while (el.parentElement && el.parentElement !== document.body && el.textContent!.length < SHORT && el.parentElement.textContent!.length < AROUND) el = el.parentElement;
      if (el !== document.body && el !== root) parts.add(el);
    };
    if (!all) for (const node of changed) add(node);
    for (const field of document.querySelectorAll<Field>(FIELDS)) {
      if (values.get(field) === shown(field)) continue;
      values.set(field, shown(field));
      if (!all) add(field);
    }
    for (const part of parts) {
      mark(part);
      // A pill that cites one of the host's own messages, as a box over it is refused.
      for (const pill of part.querySelectorAll<HTMLElement>("[data-cites]")) if (ids.has(pill.dataset.cites!)) pill.setAttribute(REPEATS, "");
    }
    tell();
  }

  const seen = new MutationObserver((changes) => check(changes.flatMap((c) => c.type === "childList" ? (c.addedNodes.length ? [...c.addedNodes] : [c.target]) : [c.target])));
  const typed = () => check([]);
  root.setAttribute("data-blank-host-only", "");
  check([]);
  seen.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: [HOST_ONLY, "title", "placeholder"] });
  document.addEventListener("input", typed, true);
  // A message can come, or a field be filled, with nothing else in the page changing.
  const again = setInterval(typed, 500);
  return () => {
    seen.disconnect();
    clearInterval(again);
    document.removeEventListener("input", typed, true);
    root.removeAttribute("data-blank-host-only");
    document.querySelectorAll(`[${REPEATS}]`).forEach((el) => el.removeAttribute(REPEATS));
  };
}
