// The person's own hosted pages, listed under their projects. A tap opens one in
// their browser, signed in.

import { button, h } from "../dom";
import { failure } from "./accountLogic";
import type { Project } from "./controlLogic";

/** One that is up, as the app core lists it. */
export interface Page {
  /** Its project's id, with a named product's own part after a dot. */
  id: string;
  name: string;
}

export interface PagesDeps {
  list(): Promise<Page[]>;
  /** Open the page in the browser; rejects with the words to show. */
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

/** What each of `pages` is called, and the project a named one is in. The names come from the Mac; a
 *  page it hasn't named goes by a number, so no two rows read the same. */
export function pageRows(pages: Page[], projects: Project[] | null): { page: Page; title: string; of: string | null }[] {
  let unnamed = 0;
  return pages.map((page) => {
    const project = projects?.find((p) => p.id === page.id.split(".")[0]);
    if (project?.id === page.id) return { page, title: project.name, of: null };
    const name = project?.pages?.find((p) => p.id === page.id)?.name;
    return { page, title: name ?? `Page ${++unnamed}`, of: project?.name ?? null };
  });
}

export function createPages(d: PagesDeps): Pages {
  let pages: Page[] = [];
  /** Whose they are. */
  let of: string | null = null;
  let looked = false;
  /** Why the list couldn't be read, while there is none to show. */
  let unread: string | null = null;
  /** They pressed Try again and its answer isn't in. */
  let checking = false;
  /** The newest read of the list: an earlier one's answer is ignored. */
  let read = 0;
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
        unread = null;
        checking = false;
        leave();
      }
      if (!account || looked) return;
      looked = true;
      const mine = ++read;
      d.list().then(
        (all) => {
          if (mine !== read) return;
          checking = false;
          pages = all;
          unread = null;
          d.changed();
        },
        (e) => {
          if (mine !== read) return;
          checking = false;
          unread = failure(e, "Yoke couldn't check your pages. Try again.");
          console.error("your pages:", unread);
          d.changed();
        },
      );
    },
    leave,
    view(projects) {
      if (!pages.length && !unread) return null;
      const title = h("h2", { id: "pages-title" }, "Your pages");
      if (!pages.length) {
        const again = button("Try again", () => {
          looked = false;
          checking = true;
          d.changed();
        }, "action");
        return h("section", { class: "pages" }, title, checking ? h("p", { class: "hint", role: "status" }, "Checking…") : h("p", { class: "error", role: "alert" }, unread), checking ? null : again);
      }
      return h(
        "section",
        { class: "pages" },
        title,
        h("p", { class: "hint" }, "They open in your browser."),
        error ? h("p", { class: "error", role: "alert" }, error) : null,
        h(
          "ul",
          { class: "rows", "aria-labelledby": "pages-title" },
          ...pageRows(pages, projects).map(({ page, title, of }) => {
            const detail = opening === page.name ? "Opening…" : of;
            const row = button([h("span", { class: "row-title" }, title), detail ? h("span", { class: "row-detail" }, detail) : null], () => void open(page.name), "row-open");
            (row as HTMLButtonElement).disabled = opening !== null;
            return h("li", {}, row);
          }),
        ),
      );
    },
  };
}
