import { focusKeyed, h } from "../dom";
import { initials } from "../memberAvatarsLogic";
import { spelled } from "../spelledName";
import { memberAvatar, photoAt } from "../photos";

/** Who a pill shows: their plain name (for their initials), the words drawn beside their face, and
 *  where their photo is when they have one. */
export interface PersonFace {
  name: string;
  /** The words drawn, when they say more than the name: a namesake's role, or that they left. */
  shown?: string;
  /** The relay's address for a member's photo. */
  photo?: string | null;
  /** A photo already read, such as the signed-in person's own. */
  src?: string | null;
  /** Their colour (ringLogic.ts); an agent has none. */
  ring?: string | null;
}

interface PersonPill {
  /** What a redraw hands focus to once the pill's x has removed it: the box that then appears. */
  focusAfter?: string;
  /** The full label, such as a namesake's role or where a default came from: the pill's tooltip. */
  label: string;
  /** The person drawn; without one the label is shown as plain text, with no face. */
  face?: PersonFace;
  /** The field it sits in, for the remove button's name. */
  field: string;
  remove?: () => void;
  busy?: boolean;
  muted?: boolean;
  title?: string;
}

/** One person in a people field, drawn like a person's @mention in chat: their face and name.
 *  The x that removes them shows while the pointer is over the pill or it has focus, and always
 *  where there is no pointer to hover with. */
export function personPill({ label, face, field, remove, busy, muted, title, focusAfter }: PersonPill): HTMLElement {
  const shown = face?.name.trim() ? face.shown?.trim() || spelled(face.name) : spelled(label);
  const pill = h("span", { class: `arci-chip person-pill-chip${muted ? " arci-default" : ""}`, title: title ?? spelled(label), "data-label": label },
    face?.name.trim() ? memberAvatar(initials(face.name), face.name, face.src ?? photoAt(face.photo), null, face.ring) : null,
    h("span", { class: "arci-person" }, shown));
  if (remove) {
    const said = `Remove ${spelled(label)} from ${field}`;
    const x = h("button", { type: "button", class: "arci-remove", "aria-label": said, title: said }, "×");
    if (focusAfter) focusKeyed(x, `${focusAfter}:remove:${label}`, focusAfter);
    x.disabled = !!busy;
    keepFocusOnPress(x);
    x.addEventListener("click", () => {
      x.focus({ preventScroll: true });
      remove();
    });
    pill.append(x);
  }
  return pill;
}

/** Pressing `button` leaves focus where it is until the click, so an open people box elsewhere
 *  doesn't blur, close and redraw the panel under the pointer first; the click moves focus itself. */
function keepFocusOnPress(button: HTMLElement): void {
  button.addEventListener("mousedown", (event) => event.preventDefault());
}

interface Choice {
  name: string;
  /** Who the choice is, drawn beside the name. */
  face?: PersonFace;
  group?: string;
  pick(input: HTMLInputElement): void;
}

interface PeoplePicker {
  key: string;
  label: string;
  inputClass: string;
  names: readonly string[];
  /** Who each of `names` is, by position: the pill shows that face and name, with the name in
   *  `names` as its tooltip. */
  faces?: readonly (PersonFace | undefined)[];
  choices: readonly Choice[];
  remove?: (name: string, index: number) => void;
  busy?: boolean;
  readOnly?: boolean;
  title?: string;
  chipTitle?: string;
  /** Draw the names as a default rather than a choice, even though they can be removed. */
  muted?: boolean;
  /** Show the name box beside the names: after one was removed, or `add` was pressed. */
  open?: boolean;
  /** A field of several people offers + beside its names, which opens the box. */
  add?: () => void;
  /** The box closed with nothing picked: focus left it empty, or Escape. */
  close?: () => void;
  /** List the choices as soon as the box takes focus, as + does: it lists who can be added. */
  suggest?: boolean;
}

const restore = new WeakMap<HTMLElement, (activeId: string | null) => void>();

/** Restore the suggestions and keyboard selection for a draft that survived a drawer redraw. */
export function restorePeopleSuggestions(input: HTMLElement, activeId: string | null): void {
  restore.get(input)?.(activeId);
}

/** A people field: each chosen person a pill whose x removes them. The box to type a name in shows
 *  only while nobody is chosen, or while the field is `open`. */
