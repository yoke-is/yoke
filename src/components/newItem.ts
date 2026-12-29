// The Board's + Epic and + Task form.
import { h } from "../dom";

export type NewKind = "epic" | "task";

/** One kind's form, kept while the Board redraws around it. */
export interface NewItem { draft: string; adding: boolean; error: string }

export const newItem = (): NewItem => ({ draft: "", adding: false, error: "" });

/** `add` runs once however often the form is sent; Cancel drops what was typed. */
export function newItemForm(kind: NewKind, state: NewItem, on: { add(): void; cancel(): void }): HTMLFormElement {
  const title = h("input", {
    type: "text", name: `new-${kind}-title`, class: "new-item-title", "data-filter-key": `new-${kind}-title`,
    placeholder: `Name the ${kind}`, "aria-label": `New ${kind}`, maxlength: "500", autocomplete: "off", ...(state.adding ? { readonly: "" } : {}),
  });
  title.value = state.draft;
  const add = h("button", { type: "submit", class: "btn new-item-add", "data-filter-key": `new-${kind}-add` }, state.adding ? "Adding…" : `Add ${kind}`);
  const ready = () => (add.disabled = state.adding || !title.value.trim());
  ready();
  title.addEventListener("input", () => {
    state.draft = title.value;
    ready();
  });
  const cancel = h("button", { type: "button", class: "link new-item-cancel", "data-filter-key": `new-${kind}-cancel`, ...(state.adding ? { disabled: "" } : {}) }, "Cancel");
  cancel.addEventListener("click", on.cancel);
  const form = h("form", { class: "new-item", "aria-label": `New ${kind}` },
    title,
    state.error ? h("p", { class: "error", role: "alert" }, state.error) : null,
    h("div", { class: "new-item-actions" }, cancel, add));
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    if (!state.adding && state.draft.trim()) on.add();
  });
  return form;
}
