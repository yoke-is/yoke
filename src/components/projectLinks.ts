// Links between projects: agents in one read another's Library, tasks and Memory. Here: what the core
// answers, the + in the message box, and the dialog that makes a link. Settings' part is sharingSettings.ts.
import { Link, Plus } from "lucide";
import { call } from "../app";
import { button, h } from "../dom";
import { plainSentence, toUiError, type Project } from "../logic";
import { browserGuest } from "../platform";
import { admittedOwner, callOwner, isGuestIn } from "../role";
import { closeX } from "./closeX";
import { icon, iconButton } from "./icons";
import { modal } from "./modal";
import { closeOnPressOutside } from "./pressOutside";
import { toast } from "./toast";
import "./projectLinks.css";

export type ShareData = "admins" | "owner" | "none";

/** `way` is `reads` when this project reads `project`, `read_by` when `project` reads this one. */
export interface ProjectLink {
  id: string; way: "reads" | "read_by"; project: string; name: string; by_name: string; at: number;
  paused: null | "locked" | "owner_only" | "offline" | "elsewhere";
  may_remove: boolean;
}

/** What the core answers for one project. With `on` false that is all of it, and nothing shows. */
export type LinksView = { on: false } | {
  on: true; share_data: ShareData; may_set: boolean; links: ProjectLink[];
  offers: { project: string; name: string }[]; left_out: null | "elsewhere";
};

/** The core's words when the Owner's Yoke is from before links between projects. */
export const TOO_OLD = "The owner's Yoke needs an update before an Admin can do this.";
/** The projects that have answered on since Yoke opened. */
export const answeredOn = new Set<string>();

/** Whose Yoke answers about the links of project `id`: this one, or in a joined project its Owner's,
 *  which may be away. Null for anyone invited but an Admin, for whom nothing is asked. */
export function linksFrom(id: string): "here" | "owner" | "away" | null {
  if (!isGuestIn(id)) return "here";
  const room = admittedOwner(id);
  if (!room || room.server || browserGuest) return null;
  return room.connected && room.host_online ? "owner" : "away";
}

/** What linking `b` opens up to `a`, said before anyone links. */
const linkWords = (a: string, b: string): string[] => [
  `Everyone in ${a}, Viewers included, can ask its agents about ${b}.`,
  `What those agents write down becomes part of ${a}, and can go on to projects that read ${a}.`,
  "Yoke leaves out private channels, direct messages, iMessage and anything it can't trace to an open chat. It can't catch private talk that someone retold in a task naming an open message.",
  "Removing the link stops the next read. What agents already read can't be taken back.",
  "On one Mac this is a rule and a log, not a wall: agents there can often open each other's project files already.",
];