export function taskPeoplePicker({ key, label, inputClass, names, faces, choices, remove, busy, readOnly, title, chipTitle, muted, open, add, close, suggest }: PeoplePicker): HTMLElement {
  const root = h("div", { class: "task-people-picker", ...(title ? { title } : {}) });
  const input = focusKeyed(h("input", {
    type: "text", id: key, class: `task-person-input ${inputClass}`, name: encodeURIComponent(key), role: "combobox",
    "aria-label": label, "aria-autocomplete": "list", "aria-expanded": "false",
    autocomplete: "off", spellcheck: "false", placeholder: "Type a name…",
  }), key);
  input.readOnly = !!busy;
  for (const [index, name] of names.entries()) {
    root.append(personPill({
      label: name, face: faces?.[index], field: label, busy, muted: muted ?? !remove, title: chipTitle ?? spelled(name), focusAfter: key,
      remove: remove && !readOnly ? () => remove(name, index) : undefined,
    }));
  }
  if (readOnly) return root;
  if (names.length && !open) {
    if (add) {
      const said = `Add to ${label}`;
      // The box and + never show together, so + takes the box's key: focus left by a removed
      // pill comes here, and a redraw after + hands it to the box.
      const more = focusKeyed(h("button", { type: "button", class: "task-people-add", "aria-label": said, title: said }, "+"), key);
      // WebKit doesn't focus a button on click: focus it, so the redraw hands focus to the box.
      keepFocusOnPress(more);
      more.addEventListener("click", () => {
        more.focus({ preventScroll: true });
        add();
      });
      root.append(more);
    }
    return root;
  }

  const listId = `${input.name}-options`;
  const list = h("div", {
    id: listId, class: "task-people-options", role: "listbox", "aria-label": `${label} suggestions`,
    "data-scroll-scope": listId, hidden: "",
  });
  input.setAttribute("aria-controls", list.id);
  // Keep the combobox focused while clicking within its popup.
  list.addEventListener("mousedown", event => event.preventDefault());
  const status = h("span", { class: "visually-hidden", role: "status" });
  root.append(input, list, status);
  let options: HTMLElement[] = [];
  let active = -1;
  const highlight = (next: number) => {
    if (options[active]) options[active].setAttribute("aria-selected", "false");
    active = next;
    const option = options[active];
    if (option) {
      option.setAttribute("aria-selected", "true");
      input.setAttribute("aria-activedescendant", option.id);
    } else input.removeAttribute("aria-activedescendant");
  };
  const hide = () => {
    list.hidden = true;
    input.setAttribute("aria-expanded", "false");
    highlight(-1);
    status.textContent = "";
  };
  const show = (activeId: string | null = null, highlightMatch = false) => {
    if (busy) return;
    const query = input.value.trim().toLocaleLowerCase();
    const rows: HTMLElement[] = [];
    options = [];
    let group: HTMLElement | null = null;
    let groupName: string | undefined;
    for (const [index, choice] of choices.entries()) {
      if (!choice.name.toLocaleLowerCase().includes(query)) continue;
      if (choice.group !== groupName) {
        groupName = choice.group;
        group = choice.group ? h("div", { role: "group", "aria-label": choice.group },
          h("div", { class: "task-people-group", "aria-hidden": "true" }, choice.group)) : null;
        if (group) rows.push(group);
      }
      const option = h("div", {
        id: `${list.id}-${index}-${encodeURIComponent(choice.name)}`, class: "task-people-option", role: "option", "aria-selected": "false",
      }, choice.face?.name.trim() ? memberAvatar(initials(choice.face.name), choice.face.name, choice.face.src ?? photoAt(choice.face.photo), null, choice.face.ring) : null, h("span", { class: "task-people-name" }, spelled(choice.name)));
      option.addEventListener("click", () => {
        input.value = "";
        hide();
        choice.pick(input);
      });
      if (group) group.append(option);
      else rows.push(option);
      options.push(option);
    }
    list.replaceChildren(...(rows.length ? rows : [h("div", { class: "task-people-group", "aria-hidden": "true" }, "No matches")]));
    list.hidden = false;
    queueMicrotask(() => { status.textContent = !list.hidden && !options.length ? "No matches" : ""; });
    input.setAttribute("aria-expanded", "true");
    highlight(highlightMatch && query && options.length === 1 ? 0 : options.findIndex(option => option.id === activeId));
  };
  restore.set(input, show);
  if (suggest) input.addEventListener("focus", () => show(), { once: true });
  input.addEventListener("input", () => show(null, true));
  input.addEventListener("click", () => { if (list.hidden) show(); });
  input.addEventListener("blur", () => queueMicrotask(() => {
    // The window redraw can reparent the drawer and immediately restore focus.
    if (document.activeElement === input) return;
    hide();
    // A redraw's own copy of the box took focus: it is still open.
    if (close && !input.value.trim() && (document.activeElement as HTMLElement | null)?.dataset.focusKey !== key) close();
  }));
  input.addEventListener("keydown", event => {
    if (busy || event.isComposing) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (list.hidden) show();
      if (!options.length) return;
      const next = event.key === "ArrowDown" ? (active + 1) % options.length : (active > 0 ? active - 1 : options.length - 1);
      highlight(next);
      options[active].scrollIntoView?.({ block: "nearest" });
    } else if (!list.hidden && event.key === "Enter" && options[active]) {
      event.preventDefault();
      options[active].click();
    } else if (!list.hidden && event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      hide();
    } else if (event.key === "Escape" && close) {
      event.preventDefault();
      event.stopPropagation();
      close();
    }
  });
  return root;
}
