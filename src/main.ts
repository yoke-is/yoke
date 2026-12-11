import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { boardView, stopBoard } from "./board";
import { closeSettings, settingsView } from "./settings";
import {
  agentLine,
  isRemote,
  isUnreachable,
  kitchenLabel,
  orderAgents,
  toUiError,
  validateNewProject,
  type KitchenStatus,
  type Project,
  type UiError,
} from "./logic";

interface KitchenInfo {
  id: string;
  name: string;
  cwd: string | null;
  running: boolean;
}

type Mode =
  | { kind: "view" }
  | { kind: "add" }
  | { kind: "rename"; id: string }
  | { kind: "confirm-remove"; id: string }
  | { kind: "settings" };

const state = {
  projects: [] as Project[],
  selected: null as string | null,
  mode: { kind: "view" } as Mode,
  view: "chat" as "chat" | "board",
  loadError: null as UiError | null,
  status: new Map<string, KitchenStatus | UiError | "loading">(),
  beads: new Map<string, boolean | UiError>(),
};

const app = document.getElementById("app")!;
let notice: string | null = null;

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string> = {},
  ...children: (Node | string | null | false)[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  for (const c of children) if (c) el.append(c);
  return el;
}

function button(label: string, onClick: () => void, cls = ""): HTMLButtonElement {
  const b = h("button", { type: "button", class: cls }, label);
  b.addEventListener("click", onClick);
  return b;
}

async function call<T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
  try {
    return await invoke<T>(cmd, args);
  } catch (e) {
    throw toUiError(e);
  }
}

async function loadProjects() {
  try {
    state.projects = await call<Project[]>("list_projects");
    state.loadError = null;
    if (!state.projects.some((p) => p.id === state.selected)) state.selected = state.projects[0]?.id ?? null;
  } catch (e) {
    state.loadError = e as UiError;
  }
  render();
  if (state.selected) refreshProject(state.selected);
}

// Latest refresh per project; an older one that finishes late is dropped.
const refreshSeq = new Map<string, number>();

async function refreshProject(id: string) {
  const seq = (refreshSeq.get(id) ?? 0) + 1;
  refreshSeq.set(id, seq);
  if (!state.status.has(id)) state.status.set(id, "loading");
  render();
  const [st, beads] = await Promise.allSettled([
    call<KitchenStatus>("kitchen_status", { id }),
    call<boolean>("has_beads", { id }),
  ]);
  if (refreshSeq.get(id) !== seq) return;
  state.status.set(id, st.status === "fulfilled" ? st.value : (st.reason as UiError));
  state.beads.set(id, beads.status === "fulfilled" ? beads.value : (beads.reason as UiError));
  // Discovery may have filled in a remote project's kitchen and folder.
  try {
    state.projects = await call<Project[]>("list_projects");
  } catch {
    /* keep what we have */
  }
  render();
}

function select(id: string) {
  state.selected = id;
  state.mode = { kind: "view" };
  notice = null;
  render();
  refreshProject(id);
}

// The open add or rename form is built once and reused, so a background
// refresh that re-renders never wipes what the user is typing.
let openForm: { key: string; el: HTMLElement } | null = null;

function cachedForm(key: string, build: () => HTMLElement): HTMLElement {
  if (openForm?.key !== key) openForm = { key, el: build() };
  return openForm.el;
}

function render() {
  if (state.mode.kind === "view") openForm = null;
  if (state.mode.kind !== "settings") closeSettings();
  const focused = document.activeElement;
  app.replaceChildren(h("div", { class: "shell" }, sidebar(), main(), agentsPanel()));
  if (focused instanceof HTMLElement && focused.isConnected && focused !== document.activeElement) focused.focus();
}

function sidebar(): HTMLElement {
  const list = h("ul", { class: "projects" });
  for (const p of state.projects) {
    const li = h("li", { class: p.id === state.selected ? "active" : "" });
    if (state.mode.kind === "rename" && state.mode.id === p.id) {
      li.append(cachedForm(`rename:${p.id}`, () => renameForm(p)));
    } else {
      const name = button(p.name, () => select(p.id), "project");
      name.title = kitchenLabel(p);
      li.append(name);
    }
    list.append(li);
  }
  return h(
    "nav",
    { class: "sidebar" },
    h("div", { class: "brand" }, logo(), h("span", {}, "Yoke")),
    h("div", { class: "section" }, "Projects"),
    state.loadError ? h("p", { class: "error" }, state.loadError.message) : null,
    list,
    button("+ Add project", () => {
      state.mode = { kind: "add" };
      render();
    }, "add"),
    button("Settings", () => {
      state.mode = { kind: "settings" };
      render();
    }, "add settings-link"),
  );
}

