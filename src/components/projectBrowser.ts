// The Browse all window: a search box over every project, each opened, renamed, forgotten or left
// from its row. The sidebar owns what a row looks like and does; this owns the search, the keys
// and the window.
import { Pencil, Plus, Search } from "lucide";
import { button, focusAgain, focusKeyed, h } from "../dom";
import type { Project } from "../logic";
import { matchesProject } from "../projectMenuLogic";
import { closeX } from "./closeX";
import { icon } from "./icons";
import "./projectBrowser.css";

export interface BrowserParts {
  projects: () => Project[];
  /** Asked once for each drawing of the list; what it returns draws each row. */
  rows: () => (p: Project) => HTMLButtonElement;
  /** The row's own removal: Forget, or Leave for a guest; null when it has neither. */
  remove: (p: Project) => HTMLElement | null;
  mayRename: (p: Project) => boolean;
  /** The rename form for `p`; `end` runs once it is saved or left. */
  rename: (p: Project, end: () => void) => HTMLElement;
  add: () => void;
  /** What the last action said, such as why a rename or Forget failed: this window covers the
   *  page's own line. */
  notice: () => HTMLElement | null;
  /** Whether a project is still in Yoke, listed here or not: an agent on another Mac isn't. */
  exists: (id: string | null) => boolean;
  /** The project and page on screen: the window closes when the person moves to another, but not
   *  when the project they were in is gone, as after Forget. */
  where: () => { project: string | null; page: string };
}

interface Open { dialog: HTMLDialogElement; draw: () => void; close: (focus?: boolean) => void; at: ReturnType<BrowserParts["where"]> }
let shown: Open | null = null;

/** Draw the rows again after the app did, or close if the person has gone elsewhere. */
export function refreshProjectBrowser(): void {
  if (!shown) return;
  if (!shown.dialog.isConnected) shown = null;
  else shown.draw();
}

export function closeProjectBrowser(focus = false): void {
  shown?.close(focus);
}

/** Open the window. `from` gets the focus back; `renaming` opens it on that project's form. */
export function openProjectBrowser(parts: BrowserParts, from: HTMLElement | null, renaming: string | null = null): void {
  if (shown?.dialog.isConnected) return;
  const dialog = h("dialog", { class: "project-browser", "aria-labelledby": "project-browser-title" });
  const input = h("input", { type: "search", placeholder: "Search projects", "aria-label": "Search projects", spellcheck: "false", autocomplete: "off" });
  const list = h("ul", { class: "projects" });
  const none = h("div", { class: "none", role: "status" });
  const said = h("div", { class: "said", role: "status" });
  let form: HTMLElement | null = null;

  const close = (focus = true) => {
    if (shown?.dialog !== dialog) return;
    shown = null;
    if (dialog.open) dialog.close();
    dialog.remove();
    if (focus && from) focusAgain(from);
  };
  const startRename = (id: string) => {
    renaming = id;
    form = null;
    draw();
  };
  const item = (p: Project, draws: (p: Project) => HTMLButtonElement): HTMLElement => {
    if (p.id === renaming) {
      form ??= parts.rename(p, () => {
        renaming = form = null;
        draw();
        focusAgain(focusKeyed(h("span"), `browse:${p.id}`));
      });
      return h("li", {}, form);
    }
    const row = focusKeyed(draws(p), `browse:${p.id}`);
    if (!parts.mayRename(p)) return h("li", {}, row, parts.remove(p));
    row.addEventListener("keydown", (e) => {
      if (e.key === "F2") startRename(p.id);
    });
    const pencil = focusKeyed(button(icon(Pencil, 14), () => startRename(p.id), "trash edit"), `browse-rename:${p.id}`);
    pencil.setAttribute("aria-label", `Rename ${p.name}`);
    pencil.title = `Rename ${p.name} (F2)`;
    return h("li", {}, row, pencil, parts.remove(p));
  };
  let drawn = "";
  const draw = () => {
    const all = parts.projects();
    if (shown) {
      const now = parts.where(), was = shown.at;
      if (now.page !== was.page || (now.project !== was.project && parts.exists(was.project))) return close(false);
      shown.at = now;
    }
    const note = parts.notice();
    if ((note?.outerHTML ?? "") !== said.innerHTML) said.replaceChildren(...(note ? [note] : []));
    if (renaming && !all.some((p) => p.id === renaming)) renaming = form = null;
    // Moving a form with the keyboard in it would save it half typed.
    if (form?.isConnected) return;
    const found = all.filter((p) => p.id === renaming || matchesProject(p, input.value));
    const draws = parts.rows();
    const items = found.map((p) => item(p, draws));
    none.hidden = !!items.length;
    const says = all.length ? `No project matches “${input.value.trim()}”.` : "No projects yet.";
    if (none.firstChild?.textContent !== says) none.replaceChildren(h("p", {}, says), button([icon(Plus), "New project"], () => { close(false); parts.add(); }, "btn"));
    // Unchanged rows stay as they are, so a refresh never takes one from under a click.
    const now = items.map((li) => li.outerHTML).join("");
    if (now === drawn && list.childElementCount === items.length) return;
    drawn = now;
    const active = document.activeElement;
    const held = active instanceof HTMLElement && list.contains(active) ? active : null;
    list.replaceChildren(...items);
    if (held && !focusAgain(held)) input.focus();
  };

  const rows = () => [...list.querySelectorAll<HTMLButtonElement>("button.proj")];
  dialog.addEventListener("keydown", (e) => {
    if (e.isComposing || (e.target instanceof Element && e.target.closest("form.rename"))) return;
    // A search box with words in it would spend Escape on clearing them.
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      return close();
    }
    const all = rows();
    const at = all.findIndex((r) => r.closest("li")!.contains(document.activeElement));
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (e.key === "ArrowUp" && at <= 0) input.focus();
      else all[Math.min(at + (e.key === "ArrowDown" ? 1 : -1), all.length - 1)]?.focus();
    } else if (e.key === "Enter" && e.target === input) {
      e.preventDefault();
      all[0]?.click();
    } else if (at >= 0 && e.key.length === 1 && e.key !== " " && !e.metaKey && !e.ctrlKey && !e.altKey) {
      // Typing on a row goes on with the search: the key lands in the box.
      input.focus();
    }
  });
  input.addEventListener("input", draw);
  dialog.addEventListener("cancel", (e) => {
    e.preventDefault();
    close();
  });
  dialog.addEventListener("close", () => close());
  // Only a press that starts and ends outside the card closes it.
  let outside = false;
  dialog.addEventListener("pointerdown", (e) => (outside = e.target === dialog));
  dialog.addEventListener("click", (e) => {
    if (e.target === dialog && outside) close();
    outside = false;
  });

  dialog.append(h("section", { class: "card" },
    closeX(() => close()),
    h("h2", { id: "project-browser-title" }, "All projects"),
    h("div", { class: "find" }, icon(Search, 14), input),
    said,
    list,
    none,
  ));
  document.body.append(dialog);
  shown = { dialog, draw, close, at: parts.where() };
  draw();
  dialog.showModal();
  if (!renaming) input.focus();
}
