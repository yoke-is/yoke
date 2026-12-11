// The open add or rename form is built once and reused, so a background
// refresh that re-renders never wipes what the user is typing.
let openForm: { key: string; el: HTMLElement } | null = null;

export function cachedForm(key: string, build: () => HTMLElement): HTMLElement {
  if (openForm?.key !== key) openForm = { key, el: build() };
  return openForm.el;
}

export function dropForms() {
  openForm = null;
}
