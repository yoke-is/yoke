// What a thread is called, over its panel, and the box the host renames it in. The box stays while
// the panel redraws around it.
import { Pencil } from "lucide";
import { render } from "../app";
import { chat } from "../chat";
import { button, h, mount } from "../dom";
import { HOST_ONLY, hostOnlyIds } from "../imessageLogic";
import type { Project, UiError } from "../logic";
import { THREAD_NAME_MAX } from "../threadLogic";
import { renameThread } from "./channelsPanel";
import { threadTitle } from "./chatView";
import { iconButton } from "./icons";

export interface ThreadName {
  el: HTMLElement;
  show: (p: Project) => void;
}

export function threadName(project: string, root: string): ThreadName {
  const words = h("h3");
  const note = h("div", { class: "thread-name-note", role: "status" });
  const pencil = iconButton(Pencil, "Rename thread", () => edit(), "thread-rename");
  const row = h("div", { class: "thread-name" }, words, pencil);
  const el = h("div", { class: "thread-name-slot" }, row, note);
  const say = (...what: (Node | string)[]) => mount(note, what.map((x) => (typeof x === "string" ? document.createTextNode(x) : x)));

  /** Names it `name`; why it couldn't, else null. */
  async function rename(name: string, undoing = false): Promise<string | null> {
    try {
      const before = await renameThread(project, root, name, undoing);
      if (undoing || before === name) say();
      else say("Renamed. ", button("Undo", () => void rename(before, true), "link"));
    } catch (e) {
      const why = (e as UiError | null)?.message ?? "Couldn't rename the thread.";
      say(why);
      return why;
    } finally {
      render();
    }
    return null;
  }

  function edit() {
    const shown = words.textContent ?? "";
    const input = h("input", { value: shown, "aria-label": "Thread name", maxlength: String(THREAD_NAME_MAX), placeholder: "As its answers name it" });
    input.toggleAttribute(HOST_ONLY, words.hasAttribute(HOST_ONLY));
    let open = true;
    const back = (focus: boolean) => {
      open = false;
      input.replaceWith(words);
      pencil.hidden = !may;
      if (focus) pencil.focus();
    };
    const save = async (focus: boolean) => {
      if (!open) return;
      const name = input.value.trim();
      if (name === shown) return back(focus);
      open = false;
      input.disabled = true;
      const why = await rename(name);
      input.disabled = false;
      if (!why) return back(focus);
      // What was typed stays, to change and try again.
      open = true;
      if (focus) input.focus();
    };
    input.addEventListener("keydown", (e) => {
      if (e.isComposing || (e.key !== "Enter" && e.key !== "Escape")) return;
      // Claimed here, so Escape leaves the box and not the thread.
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Enter") void save(true);
      else back(true);
    });
    input.addEventListener("blur", () => void save(false));
    say();
    words.replaceWith(input);
    pencil.hidden = true;
    input.focus();
    input.select();
  }

  let may = false;
  return {
    el,
    show(p) {
      const title = threadTitle(p, root);
      may = title.may;
      if (words.textContent !== title.name) words.textContent = title.name;
      words.toggleAttribute(HOST_ONLY, hostOnlyIds(chat.threads.get(p.id) ?? []).has(root));
      pencil.hidden = !may || !!row.querySelector("input");
    },
  };
}
