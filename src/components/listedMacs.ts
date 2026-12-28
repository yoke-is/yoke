// Settings' list of the person's Macs that Yoke has no connection to, so the people in their
// projects see those too: each by name, with what it does. Kept on this Mac (`member_macs.rs`).
import { button, h } from "../dom";
import { settingsHelp } from "../settingsDetails";
import { roleWords } from "../memberMacsLogic";

type Call = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

interface Listed {
  name: string;
  role?: string;
}

export function listedMacsSection(call: Call): HTMLElement {
  const list = h("ul", { class: "listed-macs" });
  const failure = h("p", { class: "error", role: "alert" });
  failure.hidden = true;
  const name = h("input", { type: "text", maxlength: "60", "aria-label": "Mac's name", placeholder: "For example: Studio Mac mini", spellcheck: "false" });
  const ci = h("input", { type: "checkbox" });
  let busy = false;

  const say = (e: unknown, failed: string) => {
    failure.textContent = (e as { message?: string } | null)?.message || failed;
    failure.hidden = false;
  };
  const draw = (macs: Listed[]) => {
    list.replaceChildren(
      ...macs.map((m) => {
        const remove = button("Remove", () => void act("mac_unlist", { name: m.name }), "btn");
        remove.setAttribute("aria-label", `Remove ${m.name}`);
        const says = roleWords(m.role);
        return h("li", {}, h("strong", {}, m.name), says ? h("span", { class: "mac-role", title: says.title }, says.label) : null, remove);
      }),
    );
    list.hidden = !macs.length;
  };
  const act = async (cmd: "mac_list" | "mac_unlist", args: Record<string, unknown>): Promise<boolean> => {
    if (busy) return false;
    busy = true;
    failure.hidden = true;
    try {
      draw(await call<Listed[]>(cmd, args));
      return true;
    } catch (e) {
      say(e, "Yoke couldn't save your list of Macs. Try again.");
      return false;
    } finally {
      busy = false;
    }
  };
  const form = h(
    "form",
    { class: "row" },
    name,
    h("label", { class: "check" }, ci, "It runs CI"),
    h("button", { type: "submit", class: "btn" }, "List this Mac"),
  );
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const [typed, role] = [name.value, ci.checked ? "ci" : null];
    void act("mac_list", { name: typed, role }).then((ok) => {
      // Words typed while it was saved stay.
      if (!ok || name.value !== typed) return;
      name.value = "";
      ci.checked = false;
    });
  });
  list.hidden = true;
  call<Listed[]>("macs_listed").then((macs) => {
    if (Array.isArray(macs)) draw(macs);
  }, (e) => say(e, "Yoke couldn't read your list of Macs."));
  return h(
    "div",
    { class: "listed-macs-section" },
    h("h3", {}, "Macs your projects see"),
    h("p", { class: "help" }, "Everyone in a project you share sees your Macs in its agents list. List one Yoke isn't connected to here."),
    settingsHelp("Of each Mac they see its name, how many of its agents are working or idle, and whether it runs CI, never its address or what its agents work on. Type the name of a Mac Yoke already lists to say that it runs CI."),
    list,
    form,
    failure,
  );
}
