import { browserGuest } from "../platform";
import { call } from "../app";
import { button, h } from "../dom";
import type { Project, UiError } from "../logic";

type Destination = {
  team_id: string;
  team: string;
  key: string;
  project_id: string | null;
  project: string | null;
};

export function linearForm(p: Project, changed: (tracker: "beads" | "linear") => void) {
  const status = h("p", { class: "hire-status", role: "status" });
  const form = h("form", { class: "linear-form", autocomplete: "off" });
  const key = h("input", { type: "password", spellcheck: "false", autocomplete: "off", "aria-label": "Linear personal API key" });
  const destinations = h("select", { "aria-label": "Linear project or team" });
  const picker = h("label", {}, "Linear project or team", destinations);
  const submit = h("button", { type: "submit", class: "btn primary" });
  const connected = p.task_tracker === "linear";
  let options: Destination[] = [];
  let busy = false;
  function update() {
    picker.hidden = options.length === 0;
    key.disabled = destinations.disabled = busy;
    submit.disabled = busy || (!connected && (!key.value.trim() || (!picker.hidden && !destinations.value)));
    submit.textContent = connected ? "Switch back to Beads" : picker.hidden ? "Load teams and projects" : "Connect Linear";
  }
  function problem(e: unknown) {
    status.textContent = (e as UiError)?.message || "Couldn’t connect to Linear. Try again.";
  }
  if (connected) {
    form.append(h("p", { class: "help" }, "This Board uses Linear. Switching back removes the saved Linear key for this project and reopens its local tasks. Issues in Linear stay where they are."));
  } else {
    const help = browserGuest ? null : button("How to get a key", () => void call("open_url", { url: "https://linear.app/docs/api-and-webhooks" }).catch(problem), "link");
    form.append(
      h("p", { class: "help" }, "Choose which Linear issues everyone on this Board can see. Edits go to Linear. Your Beads tasks stay in place and you can switch back."),
      h("label", {}, "Linear personal API key", key),
      h("p", { class: "help" }, "Yoke saves this key in macOS Keychain when you connect. ", help),
      picker,
    );
  }
  form.append(h("div", { class: "row" }, submit), status);
  key.addEventListener("input", () => {
    status.textContent = "";
    options = [];
    destinations.replaceChildren();
    update();
  });
  destinations.addEventListener("change", update);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (submit.disabled || busy) return;
    const load = !connected && picker.hidden;
    busy = true;
    update();
    status.textContent = load ? "Loading teams and projects…" : "Switching trackers…";
    try {
      if (load) {
        options = await call<Destination[]>("linear_destinations", { id: p.id, key: key.value.trim() });
        destinations.replaceChildren(h("option", { value: "" }, "Choose a project or team…"));
        const matches = options.filter(d => d.project?.toLowerCase() === p.name.trim().toLowerCase());
        for (const [i, d] of options.entries()) {
          const team = `${d.team} (${d.key})`;
          const label = d.project ? `${d.project} · ${team}` : `Entire team · ${team}`;
          const option = h("option", { value: String(i) }, label);
          destinations.append(option);
        }
        // Set the value after inserting every option. Never fall back to a whole team.
        destinations.value = matches.length === 1 ? String(options.indexOf(matches[0])) : "";
        status.textContent = options.length ? "" : "This key can’t see any teams.";
      } else {
        const selection = connected ? null : { key: key.value.trim(), destination: options[Number(destinations.value)] };
        const tracker = await call<"beads" | "linear">("change_task_tracker", { id: p.id, selection });
        key.value = "";
        changed(tracker);
      }
    } catch (e) {
      problem(e);
    } finally {
      busy = false;
      update();
    }
  });
  update();
  return form;
}
