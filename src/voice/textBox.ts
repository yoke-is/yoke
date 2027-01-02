// The composer's text box: an editable element that draws marked runs of its own words (code
// in monospace on its background, @-mention pills) where a textarea could only draw one font.
// It answers as a textarea does (`value`, `selectionStart`, `setSelectionRange`, `setRangeText`,
// `disabled`, `placeholder`, `input` events), so code written for one keeps working.
//
// The draft string is the truth. Typing and IME go in natively, then the words are read back and
// drawn again when their marks changed. Line breaks, pastes and drops are put into the draft
// directly, since an editable element would add blocks and line-break elements of its own. Undo
// is the box's own: the native history doesn't survive a redraw.

export type Mark = "pill" | "code" | "tick" | "quote";
/** How a run of the draft's words is formatted: `mark` is a format's own marker (`**`, `##`), `bullet`
 *  a list's `-`. */
export type Look = "strong" | "em" | "del" | "heading" | "mark" | "bullet";
/** `agent`, on a pill, marks an agent's @name: what runs it (empty when not known), for its icon.
 *  `quote`: the run is in a quote's lines, drawn inside one `.vc-quote` with the runs beside it. A
 *  `quote` mark is a quote line's `>` marker. `looks`: the formats its words show in. */
export type Run = { text: string; mark?: Mark; agent?: string; quote?: boolean; looks?: Look[] };
/** The icon for what runs an agent, or null for none. */
export type AgentIcon = (kind: string) => Node | null;

export interface TextBox extends HTMLDivElement {
  value: string;
  selectionStart: number;
  selectionEnd: number;
  disabled: boolean;
  placeholder: string;
  setSelectionRange(start: number, end: number): void;
  setRangeText(words: string, start?: number, end?: number, select?: "select" | "start" | "end" | "preserve"): void;
  /** Put `insert` in place of characters `start` to `end` and select `from` to `to`, as one step
   *  whose Undo brings back the selection there was, and whose Redo this one. `join`: as part of the
   *  last step. */
  put(edit: { start: number; end: number; insert: string; from: number; to: number }, join?: boolean): void;
  /** What the caller keeps with the words as they are now, which Undo and Redo bring back with
   *  them. Undefined for words nothing was kept with. */
  kept: unknown;
  /** Draw the words again, after what `marks` returns for them changed. */
  redraw(): void;
}

/** The nodes that draw `runs`: a code span's backticks and code share one `.vc-code` element, and
 *  a quote's runs one `.vc-quote` element. */
export function runNodes(runs: readonly Run[], icon?: AgentIcon): Node[] {
  const nodes: Node[] = [];
  for (let i = 0; i < runs.length; ) {
    if (!runs[i].quote) {
      let n = i;
      while (n < runs.length && !runs[n].quote) n++;
      nodes.push(...plainNodes(runs.slice(i, n), icon));
      i = n;
      continue;
    }
    let n = i;
    while (n < runs.length && runs[n].quote) n++;
    const quote = document.createElement("span");
    quote.className = "vc-quote";
    quote.append(...plainNodes(runs.slice(i, n), icon));
    nodes.push(quote);
    i = n;
  }
  return nodes;
}

/** `r`'s words in their formats, or as plain text. */
function dressed(r: Run): Node {
  if (!r.looks?.length) return document.createTextNode(r.text);
  const span = document.createElement("span");
  span.className = r.looks.map((l) => `vc-is-${l}`).join(" ");
  span.textContent = r.text;
  return span;
}

