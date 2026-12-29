// Settings' Sharing section: who can share the open project's data with other projects, and its links.
import { state } from "./app";
import type { LinksView, ProjectLink, ShareData } from "./components/projectLinks";
import { toast } from "./components/toast";
import { h } from "./dom";
import { plainSentence, toUiError } from "./logic";
import { isGuestIn } from "./role";
import type { Call } from "./settings";
import { settingsHelp } from "./settingsDetails";

const WHO: Record<ShareData, string> = { admins: "Owner and Admins", owner: "Owner only", none: "No one" };

/** Why a link is paused, by whose setting did it: the project that is read decides. */
function pausedWords(l: ProjectLink, here: string): string | null {
  const source = l.way === "reads" ? l.name : here;
  if (l.paused === "locked") return `Paused: ${source} is set to share with no one.`;
  if (l.paused === "owner_only") return `Paused: only the Owner of ${source} can share it now, and an Admin made this link.`;
  // A reason newer than this window.
  return l.paused === null ? null : "Paused: nothing is read through it for now.";
}

/** Reads the newest section again while it is on the page, once what it is saving is answered. */
let newest: () => Promise<void> = async () => {};

/** After a change made outside the newest section: it may show what was in force before. */
export const sharingChanged = () => void newest();

/** The section, or null when no project is open or it is someone else's. Hidden until the core says there is something to show. */
export function sharingSection(call: Call): HTMLElement | null {
  const p = state.projects.find((x) => x.id === state.selected);
  if (!p || isGuestIn(p.id)) return null;
  const body = h("div", {});
  const note = h("p", { class: "help", role: "status" });
  const el = h("section", { class: "sharing-settings", hidden: "" }, h("h2", { tabindex: "-1" }, "Sharing"), body, note,
    settingsHelp("Agents in a project linked to another can read its Library, tasks and Memory. A link goes one way, and stops when it is removed or paused. What agents already read can't be taken back.",
      "On one Mac this is a rule and a log, not a wall: agents there can often open each other's project files already."));

  // Each request's turn: an answer older than the last one asked for isn't drawn.
  let turn = 0;
  let on = false;
  let saving = Promise.resolve();
  const refocus = () => {
    // The control that was pressed is drawn anew, or gone.
    if (el.isConnected && document.activeElement === document.body) (body.querySelector<HTMLElement>("select, button") ?? el.querySelector("h2")!).focus({ preventScroll: true });
  };
  const again = async () => {
    await saving;
    if (!el.isConnected) return;
    const held = body.contains(document.activeElement);
    await load();
    if (held) refocus();
  };

  const run = (...change: Parameters<typeof save>) => void (saving = save(...change));
  const save = async (cmd: string, args: Record<string, unknown>, doing: string, done: string) => {
    turn++;
    for (const c of body.querySelectorAll<HTMLButtonElement | HTMLSelectElement>("button, select")) c.disabled = true;
    note.textContent = doing;
    try {
      draw(await call<LinksView>(cmd, { project: p.id, ...args }));
      note.textContent = done;
    } catch (e) {
      const why = plainSentence(call, e, { from: "Yoke", failed: "Yoke couldn't save that." });
      // What is in force now, whatever the change did.
      if (el.isConnected) await load();
      note.textContent = why;
      if (!el.isConnected) toast(`Sharing settings for ${p.name}: ${why}`);
    }
    refocus();
    if (newest !== again) sharingChanged();
  };

  const row = (l: ProjectLink) => {
    const says = l.way === "reads" ? `${p.name} reads ${l.name}` : `${l.name} reads ${p.name}`;
    const by = l.by_name ? `Linked by ${l.by_name}.` : null;
    const remove = h("button", { type: "button", "aria-label": `Remove the link: ${says}` }, "Remove");
    remove.addEventListener("click", () => run("project_link_remove", { id: l.id }, "Removing…", `Removed: ${says}.`));
    return h("li", {}, h("div", {}, says, h("p", { class: "help" }, [by, pausedWords(l, p.name)].filter(Boolean).join(" "))), l.may_remove ? remove : null);
  };

  const draw = (v: LinksView | null) => {
    on = !!v?.on;
    el.hidden = !on;
    if (!v?.on) return body.replaceChildren();
    // One this Yoke doesn't know shares nothing.
    const now = Object.hasOwn(WHO, v.share_data) ? v.share_data : "none";
    const label = `Who can share ${p.name} with other projects`;
    const select = h("select", { name: "share-data" }, ...Object.entries(WHO).map(([value, name]) => h("option", { value }, name)));
    select.value = now;
    select.addEventListener("change", () => run("project_links_set", { share_data: select.value }, "Saving…", "Saved."));
    body.replaceChildren(
      v.may_set ? h("label", {}, `${label} `, select) : h("p", {}, `${label}: ${WHO[now]}`),
      v.links.length ? h("ul", { class: "project-links", "aria-label": "Linked projects" }, ...v.links.map(row))
        : h("p", { class: "help" }, "No linked projects. To link one, press + in the message box, then Project."),
    );
  };

  const load = async () => {
    const mine = ++turn;
    try {
      const v = await call<LinksView | null>("project_links", { project: p.id });
      if (mine !== turn) return;
      draw(v);
      note.textContent = "";
    } catch (e) {
      if (mine !== turn) return;
      const { kind, message } = toUiError(e);
      // The core refuses in its own words only while this is on. Any other failure doesn't say it is.
      const show = on || kind === "refused";
      draw(null);
      // A Yoke without the command names it: there is nothing to show.
      if (message.includes("project_links")) return;
      note.textContent = plainSentence(call, e, { from: "Yoke", failed: "Yoke couldn't read this project's sharing settings." });
      on = show;
      el.hidden = !show;
    }
  };
  newest = again;
  void load();
  return el;
}
