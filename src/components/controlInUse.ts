// The control a dialog opens from, which gets focus back when the dialog closes.

/** What has focus, or else the control being clicked: WebKit doesn't focus a button on click. */
export function controlInUse(): HTMLElement | null {
  const at = document.activeElement;
  const clicked = window.event?.target;
  return at instanceof HTMLElement && at !== document.body ? at : clicked instanceof Element ? clicked.closest<HTMLElement>("button, select, a[href], input, textarea") : null;
}
