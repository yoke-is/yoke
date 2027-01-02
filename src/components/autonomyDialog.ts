// An agent's own autonomy, from its ⋯ menu or its live view: its level, and whose requests go
// ahead without the owner's Approve. The core decides and logs every change (`agent_autonomy.rs`).
import { used } from "../called";
import { call, refreshProject, showNotice } from "../app";
import { button, h } from "../dom";
import { holdsUnsaved } from "./dismiss";
import { slideTo } from "../autonomyLogic";
import type { Project, UiError } from "../logic";
import type { Member } from "../room";
import { spelled } from "../spelledName";
import { LEVELS, levelName, needsResponsible, requestsLine, settingFor, type AutonomyPerson, type AutonomyView, type Level } from "../agentAutonomyLogic";

const message = (e: unknown) => (e && typeof e === "object" && "message" in e ? String((e as UiError).message) : String(e));

export function autonomyForm(p: Project, cook: string, shown: string): HTMLElement {
  const lead = h("p", { class: "help" }, "Loading…");
  const level = h("input", { type: "range", class: "autonomy-slider", name: "level", min: "0", max: String(LEVELS.length - 1), step: "1", "aria-label": `Autonomy for ${shown}`, disabled: "" });
  const levelTitle = h("strong", { class: "autonomy-level" });
  const follow = h("input", { type: "checkbox", name: "follow", disabled: "" });
  const followText = h("span", {}, "Follow Settings");
  const responsible = h("input", { type: "checkbox", name: "responsible" });
  const yoloNote = h("label", { class: "yolo-note", hidden: "" }, responsible, ` I stay responsible for what ${shown} runs at YOLO, including other people's requests. I can turn YOLO off at any time.`);
  const people = h("ul", { class: "autonomy-people", "aria-label": "Requests that go ahead" });
  const pick = h("select", { name: "person", "aria-label": "Let someone's requests through" });
  const letThrough = button("Let through", () => {
    const m = members.find((x) => x.id === pick.value);
    if (!m || approves.some((a) => a.id === m.id)) return;
    approves = [...approves, { id: m.id, name: m.name }];
    draw();
  }, "btn");
  const adding = h("div", { class: "row" }, pick, letThrough);
  const none = h("p", { class: "help" }, "No one else is in this project yet. Once people join, you can let one person's requests through here.");
  const save = h("button", { type: "submit", class: "btn primary" }, "Save");
  const undo = button("Undo last change", () => void act(() => call<AutonomyView>("agent_autonomy_undo", { id: p.id, cook, expect: view!.version }), "Undone."), "btn");
  const out = h("p", { class: "hire-status", role: "status" });
  let view: AutonomyView | null = null;
  let approves: AutonomyPerson[] = [];
  let members: Member[] = [];

  const choice = (): Level | "" => (follow.checked ? "" : LEVELS[Number(level.value)].key);
  const place = (l: Level) => slideTo(level, LEVELS.findIndex((x) => x.key === l));
  const draw = () => {
    if (!view) return;
    const { name } = LEVELS[Number(level.value)];
    levelTitle.textContent = name;
    level.setAttribute("aria-valuetext", name);
    yoloNote.hidden = !needsResponsible(view, choice());
    // What is saved now, not the unsaved pick.
    lead.textContent = requestsLine(view.level, shown, view.approves.map((a) => ({ ...a, name: spelled(a.name) })));
    people.replaceChildren(...approves.map((a) => h("li", {}, spelled(a.name), " ", button("Remove", () => {
      approves = approves.filter((x) => x.id !== a.id);
      draw();
    }, "btn link"))));
    const open = members.filter((m) => m.admitted && !approves.some((a) => a.id === m.id));
    pick.replaceChildren(...open.map((m) => h("option", { value: m.id }, spelled(m.name))));
    adding.hidden = !open.length;
    none.hidden = !!open.length || !!approves.length;
    undo.disabled = !view.version;
    save.disabled = false;
  };
  const show = (v: AutonomyView) => {
    view = v;
    approves = [...v.approves];
    followText.textContent = `Follow Settings (${levelName(v.follows)})`;
    follow.checked = !v.chosen;
    place(v.level);
    level.disabled = follow.disabled = false;
    responsible.checked = false;
    draw();
  };
  const act = async (run: () => Promise<AutonomyView>, done: string) => {
    save.disabled = undo.disabled = true;
    try {
      const holds = () => JSON.stringify([view?.chosen, view?.approves]);
      const before = holds();
      show(await run());
      if (holds() !== before) used("autonomy_changed");
      out.textContent = done;
      showNotice(`${shown}: ${done}`);
    } catch (e) {
      out.textContent = message(e);
      // Changed since it was read: show what is saved now, so the next Save or Undo starts from
      // it. Any other refusal keeps the pick, so the owner can fix it (tick for YOLO, say).
      if ((e as UiError)?.kind === "refused") {
        try {
          return show(await call<AutonomyView>("agent_autonomy", { id: p.id, cook }));
        } catch {
          // The message above stands; the form stays as it was.
        }
      }
      draw();
    } finally {
      // The live view's header shows the level from the project's status, which a refused save
      // may also have found changed.
      void refreshProject(p.id);
    }
  };
  // Moving the slider gives the agent a level of its own.
  level.addEventListener("input", () => { slideTo(level, Number(level.value)); follow.checked = false; draw(); });
  follow.addEventListener("change", () => { if (follow.checked && view) place(view.follows); draw(); });
  save.disabled = undo.disabled = true;
  const form = h(
    "form",
    { class: "hire autonomy-form" },
    lead,
    h("div", {}, levelTitle, level, h("div", { class: "autonomy-levels", "aria-hidden": "true" }, ...LEVELS.map((l) => h("span", {}, l.name)))),
    h("label", { class: "follow-settings" }, follow, followText),
    yoloNote,
    h("h3", {}, "Requests that go ahead at any level"),
    people,
    adding,
    none,
    h("div", { class: "actions" }, undo, save),
    out,
  );
  form.addEventListener("submit", (ev) => {
    ev.preventDefault();
    if (!view) return;
    const want = settingFor(choice(), approves);
    void act(() => call<AutonomyView>("agent_autonomy_set", { id: p.id, cook, setting: want, responsible: responsible.checked, expect: view!.version }), "Saved.");
  });
  void (async () => {
    try {
      const [v, room] = await Promise.all([
        call<AutonomyView>("agent_autonomy", { id: p.id, cook }),
        call<{ members?: Member[] } | null>("room_view", { id: p.id }).catch(() => null),
      ]);
      members = Array.isArray(room?.members) ? room.members : [];
      show(v);
    } catch (e) {
      lead.textContent = `Couldn't load ${shown}'s autonomy: ${message(e)}`;
    }
  })();
  const ids = (list: AutonomyPerson[]) => list.map((a) => a.id).join();
  return holdsUnsaved(form, () => !!view && (choice() !== (view.chosen ?? "") || ids(approves) !== ids(view.approves)));
}
