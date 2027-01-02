// Emoji in the message box: names suggested after a colon (":hap"), and the button that opens a
// picker to search or browse. Both write the emoji into the draft where the caret is, as an edit
// Undo takes back, and never send it.
import { Smile } from "lucide";
import { h } from "../dom";
import { composing } from "../sendKey";
import { EMOJI_GROUPS, emojiAt, emojiCalled, findEmoji, stepGrid, type Emoji } from "../emojiLogic";
import { stepRow } from "../mentionMenuLogic";
import type { TextBox } from "../voice/textBox";
import { DRAFT_REPLACED } from "../voice/draftReplaced";
import { pointBoxTo, pointTo } from "./activeOption";
import { iconButton } from "./icons";

const SUGGESTIONS = 8;
/** The picker's columns, as `.emoji-grid` draws them. */
const COLUMNS = 8;
let ids = 0;

/** The emoji button and menus of one message box, for the project `project` names. `attach` puts
 *  them on the box; `key` takes a keydown in the box that the open suggestions use. */
export function emojiMenu(project: () => string | undefined) {
  const id = `emoji-${++ids}`;
  const list = h("div", { class: "emoji-suggestions", id: `${id}-names`, role: "listbox", "aria-label": "Emoji", hidden: "" });
  let text: TextBox;

  // Suggestions after a colon.
  let found: Emoji[] = [];
  let selected = 0;
  /** The name `found` is for. */
  let named = { start: -1, query: "" };
  /** The colon whose suggestions Escape closed: they stay closed while it is being typed. */
  let closedAt = -1;

  // The caret can leave the name with no edit: arrow keys, ⌘A. Listened for only while the list is
  // open, so a message box taken apart leaves nothing on the page.
  const moved = () => {
    if (!still()) hide();
  };
  const hide = () => {
    document.removeEventListener("selectionchange", moved);
    found = [];
    list.hidden = true;
    pointBoxTo(text, list, undefined);
  };
  const mark = () => {
    const options = [...list.querySelectorAll<HTMLElement>('[role="option"]')];
    options.forEach((li, i) => li.setAttribute("aria-selected", String(i === selected)));
    options[selected]?.scrollIntoView?.({ block: "nearest" });
    pointBoxTo(text, list, options[selected]);
  };
  const write = (e: Emoji, start: number, end: number) => {
    hide();
    text.setRangeText(e.char, start, end, "end");
    text.focus();
  };
  /** Where the name the suggestions are for stands, while the caret is still at its end. */
  const still = () => {
    const at = text.selectionStart === text.selectionEnd ? emojiAt(text.value, text.selectionStart) : null;
    return at && at.start === named.start && at.query === named.query ? at : null;
  };
  const accept = (e: Emoji) => {
    const at = still();
    if (at) write(e, at.start, text.selectionStart);
  };
  const suggest = () => {
    const caret = text.selectionStart;
    const at = caret === text.selectionEnd ? emojiAt(text.value, caret) : null;
    if (at?.start !== closedAt) closedAt = -1;
    if (!at || closedAt >= 0) return hide();
    if (at.closed) {
      // The name typed out, colon to colon, while its suggestions were open.
      const called = found.length ? emojiCalled(at.query) : undefined;
      return called ? write(called, at.start, caret) : hide();
    }
    found = findEmoji(at.query, SUGGESTIONS);
    named = at;
    selected = 0;
    list.replaceChildren(h("ul", {}, ...found.map((e) => {
      const li = h("li", { id: `${id}-named-${e.code}`, role: "option", class: "emoji-row" }, h("span", { class: "emoji-char", "aria-hidden": "true" }, e.char), h("div", { class: "emoji-code" }, `:${e.code}:`));
      li.addEventListener("mousedown", (ev) => {
        ev.preventDefault();
        accept(e);
      });
      return li;
    })));
    if (!found.length) return hide();
    list.hidden = false;
    document.addEventListener("selectionchange", moved);
    mark();
  };

  const key = (e: KeyboardEvent): boolean => {
    if (!found.length) return false;
    // The voice composer can replace the draft with no edit or caret move to say so.
    if (!still()) {
      hide();
      return false;
    }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      selected = stepRow(selected, e.key === "ArrowDown" ? 1 : -1, found.length);
      mark();
    } else if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) accept(found[selected]);
    else if (e.key === "Escape") {
      closedAt = emojiAt(text.value, text.selectionStart)?.start ?? -1;
      hide();
    } else return false;
    e.preventDefault();
    e.stopPropagation();
    return true;
  };

  // The picker.
  const search = h("input", { class: "emoji-search", type: "text", role: "combobox", placeholder: "Search emoji", "aria-label": "Search emoji", "aria-expanded": "true", "aria-controls": `${id}-list`, autocomplete: "off", spellcheck: "false" }) as HTMLInputElement;
  const grid = h("div", { class: "emoji-list", id: `${id}-list`, role: "listbox", "aria-label": "Emoji" });
  const name = h("p", { class: "emoji-name", "aria-hidden": "true" });
  const picker = h("div", { class: "emoji-picker", role: "dialog", "aria-label": "Emoji" }, search, grid, name);
  let sizes: number[] = [];
  let shown: Emoji[] = [];
  let options: HTMLElement[] = [];
  let at = 0;
  /** The project the picker was opened in, and what was selected in its draft. */
  let from: { project: string | undefined; start: number; end: number } | null = null;

  const point = (n: number) => {
    options[at]?.setAttribute("aria-selected", "false");
    at = n;
    const option = options[at];
    option?.setAttribute("aria-selected", "true");
    option?.scrollIntoView?.({ block: "nearest" });
    pointTo(search, option);
    name.textContent = shown[at] ? `:${shown[at].code}:` : "No emoji by that name";
  };
  const draw = () => {
    const query = search.value.trim();
    const groups = query ? [{ title: "", emoji: findEmoji(query) }] : EMOJI_GROUPS;
    sizes = groups.map((g) => g.emoji.length);
    shown = groups.flatMap((g) => g.emoji);
    let n = 0;
    grid.replaceChildren(...groups.map((g) => h("div", { role: "group", ...(g.title ? { "aria-label": g.title } : {}) },
      g.title ? h("div", { class: "emoji-title", "aria-hidden": "true" }, g.title) : null,
      h("div", { class: "emoji-grid", role: "presentation" }, ...g.emoji.map((e) => h("div", { class: "emoji-pick emoji-char", id: `${id}-${n}`, "data-at": String(n++), role: "option", "aria-label": e.code.replace(/_/g, " "), "aria-selected": "false", title: `:${e.code}:` }, e.char))))));
    options = [...grid.querySelectorAll<HTMLElement>(".emoji-pick")];
    grid.scrollTop = 0;
    at = 0;
    point(0);
  };
  const close = () => {
    from = null;
    picker.remove();
    grid.replaceChildren();
    options = [];
    button.setAttribute("aria-expanded", "false");
  };
  const open = () => {
    from = { project: project(), start: text.selectionStart, end: text.selectionEnd };
    hide();
    search.value = "";
    // On the page only while open, so nothing looking for a dialog finds it closed.
    list.after(picker);
    button.setAttribute("aria-expanded", "true");
    draw();
    search.focus();
  };
  const choose = (n: number) => {
    const e = shown[n];
    if (!e || !from) return;
    const { project: was, start, end } = from;
    close();
    // The draft on screen can be another project's by now; an emoji picked for one isn't put in it.
    if (was === project() && !text.disabled) write(e, start, end);
    else text.focus();
  };
  const button = iconButton(Smile, "Emoji", () => (from ? (close(), text.focus()) : text.disabled || open()), "vc-tool emoji-button");
  button.setAttribute("aria-haspopup", "dialog");
  button.setAttribute("aria-expanded", "false");
  // The press itself doesn't take focus from the box or the picker.
  button.addEventListener("mousedown", (e) => e.preventDefault());
  search.addEventListener("input", draw);
  picker.addEventListener("mousedown", (e) => {
    const option = (e.target as Element).closest<HTMLElement>(".emoji-pick");
    // A press anywhere but the search leaves focus in it, so the picker stays open.
    if (e.target !== search) e.preventDefault();
    if (option) choose(Number(option.dataset.at));
  });
  grid.addEventListener("mouseover", (e) => {
    const n = Number((e.target as Element).closest<HTMLElement>(".emoji-pick")?.dataset.at ?? NaN);
    if (shown[n]) name.textContent = `:${shown[n].code}:`;
  });
  picker.addEventListener("keydown", (e) => {
    if (composing(e)) return;
    if (e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "ArrowUp" || e.key === "ArrowDown") point(stepGrid(sizes, COLUMNS, at, e.key));
    else if (e.key === "Enter") choose(at);
    else if (e.key === "Escape") {
      close();
      text.focus();
    } else return;
    e.preventDefault();
    // Nor the window's own Enter-to-send or Escape.
    e.stopPropagation();
  });
  picker.addEventListener("focusout", (e) => {
    // A redraw that moves the box blurs the search and focuses it again; the window losing focus isn't leaving either.
    if (e.relatedTarget === button) return;
    queueMicrotask(() => {
      if (from && document.activeElement !== search && document.hasFocus()) close();
    });
  });

  return {
    button,
    key,
    attach(to: TextBox, box: HTMLElement) {
      text = to;
      box.prepend(list);
      text.addEventListener("input", suggest);
      text.addEventListener("pointerdown", hide);
      text.addEventListener(DRAFT_REPLACED, moved);
      // Moving the box blurs it, and keepingFocus focuses it again once that's done.
      text.addEventListener("blur", () => queueMicrotask(() => document.activeElement !== text && hide()));
    },
  };
}
