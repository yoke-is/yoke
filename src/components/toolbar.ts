import { availabilityControl } from "./availability";
import { lastBuildView, selectedProject, setMode, setView, state } from "../app";
import { controlContext, withContext } from "../context";
import { button, focusKeyed, h } from "../dom";
import { chat } from "../chat";
import { conciergeName, kindOf } from "../agentLogic";
import { kitchenLabel, type Project } from "../logic";
import { openDialog } from "./dialogs";
import { icon, type Icon } from "./icons";
import { kindIcon } from "./kindIcon";
import { markColor } from "./agentColor";
import { needsYouTasks } from "./needsYouTasks";
import { needsYouCount, needsYouStepper } from "./needsYouStepper";
import { stopButton } from "../stop";
import { withShortcut } from "../shortcuts";
import { BotPlus, Hammer, PackageCheck, UserPlus, Rocket } from "lucide";
import { memberAvatars } from "../room";
import { admittedOwner, guestHere } from "../role";
import { browserGuest } from "../platform";
import { shownPerson } from "./directoryView";

/** A project's Chat, Board, Deploy and Shipped: the Concierge's mark + project, the Build | Deploy |
 *  Shipped tabs, and the host's Invite people and Add agent. Every other page has a breadcrumb bar.
 *  The Yoke logo stays in the sidebar; Chat | Board is in `buildBar`. */