function plainNodes(runs: readonly Run[], icon?: AgentIcon): Node[] {
  const nodes: Node[] = [];
  let code: HTMLElement | null = null;
  for (const r of runs) {
    if (r.mark === "code" || r.mark === "tick") {
      if (!code) {
        code = document.createElement("span");
        code.className = "vc-code";
        nodes.push(code);
      }
      if (r.mark === "tick") {
        const tick = document.createElement("span");
        tick.className = "vc-tick";
        tick.textContent = r.text;
        code.append(tick);
      } else code.append(dressed(r));
      continue;
    }
    code = null;
    if (r.mark === "pill" && r.agent !== undefined) {
      // An agent's pill: its icon (no words, so the draft is unchanged) and its name, the @ kept
      // in the words but taking no room.
      const pill = document.createElement("span");
      pill.className = "vc-mark agent-mention";
      const mark = icon?.(r.agent);
      if (mark instanceof Element) {
        mark.setAttribute("contenteditable", "false");
        mark.setAttribute("aria-hidden", "true");
        // The icon holds no words: any text in its markup would join the draft read back.
        const walker = document.createTreeWalker(mark, NodeFilter.SHOW_TEXT);
        const texts: Node[] = [];
        for (let n = walker.nextNode(); n; n = walker.nextNode()) texts.push(n);
        for (const t of texts) t.parentNode?.removeChild(t);
      }
      if (mark) pill.append(mark);
      const name = r.text.replace(/^@/, "");
      if (name !== r.text) {
        const at = document.createElement("span");
        at.className = "mention-at";
        at.textContent = "@";
        pill.append(at);
      }
      pill.append(name);
      nodes.push(pill);
    } else if (r.mark === "pill" || r.mark === "quote") {
      const span = document.createElement("span");
      span.className = r.mark === "pill" ? "vc-mark" : "vc-quote-mark";
      span.textContent = r.text;
      nodes.push(span);
    } else nodes.push(dressed(r));
  }
  return nodes;
}

/** The words under `node`. Line breaks are kept as characters, so a line-break element is only
 *  ever the box's own end marker or one the browser added, and holds no words. */
export function wordsOf(node: Node): string {
  let out = "";
  const walk = (n: Node) => {
    for (const c of Array.from(n.childNodes)) {
      if (c.nodeType === Node.TEXT_NODE) out += (c as Text).data;
      else if (c.nodeType === Node.ELEMENT_NODE || c.nodeType === Node.DOCUMENT_FRAGMENT_NODE) walk(c);
    }
  };
  walk(node);
  return out;
}

/** The text node and offset in it at character `at` of the words drawn under `root`. A point
 *  between two nodes is the end of the first, so a caret there stays on the line it ends. */
function pointAt(root: Node, at: number): { node: Node; offset: number } {
  let left = at;
  let last: Text | null = null;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const t = n as Text;
    if (left <= t.data.length) return { node: t, offset: left };
    left -= t.data.length;
    last = t;
  }
  if (last) return { node: last, offset: last.data.length };
  return { node: root, offset: 0 };
}

const clamp = (n: number, max: number) => Math.max(0, Math.min(Number.isFinite(n) ? Math.floor(n) : 0, max));

/** Typing within this long joins one step of Undo. */
const UNDO_JOIN_MS = 1000;

/** A Mac's keys for Undo and Redo, or another system's. */
export const onMac = () => /Mac|iPhone|iPad/.test(navigator.userAgent);

