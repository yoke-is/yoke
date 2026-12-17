import { focusKeyed, h } from "../dom";

interface Choice {
  name: string;
  group?: string;
  pick(input: HTMLInputElement): void;
}

interface PeoplePicker {
  key: string;
  label: string;
  inputClass: string;
  names: readonly string[];
  choices: readonly Choice[];
  remove?: (name: string, index: number) => void;
  busy?: boolean;
  readOnly?: boolean;
  title?: string;
  chipTitle?: string;
}

const restore = new WeakMap<HTMLElement, (activeId: string | null) => void>();

/** Restore the suggestions and keyboard selection for a draft that survived a drawer redraw. */
export function restorePeopleSuggestions(input: HTMLElement, activeId: string | null): void {
  restore.get(input)?.(activeId);
}

export function taskPeoplePicker({ key, label, inputClass, names, choices, remove, busy, readOnly, title, chipTitle }: PeoplePicker): HTMLElement {
  const root = h("div", { class: "task-people-picker", ...(title ? { title } : {}) });
  const input = focusKeyed(h("input", {
    type: "text", id: key, class: `task-person-input ${inputClass}`, name: encodeURIComponent(key), role: "combobox",
    "aria-label": label, "aria-autocomplete": "list", "aria-expanded": "false",
    autocomplete: "off", spellcheck: "false", placeholder: "Type a name…",
  }), key);
  input.readOnly = !!busy;
  for (const [index, name] of names.entries()) {
    const chip = h("span", { class: `arci-chip${remove ? "" : " arci-default"}`, title: chipTitle ?? name }, h("span", { class: "arci-person" }, name));
    if (remove && !readOnly) {
      const x = h("button", { type: "button", class: "arci-remove", "aria-label": `Remove ${name} from ${label}` }, "×");
      x.disabled = !!busy;
      x.addEventListener("click", () => {
        input.focus({ preventScroll: true });
        remove(name, index);
      });
      chip.append(x);
    }
    root.append(chip);
  }
  if (readOnly) return root;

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
      }, choice.name);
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
  input.addEventListener("input", () => show(null, true));
  input.addEventListener("click", () => { if (list.hidden) show(); });
  input.addEventListener("blur", () => queueMicrotask(() => {
    // The window redraw can reparent the drawer and immediately restore focus.
    if (document.activeElement !== input) hide();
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
    }
  });
  return root;
}