function logo(): SVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 32 32");
  svg.setAttribute("aria-hidden", "true");
  svg.innerHTML =
    '<path d="M3 6 C9 6 12 14 18 14 M3 16 H18 M3 26 C9 26 12 18 18 18" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round"/>' +
    '<path d="M18.5 16 H26.5" stroke="#FFB200" stroke-width="8" stroke-linecap="round"/>';
  return svg;
}

function renameForm(p: Project): HTMLElement {
  const input = h("input", { value: p.name, "aria-label": "Project name" });
  const form = h("form", { class: "rename" }, input);
  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const name = input.value.trim();
    if (!name) return;
    try {
      await call("rename_project", { id: p.id, name });
    } catch (e) {
      alertInline((e as UiError).message);
    }
    state.mode = { kind: "view" };
    loadProjects();
  });
  input.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") {
      state.mode = { kind: "view" };
      render();
    }
  });
  queueMicrotask(() => input.select());
  return form;
}

function alertInline(msg: string) {
  notice = msg;
  render();
}

function main(): HTMLElement {
  const p = state.projects.find((x) => x.id === state.selected);
  if (state.mode.kind !== "view" || state.view !== "board" || !p) stopBoard();
  if (state.mode.kind === "settings") {
    return h("main", { class: "main" }, settingsView(call, () => {
      state.mode = { kind: "view" };
      render();
    }));
  }
  if (state.mode.kind === "add") return h("main", { class: "main" }, cachedForm("add", addForm));
  if (!p) {
    return h("main", { class: "main empty" }, h("p", {}, "No projects yet. Add one to start."));
  }
  const toggle = viewToggle();
  if (state.mode.kind === "view" && state.view === "board") {
    return h("main", { class: "main main-board" }, h("header", { class: "project-head" }, h("h1", {}, p.name), toggle), boardView(p, call));
  }
  const beads = state.beads.get(p.id);
  const st = state.status.get(p.id);
  const unreachable = st && typeof st === "object" && "kind" in st && isUnreachable(st);
  return h(
    "main",
    { class: "main" },
    notice ? h("p", { class: "notice" }, notice) : null,
    h(
      "header",
      { class: "project-head" },
      h("h1", {}, p.name),
      toggle,
      h(
        "div",
        { class: "actions" },
        button("Rename", () => {
          state.mode = { kind: "rename", id: p.id };
          notice = null;
          render();
        }),
        ...(state.mode.kind === "confirm-remove" && state.mode.id === p.id
          ? [
              h("span", { class: "confirm" }, "Forget this project? Its folder stays."),
              button("Forget", () => removeProject(p), "danger"),
              button("Cancel", () => {
                state.mode = { kind: "view" };
                render();
              }),
            ]
          : [
              button("Remove", () => {
                state.mode = { kind: "confirm-remove", id: p.id };
                notice = null;
                render();
              }, "danger"),
            ]),
      ),
    ),
    h(
      "dl",
      { class: "facts" },
      h("dt", {}, "Chief of staff"),
      h("dd", {}, `sous of ${kitchenLabel(p)}`),
      h("dt", {}, "Folder"),
      h("dd", {}, p.folder || "not known yet"),
      h("dt", {}, "Beads"),
      h("dd", {}, beadsCell(p, beads)),
    ),
    unreachable
      ? h(
          "div",
          { class: "cant-reach" },
          h("strong", {}, `Can't reach ${p.kitchen.host}.`),
          h("p", {}, (st as UiError).message),
          button("Try again", () => refreshProject(p.id)),
        )
      : null,
  );
}

function viewToggle(): HTMLElement {
  const seg = (v: "chat" | "board", label: string) => {
    const b = button(label, () => {
      state.view = v;
      if (state.mode.kind !== "view") state.mode = { kind: "view" };
      render();
    });
    b.setAttribute("aria-pressed", String(state.view === v));
    return b;
  };
  return h("div", { class: "view-toggle", role: "group", "aria-label": "View" }, seg("chat", "Chat"), seg("board", "Board"));
}

function beadsCell(p: Project, beads: boolean | UiError | undefined): Node | string {
  if (beads === undefined) return "checking…";
  if (beads === true) return "set up";
  if (beads === false) {
    if (!p.folder) return "no folder yet";
    return h(
      "span",
      {},
      "not set up · ",
      button("Run bd init", async () => {
        try {
          await call("bd_init", { id: p.id });
        } catch (e) {
          alertInline((e as UiError).message);
        }
        refreshProject(p.id);
      }, "link"),
    );
  }
  return `can't check: ${beads.message}`;
}

