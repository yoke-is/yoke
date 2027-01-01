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

/** The core's own words when it can't read the settings, which it says only while the feature is on. */
const UNREAD = "Yoke couldn't read this project's sharing settings, so nothing is shared.";
/** Reads the section made last again, for a change answered after its own section was left. */
let readLast = () => {};

/** The section, or null when no project is open or it is someone else's. Hidden until the core says there is something to show. */
export function sharingSection(call: Call): HTMLElement | null {
  const p = state.projects.find((x) => x.id === state.selected);
  if (!p || isGuestIn(p.id)) return null;
  const body = h("div", {});
  const note = h("p", { class: "help", role: "status" });
  const el = h("section", { class: "sharing-settings", hidden: "" }, h("h2", { tabindex: "-1" }, "Sharing"), body, note,
    settingsHelp("Agents in a project linked to another can read its Library, tasks and Memory. A link goes one way, and stops when it is removed or paused. What agents already read can't be taken back.",
      "On one Mac this is a rule and a log, not a wall: agents there can often open each other's project files already."));

  let on = false, turn = 0; // Counts reads and changes: a read something newer overtook isn't drawn.
  const refocus = () => {
    if (el.isConnected && document.activeElement === document.body) (body.querySelector<HTMLElement>("select, button") ?? el.querySelector("h2")!).focus({ preventScroll: true });
  };
  const run = async (cmd: string, args: Record<string, unknown>, doing: string, done: string) => {
    for (const c of body.querySelectorAll<HTMLButtonElement | HTMLSelectElement>("button, select")) c.disabled = true;
    note.textContent = doing;
    turn++;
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
    // The control that was pressed is drawn anew, or gone.
    refocus();
    if (!el.isConnected) readLast();
  };

  const row = (l: ProjectLink) => {
    const says = l.way === "reads" ? `${p.name} reads ${l.name}` : `${l.name} reads ${p.name}`;
    const by = l.by_name ? `Linked by ${l.by_name}.` : null;
    const remove = h("button", { type: "button", "aria-label": `Remove the link: ${says}` }, "Remove");
    remove.addEventListener("click", () => void run("project_link_remove", { id: l.id }, "Removing…", `Removed: ${says}.`));
    return h("li", {}, h("div", {}, says, h("p", { class: "help" }, [by, pausedWords(l, p.name)].filter(Boolean).join(" "))), l.may_remove ? remove : null);
  };

  const draw = (v: LinksView | null) => {
    el.hidden = !(on = !!v?.on);
    note.textContent = "";
    if (!v?.on) return body.replaceChildren();
    // One this Yoke doesn't know shares nothing.
    const now = Object.hasOwn(WHO, v.share_data) ? v.share_data : "none";
    const label = `Who can share ${p.name} with other projects`;
    const select = h("select", { name: "share-data" }, ...Object.entries(WHO).map(([value, name]) => h("option", { value }, name)));
    select.value = now;
    select.addEventListener("change", () => void run("project_links_set", { share_data: select.value }, "Saving…", "Saved."));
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
      if (mine === turn) draw(v);
    } catch (e) {
      if (mine !== turn) return;
      // After any other failed first read, whether the feature is on isn't known: nothing shows.
      el.hidden = !(on ||= toUiError(e).message === UNREAD);
      body.replaceChildren();
      if (on) note.textContent = plainSentence(call, e, { from: "Yoke", failed: "Yoke couldn't read this project's sharing settings." });
    }
  };
  readLast = async () => {
    if (!el.isConnected || body.querySelector(":disabled")) return; // Its own change's answer is newer.
    const held = body.contains(document.activeElement);
    await load();
    if (held) refocus();
  };
  void load();
  return el;
}
