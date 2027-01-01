import "./firstRun.css";
/** The look of the first screens, before there is a project: one card to act on, one with things to
 *  read, over a greyed-out picture. To change the picture, change PICTURE; to change what there is
 *  to read, change READING. */
import { ArrowUpRight, BookOpen, FileText } from "lucide";
import picture from "../assets/first-run-swarm.svg";
import { call } from "../app";
import { focusKeyed, h, img, keepingFocus, type Child } from "../dom";
import { icon, type Icon } from "./icons";

/** Its middle is what stays in view: firstRun.css puts it beside the main card. */
const PICTURE = picture;

type Reading = { icon: Icon; name: string; note: string; url: string };
const READING = {
  handbook: { icon: BookOpen, name: "The Operating Handbook", note: "How a small team runs a large swarm. Eleven short chapters.", url: "https://yoke.is/handbook/" },
  docs: { icon: FileText, name: "Docs", note: "What each part does and how to use it.", url: "https://yoke.is/docs" },
} satisfies Record<string, Reading>;

/** One link: it opens in the browser, or says it couldn't and where it goes. */
function readingLink({ icon: glyph, name, note, url }: Reading): HTMLElement {
  const about = h("span", { class: "note" }, note);
  const link = focusKeyed(h("a", { class: "first-run-link", href: url }, icon(glyph, 20), h("span", {}, h("b", {}, name), about), icon(ArrowUpRight, 16)), `read-${url}`);
  link.addEventListener("click", (ev) => {
    ev.preventDefault();
    void call("open_url", { url }).catch(() => (about.textContent = `Couldn't open it: ${url.replace("https://", "")}`));
  });
  return link;
}

/** A first screen: `card` is what to do, and `read` what there is to read meanwhile. `name` tells
 *  this screen from the other, for `keepingPlace`. */
export function firstRun(name: string, card: Child[], heading: string, read: (keyof typeof READING)[]): HTMLElement {
  return h("main", { class: `form-view welcome first-run first-run-${name}` },
    h("div", { class: "first-run-picture", "aria-hidden": "true" }, img(PICTURE, "")),
    h("div", { class: "first-run-scroll" },
      h("section", { class: "first-run-card" }, ...card),
      h("aside", { class: "first-run-card first-run-reading", "aria-labelledby": "first-run-reading" },
        h("h2", { id: "first-run-reading" }, heading),
        ...read.map((id) => readingLink(READING[id])))));
}

/** Draw with `f`, which makes the page anew, and come back to the same focus and, on the same first
 *  screen, the same scroll. */
export function keepingPlace(root: HTMLElement, f: () => void) {
  const place = () => ({ name: root.querySelector(".first-run")?.className, scroll: root.querySelector(".first-run-scroll") });
  const before = place();
  const top = before.scroll?.scrollTop ?? 0;
  keepingFocus(f);
  const after = place();
  if (after.scroll && after.name === before.name) after.scroll.scrollTop = top;
}
