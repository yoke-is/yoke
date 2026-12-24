import { h } from "./dom";
import type { Project } from "./logic";
import type { Call } from "./settings";
import { LIMITS, limitToSave, savedLine, type LimitKey, type RequestCapView } from "./requestCapLogic";

const reason = (e: unknown) => (e && typeof e === "object" && "message" in e ? String((e as { message: unknown }).message) : String(e));

/** Settings, under Autonomy: how many requests each of a project's agents on the host's own
 * Claude or Codex sign-in, or run by Hermes, takes a day from people with each role. Each change saves at once, with Undo. `refresh`
 * follows the host's projects as Settings draws, and reads again what couldn't be read. */
export function requestLimits(call: Call, projects: () => Project[]): { element: HTMLElement; refresh: () => void } {
  const pick = h("select", { class: "request-cap-project", "aria-label": "Project these request limits are for" });
  const pickField = h("label", { class: "field" }, "Project", pick);
  const boxes = LIMITS.map(({ key, name, who }) => {
    const input = h("input", { type: "text", inputmode: "numeric", placeholder: "No limit", name: `request-cap-${key}`, "aria-label": `Requests from ${who} per agent per day` });
    input.addEventListener("change", () => change(key, who, input));
    return { key, input, field: h("label", { class: "field" }, name, input), drawn: "" };
  });
  const note = h("p", { class: "help", role: "status" });
  const undo = h("button", { type: "button", class: "request-cap-undo link" }, "Undo");
  const element = h("div", { class: "request-cap", role: "group", "aria-label": "Requests from others per agent per day" },
    h("h3", {}, "Requests from others per agent per day"),
    pickField, h("div", { class: "request-cap-rows" }, ...boxes.map((b) => b.field)), note, undo,
    h("p", { class: "help" }, "Counts requests to your agents on your own Claude or Codex sign-in, or run by Hermes. Past a limit, a request waits until the next day or until you change the limit. A Viewer's request you approve counts with Collaborators'."));

  let shown: RequestCapView | null = null;
  let project = "";
  let names = "";
  let reading = false;
  // One at a time, so a second box changed while the first saves builds on what was saved.
  let queue = Promise.resolve();

  const draw = (view: RequestCapView | null) => {
    shown = view;
    undo.hidden = !view?.can_undo;
    for (const b of boxes) {
      const saved = view?.limit[b.key];
      const value = saved == null ? "" : String(saved);
      // A number still being typed stays.
      if (b.input !== document.activeElement || b.input.value === b.drawn) b.input.value = value;
      b.drawn = value;
      b.input.disabled = !view;
      b.field.hidden = b.key === "per_day" && saved == null;
    }
  };
  const read = async (id: string, said: string) => {
    reading = true;
    let view: RequestCapView | null = null;
    try {
      view = await call<RequestCapView>("request_cap", { project: id });
    } catch (e) {
      said = `${said} Couldn't read these limits: ${reason(e)}`.trim();
    }
    if (id !== project) return;
    reading = false;
    draw(view);
    note.textContent = said;
  };
  const save = (command: string, args: (now: RequestCapView) => Record<string, unknown>, done: string, input?: HTMLInputElement) => {
    const id = project;
    const sent = input?.value;
    // Return saves with the box still focused: what was sent isn't being typed any more.
    const settle = () => {
      const box = boxes.find((b) => b.input === input);
      if (box && box.input.value === sent) box.input.value = box.drawn;
    };
    queue = queue.then(async () => {
      // Another project was picked while this waited: `shown` isn't this one's any more.
      if (!shown || id !== project) return;
      try {
        const view = await call<RequestCapView>(command, { project: id, ...args(shown) });
        if (id !== project) return;
        settle();
        draw(view);
        note.textContent = done;
      } catch (e) {
        if (id !== project) return;
        settle();
        // What is saved may not be what is shown.
        await read(id, reason(e));
      }
    });
  };
  const change = (key: LimitKey, who: string, input: HTMLInputElement) => {
    const to = limitToSave(input.value);
    if ("error" in to) {
      note.textContent = to.error;
      return;
    }
    save("request_cap_set", (now) => ({ limit: { ...now.limit, [key]: to.value }, expect: now.changes }), savedLine(who, to.value), input);
  };
  undo.addEventListener("click", () => save("request_cap_undo", (now) => ({ expect: now.changes }), "Undone."));
  const open = (id: string) => {
    project = id;
    draw(null);
    note.textContent = "";
    void read(id, "");
  };
  pick.addEventListener("change", () => open(pick.value));

  const refresh = () => {
    const all = projects();
    element.hidden = all.length === 0;
    pickField.hidden = all.length < 2;
    const now = JSON.stringify(all.map((p) => [p.id, p.name]));
    if (now !== names) {
      names = now;
      pick.replaceChildren(...all.map((p) => h("option", { value: p.id }, p.name)));
    }
    const id = all.some((p) => p.id === project) ? project : all[0]?.id ?? "";
    pick.value = id;
    if (id && (id !== project || (!shown && !reading))) open(id);
  };
  draw(null);
  refresh();
  return { element, refresh };
}