export function toolbar(): HTMLElement {
  const p = selectedProject();
  const owner = !!admittedOwner(p?.id);
  const availability = () => availabilityControl(owner);
  const page = pageName();
  if (page) return crumbBar(page, availability());
  if (!p) return h("header", { class: "app-bar" }, h("h1", {}, "Yoke"), h("span", { class: "spacer" }), availabilityControl());

  const guest = guestHere();
  const toggle = h("div", { class: "modes view-toggle", role: "group", "aria-label": "View" });
  const tab = (glyph: Icon, word: string, says: string, pressed: boolean, go: () => void, key?: string) => {
    // Each tab names itself: an icon alone is easy to miss.
    const b = button([icon(glyph), h("span", { class: "view-word" }, word)], go, "");
    b.setAttribute("aria-label", word);
    b.setAttribute("title", word);
    b.setAttribute("aria-pressed", String(pressed));
    if (key) withShortcut(b, key);
    return withContext(b, controlContext(says, p));
  };
  toggle.append(tab(Hammer, "Build", "Show Chat or Board", buildView() !== null, () => setView(lastBuildView())));
  if (!guest || owner) {
    toggle.append(tab(Rocket, "Deploy", "Show how this project ships", state.view === "deploy", () => setView("deploy"), "deploy"));
    toggle.append(tab(PackageCheck, "Shipped", "Show what this project has shipped", state.view === "shipped", () => setView("shipped")));
  }

  const action = (glyph: Icon, label: string, shortcut: string, run: () => void, description: string, unavailable?: string) => {
    const b = focusKeyed(button([icon(glyph), h("span", { class: "bar-word" }, label)], run, "bar-act"), `bar-${shortcut}`);
    b.title = unavailable ?? label;
    b.setAttribute("aria-label", label);
    if (unavailable) {
      b.disabled = true;
      b.setAttribute("aria-description", unavailable);
    } else withShortcut(b, shortcut);
    return withContext(b, controlContext(description, p));
  };

  const bar = h(
    "header",
    { class: owner ? "app-bar joined-owner" : "app-bar" },
    conciergeMark(p),
    h("h1", {}, p.name),
    toggle,
    guest ? null : memberAvatars(p),
    h("span", { class: "meta", ...(guest ? {} : { title: `${conciergeName(p)} · ${kitchenLabel(p)}` }) }, guest ? `The project owner's ${conciergeName(p)}${state.joined ? ` · you're ${state.joined.name}${state.joined.access ? `, ${state.joined.access[0].toUpperCase()}${state.joined.access.slice(1)}` : ""}` : ""}` : conciergeName(p)),
    h("span", { class: "spacer" }),
    availability(),
    !guest || owner ? h("span", { class: "bar-acts" },
      state.relayUp || owner ? action(UserPlus, "Invite people", "invite", () => openDialog("invite", p.id), `Invite someone to ${p.name}'s chat`,
        browserGuest ? "Invite people from Yoke for Mac." : !state.relayUp ? "Yoke is waiting for a connection to sharing." : undefined) : null,
      action(BotPlus, "Add agents", "add-agent", () => openDialog("bots", p.id), "Add agents to this project", guest ? "The project host adds agents in Yoke for Mac." : undefined),
    ) : null,
    browserGuest ? null : withStop(),
  );
  return bar;
}

/** A top-level page shown with a breadcrumb instead of the project's bar: its name, and the project
 *  it shows when it shows one project's people, items or memories. */
function pageName(): { page: string; project: Project | null; person?: string } | null {
  const p = selectedProject() ?? null;
  switch (state.mode.kind) {
    case "settings": return { page: "Settings", project: null };
    case "add": return { page: "Add project", project: null };
    case "inbox": return { page: "Inbox", project: null };
    case "people": {
      const person = shownPerson();
      return person === null ? { page: "People", project: p } : { page: "People", project: p, person };
    }
  }
  if (!p) return null;
  if (state.view === "library") return { page: "Library", project: p };
  if (state.view === "memory" && !guestHere()) return { page: "Memory", project: p };
  return null;
}

/** The bar of a top-level page: "Yoke › Page", or "Yoke › Project › Page" for a page about one
 *  project, whose Yoke goes back to the project's Chat or Board, then Here/Away and the emergency
 *  Stop on the right. */
function crumbBar({ page, project, person }: { page: string; project: Project | null; person?: string }, availability: HTMLElement | null): HTMLElement {
  const home = () => {
    if (state.mode.kind === "view") setView(lastBuildView());
    else setMode({ kind: "view" });
  };
  const back = withContext(button("Yoke", home, "breadcrumb-back"), controlContext(`Return from ${page} to Yoke`));
  const sep = () => h("span", { "aria-hidden": "true" }, " › ");
  return h("header", { class: "app-bar" }, h("nav", { class: "page-breadcrumb", "aria-label": "Breadcrumb" },
    back, sep(), project ? h("span", { class: "breadcrumb-project", title: project.name }, project.name) : null, project ? sep() : null,
    // On a person's page, People goes back to everyone.
    person === undefined ? null : button(page, () => setMode({ kind: "people" }), "breadcrumb-back"), person === undefined ? null : sep(),
    h("span", { role: "heading", "aria-level": "1", "aria-current": "page" }, person ?? page),
  ), h("span", { class: "spacer" }), availability, browserGuest ? null : withStop());
}

/** Chat or Board when Build is open. A guest without Owner tabs falls back to Chat. */
function buildView(): "chat" | "board" | null {
  const { view, selected } = state;
  if (view === "chat" || view === "board") return view;
  if (view === "library") return null;
  if (guestHere() && ((view !== "deploy" && view !== "shipped") || !admittedOwner(selected))) return "chat";
  return null;
}

/** Build's own bar under the app bar: Chat | Board, then Board's counts and the needs-you stepper. */
export function buildBar(p: Project): HTMLElement {
  const view = buildView() ?? "chat";
  const blocked = chat.blocked.get(p.id) ?? 0;
  const needs = needsYouTasks(p.id).length;
  const summary = [needs ? `${needs} task${needs === 1 ? " needs" : "s need"} you` : "", blocked ? `${blocked} blocked` : ""].filter(Boolean).join(", ");
  const tab = (word: string, label: string, says: string, key: "chat" | "board") => {
    const b = button(word, () => setView(key), "");
    b.setAttribute("aria-label", label);
    b.setAttribute("title", label);
    b.setAttribute("aria-pressed", String(view === key));
    return withContext(withShortcut(b, key), controlContext(says, p));
  };
  const board = tab("Board", summary ? `Board, ${summary}` : "Board", `Show this project's task board${summary ? ` (${summary})` : ""}`, "board");
  // Red counts only the tasks a person must act on, as its own button after Board that steps
  // through them; otherwise amber counts tasks waiting on work.
  if (blocked && !needs) board.append(h("span", { class: "badge waiting", "aria-hidden": "true" }, blocked > 99 ? "99+" : String(blocked)));
  const seg = h("div", { class: "sub-seg build-views", role: "group", "aria-label": "Build views" }, tab("Chat", "Chat", `Show the chat with ${conciergeName(p)}`, "chat"), board);
  const count = needs ? needsYouCount(p.id, needs) : null;
  const stepper = needsYouStepper(p.id);
  if (stepper) count?.setAttribute("aria-describedby", "needs-you-position");
  return h("div", { class: "sub-bar build-bar" }, seg, count, stepper);
}

/** Puts Build's bar at the top of a project's Chat or Board; every other main is left as it is. */
export function withBuildBar(main: HTMLElement, p: Project | undefined): HTMLElement {
  if (p && state.mode.kind === "view" && (main.classList.contains("chat") || main.classList.contains("board"))) main.prepend(buildBar(p));
  return main;
}

function withStop(): HTMLElement | null {
  const b = stopButton();
  return b && withShortcut(b, "emergency-stop");
}

/** The Concierge's own agent icon, in the colour of its agents-panel row (its task bead included); a plain gray dot until its status is known. */
function conciergeMark(p: Project): HTMLElement {
  const st = state.status.get(p.id);
  const sous = st && typeof st === "object" && "agents" in st ? st.agents.find((a) => a.role === "sous") : undefined;
  const kind = kindOf(sous?.backend);
  const mark = kind ? kindIcon(kind) : h("span", { class: "kind" });
  const shown = sous ? markColor(p, sous) : null;
  const label = shown ? `${conciergeName(p)}, ${shown.why}` : conciergeName(p);
  mark.setAttribute("role", "img");
  mark.setAttribute("title", label);
  mark.setAttribute("aria-label", label);
  return h("span", { class: `concierge-mark mark-${shown?.color ?? "gray"}` }, mark);
}
