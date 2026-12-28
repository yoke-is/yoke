// The person's own hosted pages, listed under their projects. A tap opens one in Safari, signed in.

import { button, h } from "../dom";
import { failure } from "./accountLogic";
import type { Project } from "./controlLogic";

/** One that is up, as the app core lists it. */
export interface Page {
  /** Its project's id, with a named product's own part after a dot. */
  id: string;
  name: string;
  label: string | null;
}

export interface PagesDeps {
  list(): Promise<Page[]>;
  /** Open the page in Safari; rejects with the words to show. */
  open(name: string): Promise<unknown>;
  changed(): void;
}

export interface Pages {
  /** `account` is signed in with Projects on screen; null while that isn't so. */
  see(account: string | null): void;
  /** They left Projects or the app: the next look reads the list again. */
  leave(): void;
  view(projects: Project[] | null): HTMLElement | null;
}

/** What a page is called: its project's name on the Mac, or the words its address starts with. */
export function pageTitle(p: Page, projects: Project[] | null): string {
  const words = p.label?.replace(/-+/g, " ").trim();
  const own = p.id.includes(".") ? undefined : projects?.find((x) => x.id === p.id)?.name;
  return own ?? (words ? words[0].toUpperCase() + words.slice(1) : "Page");
}

export function createPages(d: PagesDeps): Pages {
  let pages: Page[] = [];
  /** Whose they are. */
  let of: string | null = null;
  let looked = false;
  /** Bumped when a list or an opening stops counting. */
  let turn = 0;
  let opening: string | null = null;
  let error: string | null = null;

  const leave = () => {
    looked = false;
    error = null;
  };

  async function open(name: string) {
    if (opening) return;
    const at = turn;
    opening = name;
    error = null;
    d.changed();
    try {
      await d.open(name);
    } catch (e) {
      if (at === turn) error = failure(e, "Yoke couldn't open that page. Try again.");
    }
    if (at !== turn) return;
    opening = null;
    d.changed();
  }

  return {
    see(account) {
      if (account && account !== of) {
        turn++;
        of = account;
        pages = [];
        opening = null;
        leave();
      }
      if (!account || looked) return;
      looked = true;
      const at = turn;
      d.list().then(
        (all) => {
          if (at !== turn) return;
          pages = all;
          d.changed();
        },
        // What was listed before stays: opening one says what is wrong.
        () => {},
      );
    },
    leave,
    view(projects) {
      if (!pages.length) return null;
      return h(
        "section",
        { class: "pages" },
        h("h2", { id: "pages-title" }, "Your pages"),
        h("p", { class: "hint" }, "They open in Safari."),
        error ? h("p", { class: "error", role: "alert" }, error) : null,
        h(
          "ul",
          { class: "rows", "aria-labelledby": "pages-title" },
          ...pages.map((p) => {
            const row = button([h("span", { class: "row-title" }, pageTitle(p, projects)), opening === p.name ? h("span", { class: "row-detail" }, "Opening…") : null], () => void open(p.name), "row-open");
            (row as HTMLButtonElement).disabled = opening !== null;
            return h("li", {}, row);
          }),
        ),
      );
    },
  };
}