/** Asks which project `p` should read, says what that opens up, and links it. */
export function openLinkDialog(p: Project, from: HTMLElement) {
  const pick = h("select", { "aria-label": "Project to link" });
  const words = h("div", { class: "link-words", hidden: "" });
  const note = h("p", { class: "help", role: "status" }, "Finding your projects…");
  const close = () => {
    release();
    scrim.remove();
  };
  const link = button("Link", async () => {
    const name = pick.selectedOptions[0].textContent!;
    pick.disabled = link.disabled = true;
    note.textContent = "Linking…";
    try {
      await call<LinksView>("project_link_add", { project: p.id, source: pick.value });
      if (scrim.isConnected) close();
      toast(`${p.name} is linked to ${name}. See it in Settings, under Sharing.`);
    } catch (e) {
      const why = callOwner(plainSentence(call, e, { from: "Yoke", failed: "Yoke couldn't link that project." }), p.id);
      if (!scrim.isConnected) return toast(why);
      note.textContent = why;
      pick.disabled = link.disabled = false;
      link.focus();
    }
  }, "btn primary");
  pick.disabled = link.disabled = true;
  pick.addEventListener("change", () => {
    const name = pick.selectedOptions[0].textContent!;
    link.disabled = words.hidden = !pick.value;
    note.textContent = "";
    words.replaceChildren(
      h("p", {}, `Agents in ${p.name} will be able to read the Library, tasks and Memory of ${name}. The link goes one way: agents in ${name} read nothing of ${p.name} through it.`),
      h("ul", {}, ...linkWords(p.name, name).map((w) => h("li", {}, w))),
    );
  });
  const card = h("div", { class: "link-dialog", "aria-label": "Link a project" },
    closeX(close),
    h("h2", {}, "Link a project"),
    h("label", {}, "Project", pick),
    words,
    note,
    h("div", { class: "link-actions" }, button("Cancel", close, "btn"), link));
  const scrim = h("div", { class: "link-scrim" }, card);
  // Only a press that starts outside the card closes it, not words selected past its edge.
  let outside = false;
  scrim.addEventListener("pointerdown", (e) => void (outside = e.target === scrim));
  scrim.addEventListener("click", (e) => void (outside && e.target === scrim && close()));
  const release = modal(card, { escape: close, from });
  document.body.append(scrim);
  card.tabIndex = -1;
  card.focus();
  call<LinksView>("project_links", { project: p.id }).then((v) => {
    const offers = v.on ? v.offers : [];
    const some = v.on && v.left_out ? "Only projects run by the same Mac's Yoke can be linked, so some of yours aren't here." : "";
    note.textContent = [offers.length ? "" : "There's no project you can link here.", some].filter(Boolean).join(" ");
    if (!offers.length) return;
    pick.replaceChildren(h("option", { value: "" }, "Choose a project"), ...offers.map((o) => h("option", { value: o.project }, o.name)));
    pick.disabled = false;
    if (document.activeElement === card) pick.focus();
  }, (e) => {
    note.textContent = callOwner(plainSentence(call, e, { from: "Yoke", failed: "Yoke couldn't read this project's links." }), p.id);
  });
}

/** The + in the message box, placed before `next` while the project on screen may link others, and not
 *  on the page otherwise. The returned function says which project that is, at each draw. */
export function plusMenu(next: HTMLElement): (p: Project) => void {
  let at: Project | null = null;
  let from: ReturnType<typeof linksFrom> = null;
  let turn = 0, retryAt = Infinity;
  let opened: AbortController | null = null;
  const close = (refocus = false) => {
    if (!opened) return;
    opened.abort();
    opened = null;
    menu.remove();
    plus.setAttribute("aria-expanded", "false");
    if (refocus) plus.focus();
  };
  const project = button([icon(Link, 15), h("span", {}, "Project", h("span", { class: "plus-hint" }, "Let agents here read another project"))], () => {
    close();
    if (at) openLinkDialog(at, plus);
  });
  project.setAttribute("role", "menuitem");
  const menu = h("div", { class: "plus-menu", role: "menu", "aria-label": "Add" }, project);
  const plus = iconButton(Plus, "Add", () => {
    if (opened) return close(true);
    opened = new AbortController();
    closeOnPressOutside((t) => t instanceof Node && (menu.contains(t) || plus.contains(t)), close, opened.signal);
    plus.closest(".vc-box")!.append(menu);
    plus.setAttribute("aria-expanded", "true");
    project.focus();
  }, "vc-tool plus-button");
  plus.setAttribute("aria-haspopup", "menu");
  plus.setAttribute("aria-expanded", "false");
  menu.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" && e.key !== "Tab") return;
    // Tab goes on from the button.
    close(true);
    if (e.key === "Tab") return;
    e.preventDefault();
    e.stopPropagation();
  });
  return (p) => {
    const now = linksFrom(p.id);
    const same = at?.id === p.id && from === now && Date.now() < retryAt;
    [at, from] = [p, now];
    if (same) return;
    const mine = ++turn;
    retryAt = Infinity;
    if (plus.contains(document.activeElement) || menu.contains(document.activeElement)) next.focus();
    close();
    plus.remove();
    if (now !== "here" && now !== "owner") return;
    call<LinksView | null>("project_links", { project: p.id }).then((v) => {
      if (mine !== turn || !v?.on) return;
      answeredOn.add(p.id);
      next.before(plus);
    }, (e) => {
      // An Owner's Yoke that didn't answer is asked again later; one too old isn't.
      if (mine === turn && now === "owner" && toUiError(e).message !== TOO_OLD) retryAt = Date.now() + 30_000;
    });
  };
}