async function removeProject(p: Project) {
  // Forget only: the folder and its files are never touched.
  try {
    await call("remove_project", { id: p.id });
  } catch (e) {
    alertInline((e as UiError).message);
    return;
  }
  state.mode = { kind: "view" };
  notice = `Removed “${p.name}” from Yoke. Its folder is untouched.`;
  state.status.delete(p.id);
  loadProjects();
}

function addForm(): HTMLElement {
  const name = h("input", { name: "name", placeholder: "Project name" });
  const folder = h("input", { name: "folder", placeholder: "/path/to/project" });
  const host = h("input", { name: "host", value: "local", placeholder: "local or ssh host" });
  const kitchen = h("select", { name: "kitchen" });
  const kitchenText = h("input", { name: "kitchenText", placeholder: "kitchen name (blank = discover)" });
  const errors = h("ul", { class: "errors" });
  const kitchenRow = h("label", {}, "Kitchen", kitchen, kitchenText);

  const pick = button("Choose…", async () => {
    const dir = await open({ directory: true, multiple: false });
    if (typeof dir === "string") {
      folder.value = dir;
      if (!name.value) name.value = dir.split("/").filter(Boolean).pop() ?? "";
    }
  });

  const refreshKitchenField = async () => {
    const remote = isRemote(host.value);
    kitchen.hidden = remote;
    kitchenText.hidden = !remote;
    pick.disabled = remote;
    if (remote) return;
    kitchen.replaceChildren(h("option", { value: "" }, "loading kitchens…"));
    try {
      const ks = await call<KitchenInfo[]>("list_kitchens", { host: "local" });
      kitchen.replaceChildren(
        h("option", { value: "" }, ks.length ? "Choose a kitchen" : "No kitchens on this Mac"),
        ...ks.map((k) => h("option", { value: k.name }, `${k.name}${k.running ? "" : " (not running)"}`)),
      );
    } catch (e) {
      kitchen.replaceChildren(h("option", { value: "" }, `can't list kitchens: ${(e as UiError).message}`));
    }
  };
  host.addEventListener("change", refreshKitchenField);
  queueMicrotask(refreshKitchenField);

  const form = h(
    "form",
    { class: "add-form" },
    h("h1", {}, "Add a project"),
    h("label", {}, "Name", name),
    h("label", {}, "Host", host),
    h("label", {}, "Folder", h("span", { class: "row" }, folder, pick)),
    kitchenRow,
    errors,
    h(
      "div",
      { class: "actions" },
      h("button", { type: "submit", class: "primary" }, "Add project"),
      button("Cancel", () => {
        state.mode = { kind: "view" };
        render();
      }),
    ),
  );
  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const f = {
      name: name.value,
      folder: folder.value,
      host: host.value.trim() || "local",
      kitchen: isRemote(host.value) ? kitchenText.value : kitchen.value,
    };
    const errs = validateNewProject(f);
    errors.replaceChildren(...errs.map((e) => h("li", {}, e)));
    if (errs.length) return;
    try {
      const p = await call<Project>("add_project", f);
      state.mode = { kind: "view" };
      state.selected = p.id;
      notice = null;
      loadProjects();
    } catch (e) {
      errors.replaceChildren(h("li", {}, (e as UiError).message));
    }
  });
  return form;
}

function agentsPanel(): HTMLElement {
  const p = state.projects.find((x) => x.id === state.selected);
  const st = p ? state.status.get(p.id) : undefined;
  let body: Node;
  if (!p || st === undefined) body = h("p", { class: "muted" }, "—");
  else if (st === "loading") body = h("p", { class: "muted" }, "checking…");
  else if ("kind" in st) body = h("p", { class: "muted" }, isUnreachable(st) ? `Can't reach ${p.kitchen.host}.` : st.message);
  else {
    const ul = h("ul", { class: "agents" });
    for (const a of orderAgents(st.agents)) ul.append(h("li", { class: a.state }, h("span", { class: "dot" }), agentLine(a)));
    body = ul;
  }
  return h("aside", { class: "panel" }, h("div", { class: "section" }, "Agents"), body);
}

window.addEventListener("focus", () => {
  if (state.selected && state.mode.kind === "view") refreshProject(state.selected);
});

loadProjects();
