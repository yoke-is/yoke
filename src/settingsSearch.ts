import { appModals } from "./components/modal";
import { Search, X } from "lucide";
import { icon } from "./components/icons";
import { countSearches } from "./called";
import { button, h } from "./dom";
import { findSettings, isSettingsStatus, type Result } from "./settingsSearchLogic";

/** Settings search uses the live labels, including settings loaded by integrations. `selected` hears the
 *  section a chosen result is in, and whether the result is the whole section, not one setting in it. */
export function settingsSearch(nav: HTMLElement, sections: () => HTMLElement[], selected: (name: string, whole: boolean) => void) {
  const input = h("input", {
    type: "search", placeholder: "Search settings", "aria-label": "Search settings", "aria-keyshortcuts": "Meta+F", spellcheck: "false",
  });
  countSearches(input);
  const clear = button(icon(X, 13), () => {
    input.value = "";
    refresh();
    input.focus();
  }, "settings-search-clear");
  clear.setAttribute("aria-label", "Clear settings search");
  const form = h("form", { class: "settings-search", role: "search" }, icon(Search, 14), input, clear);
  const results = h("nav", { class: "settings-search-results", "aria-label": "Settings search results" });
  let displayed: Result[] = [];
  let highlighted: HTMLElement | null = null;
  let timer: number | undefined;
  let frame: number | undefined;

  function clearHighlight() {
    window.clearTimeout(timer);
    highlighted?.classList.remove("settings-search-highlight");
    highlighted = null;
  }

  const sameLabel = (a: Result, b: Result) => a.title === b.title && a.sectionName === b.sectionName && a.target.tagName === b.target.tagName;

  function reveal(item: Result) {
    if (!item.target.isConnected) {
      refresh();
      const replacements = displayed.filter((next) => sameLabel(next, item));
      if (replacements.length !== 1 || !replacements[0].target.isConnected) return;
      item = replacements[0];
    }
    for (let parent = item.target.parentElement; parent && parent !== item.section; parent = parent.parentElement) {
      if (parent instanceof HTMLDetailsElement) parent.open = true;
    }
    clearHighlight();
    highlighted = item.row;
    item.row.classList.add("settings-search-highlight");
    timer = window.setTimeout(clearHighlight, 2000);
    const whole = item.target.matches("h2");
    selected(item.sectionName, whole);
    if (whole) item.section.scrollIntoView({ block: "start" });
    else item.row.scrollIntoView({ block: "center", inline: "nearest" });
    item.target.focus({ preventScroll: true });
    if (document.activeElement !== item.target) {
      if (!item.row.hasAttribute("tabindex")) {
        item.row.setAttribute("tabindex", "-1");
        item.row.addEventListener("blur", () => item.row.removeAttribute("tabindex"), { once: true });
      }
      item.row.focus({ preventScroll: true });
    }
  }

  function refresh() {
    const query = input.value.trim();
    clear.hidden = !input.value;
    nav.hidden = !!query;
    results.hidden = !query;
    if (!query) {
      results.replaceChildren();
      displayed = [];
      return;
    }
    const matches = findSettings(sections(), query);
    const sameButtons = results.childNodes.length && matches.length === displayed.length && matches.every((item, i) =>
      sameLabel(item, displayed[i]) && (item.target === displayed[i].target || !matches.some((other) => other !== item && sameLabel(item, other))));
    // A settings redraw can replace the target while its search button still has keyboard focus.
    displayed = matches;
    if (sameButtons) return;
    results.replaceChildren(...matches.map((item, i) => {
      const open = button([h("span", {}, item.title), item.target.matches("h2") ? null : h("small", {}, item.sectionName)], () => {
        if (open.isConnected && displayed[i]) reveal(displayed[i]);
      });
      return open;
    }), ...(!matches.length ? [h("p", { role: "status" }, "No matching settings")] : []));
  }

  function scheduleRefresh(changes: MutationRecord[]) {
    if (frame !== undefined || !input.value.trim() || changes.every(({ target }) => isSettingsStatus(target))) return;
    frame = window.requestAnimationFrame(() => {
      frame = undefined;
      refresh();
    });
  }

  /** A dialog, menu or sheet on screen over Settings (they leave the keyboard where it was). */
  const overlaid = () => appModals('[role=dialog], [role=menu], [aria-modal="true"], dialog[open]')
    .some((el) => !el.contains(input) && !el.closest("[hidden], details:not([open])") && !el.matches(".update-prompt"));
  input.addEventListener("input", refresh);
  input.addEventListener("keydown", (event) => {
    if (event.isComposing) return;
    if (event.key === "Escape" && input.value && !overlaid()) {
      // Clears the box first; with it empty, or with a dialog or menu over Settings, Escape goes
      // on to close what it would anywhere in Settings.
      event.preventDefault();
      event.stopPropagation();
      input.value = "";
      refresh();
    } else if (event.key === "ArrowDown") {
      const first = results.querySelector<HTMLButtonElement>("button");
      if (!first) return;
      event.preventDefault();
      first.focus();
    }
  });
  // The arrow keys step through the results; up from the first goes back to the box.
  results.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const buttons = [...results.querySelectorAll<HTMLButtonElement>("button")];
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (at < 0) return;
    event.preventDefault();
    const next = at + (event.key === "ArrowDown" ? 1 : -1);
    if (next < 0) input.focus();
    else buttons[Math.min(next, buttons.length - 1)].focus();
  });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (!results.hidden && displayed[0]) reveal(displayed[0]);
  });
  /** ⌘F (see shortcuts.json): the keyboard to the box, when it's on screen. */
  function focus(): boolean {
    if (!input.isConnected || !input.getClientRects().length) return false;
    input.focus();
    input.select();
    return true;
  }
  refresh();

  return {
    element: h("div", { class: "settings-sidebar" }, form, nav, results), scheduleRefresh, focus,
    dispose() {
      if (frame !== undefined) window.cancelAnimationFrame(frame);
      clearHighlight();
    },
  };
}