export function textBox(opts: { label: string; className?: string; marks?: (words: string) => Run[]; icon?: AgentIcon; mac?: boolean }): TextBox {
  const box = document.createElement("div") as unknown as TextBox;
  box.className = opts.className ?? "";
  box.setAttribute("role", "textbox");
  box.setAttribute("aria-multiline", "true");
  box.setAttribute("aria-label", opts.label);
  box.setAttribute("contenteditable", "plaintext-only");
  box.spellcheck = true;

  let words = "";
  let sel = { start: 0, end: 0 };
  let off = false;
  let composing = false;
  type Step = { words: string; start: number; end: number; at: number; typing: boolean; kept?: unknown };
  let undo: Step[] = [{ words: "", start: 0, end: 0, at: 0, typing: false }];
  let redo: Step[] = [];

  const focused = () => document.activeElement === box;
  const runs = (w: string): Run[] => (w ? opts.marks?.(w) ?? [{ text: w }] : []);
  const drawn = (w: string) => {
    const nodes = runNodes(runs(w), opts.icon);
    // A last line break draws a line only with something after it.
    if (w.endsWith("\n")) {
      const end = document.createElement("br");
      end.dataset.end = "";
      nodes.push(end);
    }
    return nodes;
  };

  /** Where the selection is in the words, when it is in the box. */
  const readSelection = (): { start: number; end: number } | null => {
    const s = document.getSelection?.();
    if (!s || !s.rangeCount) return null;
    const r = s.getRangeAt(0);
    if (!box.contains(r.startContainer) || !box.contains(r.endContainer)) return null;
    const upTo = (node: Node, offset: number) => {
      const range = document.createRange();
      range.setStart(box, 0);
      range.setEnd(node, offset);
      return wordsOf(range.cloneContents()).length;
    };
    return { start: upTo(r.startContainer, r.startOffset), end: upTo(r.endContainer, r.endOffset) };
  };
  const showSelection = () => {
    const s = document.getSelection?.();
    if (!s || !focused()) return;
    const a = pointAt(box, sel.start);
    const b = pointAt(box, sel.end);
    const range = document.createRange();
    range.setStart(a.node, a.offset);
    range.setEnd(b.node, b.offset);
    s.removeAllRanges();
    s.addRange(range);
  };
  /** Scroll the box so its caret shows, as a textarea does after an edit; with `seen`, only when it
   *  showed while the box was that tall. */
  const reveal = (seen?: number) => {
    const s = document.getSelection?.();
    if (!s?.rangeCount || !focused() || box.scrollHeight <= box.clientHeight) return;
    const range = s.getRangeAt(0).cloneRange();
    range.collapse(false);
    const at = range.getClientRects?.()[0] ?? (range.endContainer instanceof Element ? range.endContainer : range.endContainer.parentElement)?.getBoundingClientRect();
    if (!at) return;
    const view = box.getBoundingClientRect();
    if (seen !== undefined && (at.bottom <= view.top || at.top >= view.top + seen)) return;
    if (at.bottom > view.bottom) box.scrollTop += at.bottom - view.bottom + 6;
    else if (at.top < view.top) box.scrollTop -= view.top - at.top + 12;
  };
  /** Read the caret from the page; `leaving` reads it as focus goes, when the box no longer has it.
   *  While an input method composes the page holds words the draft doesn't yet, so it waits. */
  const syncSelection = (leaving = false) => {
    if (composing || (!leaving && !focused())) return;
    const now = readSelection();
    if (now) sel = now;
  };
  // Followed while the box is focused, so a button pressed after a caret move (which takes focus
  // first) still finds the caret where it was. A focused box taken off the page loses the
  // selection inside it, and that change ends the listener.
  let following: AbortController | null = null;
  const follow = () => {
    following?.abort();
    following = new AbortController();
    document.addEventListener("selectionchange", () => {
      if (!box.isConnected) following?.abort();
      else syncSelection();
    }, { signal: following.signal });
  };

  // Drawing ends an input method's composition: code that sets the words wins, as for a textarea.
  const draw = () => {
    composing = false;
    box.replaceChildren(...drawn(words));
    box.toggleAttribute("data-empty", words === "");
    showSelection();
  };
  /** Draw again only when what is on screen isn't what the words draw: a redraw ends spelling
   *  marks. Never mid-composition: the input method's words aren't in the draft until it commits. */
  const settle = () => {
    if (composing) return;
    syncSelection();
    const want = document.createElement("div");
    want.append(...drawn(words));
    box.toggleAttribute("data-empty", words === "");
    if (want.innerHTML !== box.innerHTML) draw();
  };

  const remember = (typing: boolean) => {
    const last = undo[undo.length - 1];
    if (last.words === words) return;
    const now = Date.now();
    const step = { words, start: sel.start, end: sel.end, at: now, typing };
    if (typing && last.typing && now - last.at < UNDO_JOIN_MS && undo.length > 1) undo[undo.length - 1] = step;
    else undo.push(step);
    if (undo.length > 200) undo.shift();
    redo = [];
  };
  /** True while the box tells its listeners about an edit it made itself. */
  let telling = false;
  const changed = (inputType: string) => {
    telling = true;
    try {
      box.dispatchEvent(typeof InputEvent === "function" ? new InputEvent("input", { bubbles: true, inputType }) : new Event("input", { bubbles: true }));
    } finally {
      telling = false;
    }
  };
  /** End an input method's composition, keeping the words and caret it has put in so far, before
   *  code edits the box: its offsets are worked out from them. */
  const takeComposition = () => {
    if (!composing) return false;
    composing = false;
    words = wordsOf(box);
    syncSelection(true);
    sel = { start: clamp(sel.start, words.length), end: clamp(sel.end, words.length) };
    remember(false);
    return true;
  };
  /** Put `insert` in place of characters `start` to `end`, as an edit Undo can take back. */
  const edit = (insert: string, start: number, end: number, inputType: string, caret: "start" | "end" | "select" | "preserve" | { start: number; end: number } = "end") => {
    takeComposition();
    const a = clamp(Math.min(start, end), words.length);
    const b = clamp(Math.max(start, end), words.length);
    const before = sel;
    words = words.slice(0, a) + insert + words.slice(b);
    const shift = (n: number) => (n <= a ? n : n >= b ? n + insert.length - (b - a) : a + insert.length);
    sel = typeof caret === "object" ? caret
      : caret === "start" ? { start: a, end: a }
      : caret === "select" ? { start: a, end: a + insert.length }
      : caret === "preserve" ? { start: shift(before.start), end: shift(before.end) }
      : { start: a + insert.length, end: a + insert.length };
    draw();
    remember(false);
    changed(inputType);
    reveal();
  };
  const restore = (step: Step, inputType: string) => {
    words = step.words;
    sel = { start: step.start, end: step.end };
    draw();
    changed(inputType);
    reveal();
  };
  // Undo and Redo wait for an input method to commit.
  const undoStep = () => {
    if (composing || undo.length < 2) return;
    redo.push(undo.pop()!);
    restore(undo[undo.length - 1], "historyUndo");
  };
  const redoStep = () => {
    if (composing) return;
    const step = redo.pop();
    if (!step) return;
    undo.push(step);
    restore(step, "historyRedo");
  };

  box.addEventListener("beforeinput", (event) => {
    const e = event as InputEvent;
    if (off) {
      e.preventDefault();
      return;
    }
    syncSelection();
    const plain = (t: string | null | undefined) => (t ?? "").replace(/\r\n?/g, "\n");
    switch (e.inputType) {
      case "insertLineBreak":
      case "insertParagraph":
        e.preventDefault();
        edit("\n", sel.start, sel.end, "insertLineBreak");
        return;
      case "insertText":
        if (e.data?.includes("\n") || e.data?.includes("\r")) {
          e.preventDefault();
          edit(plain(e.data), sel.start, sel.end, "insertText");
        }
        return;
      case "insertFromPaste":
      case "insertFromDrop":
      case "insertFromYank": {
        e.preventDefault();
        const text = plain(e.dataTransfer?.getData("text/plain") ?? e.data);
        let at = sel;
        const target = e.getTargetRanges?.()[0];
        if (target && e.inputType === "insertFromDrop") {
          const range = document.createRange();
          range.setStart(target.startContainer, target.startOffset);
          range.setEnd(target.endContainer, target.endOffset);
          const upTo = (node: Node, offset: number) => {
            const r = document.createRange();
            r.setStart(box, 0);
            r.setEnd(node, offset);
            return wordsOf(r.cloneContents()).length;
          };
          at = { start: upTo(range.startContainer, range.startOffset), end: upTo(range.endContainer, range.endOffset) };
        }
        if (text) edit(text, at.start, at.end, e.inputType);
        return;
      }
      case "historyUndo":
        e.preventDefault();
        undoStep();
        return;
      case "historyRedo":
        e.preventDefault();
        redoStep();
        return;
      default:
        // Bold, links and the like: the box holds words only.
        if (e.inputType.startsWith("format")) e.preventDefault();
    }
  });
  // What the browser typed in: read the words back. An event without a kind comes from code
  // that set `value` itself, and one the box sends is about an edit already drawn.
  box.addEventListener("input", (event) => {
    const type = (event as InputEvent).inputType;
    if (telling || composing || !type) return;
    words = wordsOf(box);
    syncSelection();
    settle();
    remember(type === "insertText");
  }, true);
  box.addEventListener("compositionstart", () => (composing = true));
  box.addEventListener("compositionend", () => {
    // Code that set the words already ended this composition.
    if (!composing) return;
    composing = false;
    words = wordsOf(box);
    // It can commit after focus has gone, when a click elsewhere ends it.
    syncSelection(true);
    settle();
    remember(false);
    changed("insertCompositionText");
  });
  // Control+Y on a Mac is yank, not Redo.
  const mac = opts.mac ?? onMac();
  box.addEventListener("keydown", (e) => {
    const mod = mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
    if (!mod || e.altKey || e.isComposing) return;
    const key = e.key.toLowerCase();
    const isRedo = key === "z" ? e.shiftKey : key === "y" && !mac && !e.shiftKey;
    if (key !== "z" && !isRedo) return;
    // Taken even while an input method composes and the step waits: the browser's own Undo
    // would undo words the box has drawn again since.
    e.preventDefault();
    if (isRedo) redoStep();
    else undoStep();
  });
  // What is copied or cut is the words as typed, without the box's drawing.
  const copy = (cut: boolean) => (event: Event) => {
    const e = event as ClipboardEvent;
    // Mid-composition the words aren't settled: the browser copies what it shows.
    if (composing) return;
    syncSelection();
    if (sel.start === sel.end || !e.clipboardData) return;
    e.preventDefault();
    e.clipboardData.setData("text/plain", words.slice(sel.start, sel.end));
    if (cut && !off) edit("", sel.start, sel.end, "deleteByCut");
  };
  box.addEventListener("copy", copy(false));
  box.addEventListener("cut", copy(true));
  // A textarea keeps its selection while it isn't focused; so does the box. An input method still
  // composing when the window comes back has its caret on the page, and `sel` is from before it.
  box.addEventListener("focus", () => {
    if (!composing) showSelection();
    follow();
  });
  box.addEventListener("blur", () => {
    syncSelection(true);
    // Another app in front leaves the box the page's active element, and the caret can still move:
    // macOS may finish a word there. Not followed, coming back would undo that move.
    if (!focused()) following?.abort();
  });

  Object.defineProperties(box, {
    value: {
      // Read from the box, as a textarea's value already holds what a key just typed (and an input
      // method's words while it composes) before the box's own input listener has run.
      get: () => wordsOf(box),
      set: (v: unknown) => {
        words = String(v ?? "");
        sel = { start: words.length, end: words.length };
        undo = [{ words, start: sel.start, end: sel.end, at: 0, typing: false }];
        redo = [];
        draw();
      },
    },
    // While an input method composes the caret is read as it is on the page, without ending it.
    selectionStart: {
      get: () => (composing ? readSelection() ?? sel : (syncSelection(), sel)).start,
      set: (n: number) => box.setSelectionRange(n, Math.max(n, box.selectionEnd)),
    },
    selectionEnd: {
      get: () => (composing ? readSelection() ?? sel : (syncSelection(), sel)).end,
      set: (n: number) => box.setSelectionRange(Math.min(box.selectionStart, n), n),
    },
    disabled: {
      get: () => off,
      set: (d: unknown) => {
        // Every draw of the chat says it again, and Chromium lays the whole page out at each write.
        if (off === !!d) return;
        off = !!d;
        box.setAttribute("contenteditable", off ? "false" : "plaintext-only");
        if (off) box.setAttribute("aria-disabled", "true");
        else box.removeAttribute("aria-disabled");
      },
    },
    kept: {
      get: () => undo[undo.length - 1].kept,
      set: (k: unknown) => {
        // While an input method composes, the last step still holds the words from before it.
        if (!composing) undo[undo.length - 1].kept = k;
      },
    },
    placeholder: {
      get: () => box.dataset.placeholder ?? "",
      set: (p: unknown) => (box.dataset.placeholder = String(p ?? "")),
    },
  });
  box.setSelectionRange = (start: number, end: number) => {
    // Mid-composition the caret is placed in the words on the page, which hold the composed ones.
    const length = composing ? wordsOf(box).length : words.length;
    const a = clamp(start, length);
    sel = { start: a, end: Math.max(a, clamp(end, length)) };
    showSelection();
  };
  box.setRangeText = (insert: string, start?: number, end?: number, select = "preserve") => {
    takeComposition();
    syncSelection();
    edit(insert, start ?? sel.start, end ?? sel.end, "insertReplacementText", select === "preserve" ? "preserve" : select);
  };
  box.put = ({ start, end, insert, from, to }, join = false) => {
    takeComposition();
    syncSelection();
    const last = undo[undo.length - 1];
    if (last.words === words) undo[undo.length - 1] = { ...last, ...sel };
    edit(insert, start, end, "insertReplacementText", { start: from, end: to });
    if (join && undo.length > 2) undo.splice(-2, 1);
  };
  // A picture above the words or a shorter window takes the box's height from below, over the caret's line.
  let tall = 0;
  if (typeof ResizeObserver !== "undefined") new ResizeObserver(() => {
    if (box.clientHeight < tall) reveal(tall);
    tall = box.clientHeight;
  }).observe(box);
  box.redraw = settle;
  draw();
  return box;
}
