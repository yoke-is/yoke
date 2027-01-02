// Settings' Sharing section: who can share the open project's data with other projects, and its links.
import { state } from "./app";
import { answeredOn, linksFrom, TOO_OLD, type LinksView, type ProjectLink, type ShareData } from "./components/projectLinks";
import { toast } from "./components/toast";
import { h } from "./dom";
import { plainSentence, toUiError } from "./logic";
import { callOwner } from "./role";
import type { Call } from "./settings";
import { settingsHelp } from "./settingsDetails";

const WHO: Record<ShareData, string> = { admins: "Owner and Admins", owner: "Owner only", none: "No one" };

/** Why a link is paused, by whose setting did it: the project that is read decides. */
function pausedWords(l: ProjectLink, here: string): string | null {
  const source = l.way === "reads" ? l.name : here;
  if (l.paused === "locked") return `Paused: ${source} is set to share with no one.`;
  if (l.paused === "owner_only") return `Paused: only the Owner of ${source} can share it now, and an Admin made this link.`;
  if (l.paused === "offline") return `Paused: Yoke can't confirm right now that whoever made this link is still an Admin of ${source}.`;
  if (l.paused === "elsewhere") return "Paused: one of these projects hasn't finished moving to a server.";
  // A reason newer than this window.
  return l.paused === null ? null : "Paused: nothing is read through it for now.";
}

/** The core's own words when it can't read the settings, which it says only while the feature is on. */
const UNREAD = "Yoke couldn't read this project's sharing settings, so nothing is shared.";
/** Reads the section made last again, for a change answered after its own section was left. */
let readLast = () => {};
/** Settings was drawn again: what was read stops being shown when who answers for it has changed. */
export let sharingDrawn = () => {};
/** The projects whose Owner's Yoke was said to be too old, which is said once. */
const toldOld = new Set<string>();

/** Whether Settings has the section. A joined project's Owner isn't asked again here, as that goes to their Mac. */
export async function sharingShown(call: Call): Promise<boolean> {
  const p = state.projects.find((x) => x.id === state.selected);
  const from = p && linksFrom(p.id);
  if (!p || !from) return false;
  if (from !== "here") return answeredOn.has(p.id);
  try {
    return !!(await call<LinksView | null>("project_links", { project: p.id }))?.on;
  } catch (e) {
    return toUiError(e).message === UNREAD;
  }
}

/** The section, or null when no project is open or this person may not link it. Hidden until the core says there is something to show. */
export function sharingSection(call: Call): HTMLElement | null {
  const p = state.projects.find((x) => x.id === state.selected);
  let from = p ? linksFrom(p.id) : null;
  sharingDrawn = () => {};
  if (!p || !from) return null;
  const joined = from !== "here";
  const body = h("div", {});
  const note = h("p", { class: "help", role: "status" });
  const el = h("section", { class: "sharing-settings", hidden: "" }, h("h2", { tabindex: "-1" }, "Sharing"), body, note,
    settingsHelp("Agents in a project linked to another can read its Library, tasks and Memory. A link goes one way, and stops when it is removed or paused. What agents already read can't be taken back.",
      "On one Mac this is a rule and a log, not a wall: agents there can often open each other's project files already."));

  let on = false, turn = 0; // Counts reads and changes: an answer something newer overtook isn't drawn.
  const refocus = () => {
    if (el.isConnected && document.activeElement === document.body) (body.querySelector<HTMLElement>("select, button") ?? el.querySelector("h2")!).focus({ preventScroll: true });
  };
  const run = async (cmd: string, args: Record<string, unknown>, doing: string, done: string) => {
    for (const c of body.querySelectorAll<HTMLButtonElement | HTMLSelectElement>("button, select")) c.disabled = true;
    note.textContent = doing;
    const mine = ++turn;
    try {
      const v = await call<LinksView>(cmd, { project: p.id, ...args });
      if (mine === turn) {
        draw(v);
        note.textContent = done;
      }
    } catch (e) {
      const why = callOwner(plainSentence(call, e, { from: "Yoke", failed: "Yoke couldn't save that." }), p.id);
      const overtaken = mine !== turn;
      // What is in force now, whatever the change did. An Owner's Yoke may be as slow again.
      if (!overtaken) {
        if (joined) body.replaceChildren(again());
        else if (el.isConnected) await load();
        note.textContent = why;
      }
      if (overtaken || !el.isConnected) toast(`Sharing settings for ${p.name}: ${why}`);
    }
    // The control that was pressed is drawn anew, or gone.
    refocus();
    if (!el.isConnected) readLast();
  };

  const again = () => {
    const b = h("button", { type: "button", class: "links-again" }, "Check again");
    b.addEventListener("click", () => void load().then(refocus));
    return b;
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
    answeredOn.add(p.id);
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
    if (joined && (on ||= answeredOn.has(p.id))) {
      el.hidden = false;
      body.replaceChildren();
      note.textContent = callOwner("Asking the owner's Yoke…", p.id);
    }
    try {
      const v = await call<LinksView | null>("project_links", { project: p.id });
      if (mine === turn) draw(v);
    } catch (e) {
      if (mine !== turn) return;
      const { message } = toUiError(e), old = joined && message === TOO_OLD;
      if (old && toldOld.has(p.id)) return draw(null);
      if (old) toldOld.add(p.id);
      // An Owner's Yoke is asked only while the feature is on. After any other failed first read,
      // whether it is on isn't known: nothing shows.
      el.hidden = !(on ||= joined || message === UNREAD);
      body.replaceChildren(...(joined && !old ? [again()] : []));
      if (on) note.textContent = callOwner(plainSentence(call, e, { from: "Yoke", failed: "Yoke couldn't read this project's sharing settings." }), p.id);
    }
  };
  readLast = async () => {
    if (!el.isConnected || body.querySelector(":disabled")) return; // Its own change's answer is newer.
    const held = body.contains(document.activeElement);
    await load();
    if (held) refocus();
  };
  sharingDrawn = () => {
    const now = linksFrom(p.id);
    if (now === from) return;
    from = now;
    if (now) return void load();
    turn++;
    draw(null);
  };
  void load();
  return el;
}
