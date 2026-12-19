// Delete account's warning: the projects on the server that go with the account, how many people lose
// each, and a copy of each to keep.
import { call, render } from "../app";
import { button, h } from "../dom";
import type { UiError } from "../logic";
import { browserGuest } from "../platform";
import { buildExport, exportFile, loses, projectName, type LogEvent, type LostProject, type ProjectRead } from "../projectExportLogic";

export interface Lost { owner: string; projects: LostProject[] | null; failed: boolean; copies: Map<string, { busy: boolean; note: string; failed: boolean }> }

/** Reads what `owner`'s account would take with it. Until it is known, nothing may be deleted. */
export function lostWith(owner: string): Lost {
  const lost: Lost = { owner, projects: null, failed: false, copies: new Map() };
  void readLost(lost);
  return lost;
}

export async function readLost(lost: Lost) {
  lost.projects = null;
  lost.failed = false;
  render();
  try {
    const projects = await call<LostProject[]>("auth_projects", { expectedUser: lost.owner });
    if (!Array.isArray(projects)) throw new Error("no list");
    lost.projects = projects;
  } catch {
    lost.failed = true;
  }
  render();
}

async function save(lost: Lost, p: LostProject) {
  if (lost.copies.get(p.project)?.busy) return;
  lost.copies.set(p.project, { busy: true, note: "", failed: false });
  render();
  try {
    const part = <T>(part: string, since = 0) => call<T>("auth_project_read", { expectedUser: lost.owner, project: p.project, part, since });
    // Read before the log, so the event that saved each memory is in what the log answers.
    const [{ tasks }, { channels }, { members }, { memories }] = await Promise.all([part<ProjectRead>("tasks"), part<ProjectRead>("channels"), part<ProjectRead>("members"), part<ProjectRead>("memories")]);
    const events: LogEvent[] = [];
    for (let since = 0, more = true; more;) {
      const page = await part<{ events: LogEvent[]; seq: number; more: boolean }>("events", since);
      events.push(...page.events);
      if (page.more && page.seq <= since) throw new Error("the log didn't move on");
      ({ seq: since, more } = page);
    }
    const now = new Date();
    const file = await call<string>("auth_save_export", { name: exportFile(p, now), text: buildExport(p, { events, tasks, channels, members, memories }, now) });
    lost.copies.set(p.project, { busy: false, note: browserGuest ? `Your browser is saving ${file}.` : `Saved ${file} to Downloads.`, failed: false });
  } catch (e) {
    const err = e as Partial<UiError> | null;
    lost.copies.set(p.project, { busy: false, note: err?.kind === "account" && err.message ? err.message : "Couldn't save a copy. Try again.", failed: true });
  }
  render();
}

export function lostProjects(lost: Lost, busy: boolean): HTMLElement | null {
  if (lost.failed) {
    return h("div", { class: "lost-projects" },
      h("p", { class: "error", role: "alert" }, "Yoke couldn't check which of your projects this would erase, so your account can't be deleted yet. ", button("Check again", () => void readLost(lost), "link lost-check")));
  }
  if (!lost.projects) return h("p", { class: "help", role: "status" }, "Checking which of your projects this would erase…");
  if (!lost.projects.length) return null;
  return h("div", { class: "lost-projects" },
    h("p", { class: "help" }, `You made ${lost.projects.length === 1 ? "this project" : "these projects"} on Yoke's server. Deleting your account erases ${lost.projects.length === 1 ? "its" : "their"} tasks, comments and chat there for everyone. Save a copy first if anyone may need one.`),
    h("ul", {}, ...lost.projects.map((p) => {
      const copy = lost.copies.get(p.project);
      const keep = button(copy?.busy ? "Saving…" : "Save a copy", () => void save(lost, p), "btn lost-copy");
      keep.disabled = busy || !!copy?.busy;
      keep.setAttribute("aria-label", `Save a copy of ${projectName(p)}`);
      return h("li", {},
        h("span", { class: "lost-name" }, h("strong", {}, projectName(p)), h("span", {}, loses(p))),
        keep,
        copy?.note ? h("p", { class: copy.failed ? "error" : "note", role: copy.failed ? "alert" : "status" }, copy.note) : null);
    })));
}
