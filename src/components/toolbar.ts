import { availabilityControl } from "./availability";
import { boardFilters } from "../board";
import { lastBuildView, render, selectedProject, setMode, setView, state } from "../app";
import { controlContext, withContext } from "../context";
import { button, focusKeyed, h } from "../dom";
import { chat } from "../chat";
import { conciergeName, kindOf } from "../agentLogic";
import { kitchenLabel, type Project } from "../logic";
import { openDialog } from "./dialogs";
import { icon, iconButton, type Icon } from "./icons";
import { agentsPanelCollapsed, setAgentsPanelCollapsed } from "./panes";
import { kindIcon } from "./kindIcon";
import { markColor } from "./agentColor";
import { needsYouTasks } from "./needsYouTasks";
import { stopButton } from "../stop";
import { withShortcut } from "../shortcuts";
import { BotPlus, Hammer, PackageCheck, PanelRightOpen, UserPlus, Rocket } from "lucide";
import { inviteOffer } from "./inviteOffer";
import { memberAvatars, type Member } from "../room";
import { personPanelOpen, togglePersonPanel } from "./personPanel";
import type { Author } from "../thread";
import { admittedOwner, featuresIn, guestHere, onServer } from "../role";
import { browserGuest } from "../platform";
import { shownPerson } from "./directoryView";

/** A project's Chat, Board, Deploy and Shipped: the Concierge's mark (then "Project › Section" on
 *  Deploy and Shipped), the Build | Deploy | Shipped tabs, and the host's Add agent. Every other
 *  page has a breadcrumb bar; People's also has Invite people, which the sidebar offers too,
 *  beside People.
 *  The Yoke logo stays in the sidebar; Chat | Board is in `buildBar`. */
export function toolbar(): HTMLElement {
  const p = selectedProject();
  const owner = !!admittedOwner(p?.id);
  const availability = () => availabilityControl(owner);
  const crumbs = pageCrumbs();
  if (crumbs) return crumbBar(crumbs, availability());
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
  const can = featuresIn(p.id);
  if (can.deploy) toggle.append(tab(Rocket, "Deploy", "Show how this project ships", state.view === "deploy", () => setView("deploy"), "deploy"));
  if (can.shipped) toggle.append(tab(PackageCheck, "Shipped", "Show what this project has shipped", state.view === "shipped", () => setView("shipped")));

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
    // Deploy and Shipped say where you are as "Project › Section", like every other page.
    buildView() === null && (state.view === "deploy" || state.view === "shipped")
      ? crumbNav([projectCrumb(p), state.view === "deploy"
        ? { label: "Deploy", go: () => setView("deploy"), says: `Show how ${p.name} ships` }
        : { label: "Shipped", go: () => setView("shipped"), says: `Show what ${p.name} has shipped` }])
      // The sidebar already names the project, so on Build the name is the page's heading for screen readers only.
      : h("h1", { class: "visually-hidden" }, p.name),
    toggle,
    guest ? null : memberAvatars(p, {
      open: (m) => togglePersonPanel(p, memberAuthor(m)),
      pressed: (m) => personPanelOpen(p.id, memberAuthor(m)),
    }),
    h("span", { class: "meta", ...(guest ? {} : { title: `${conciergeName(p)} · ${kitchenLabel(p)}` }) }, guest ? `${onServer(p.id) ? "" : `The project owner's ${conciergeName(p)}`}${state.joined ? `${onServer(p.id) ? "You're" : " · you're"} ${state.joined.name}${state.joined.access ? `, ${state.joined.access[0].toUpperCase()}${state.joined.access.slice(1)}` : ""}` : ""}` : conciergeName(p)),
    h("span", { class: "spacer" }),
    availability(),
    can.invite ? h("span", { class: "bar-acts" },
      action(BotPlus, "Add agents", "add-agent", () => openDialog("bots", p.id), "Add agents to this project", !can.addAgents ? "The project host adds agents in Yoke for Mac." : browserGuest ? "Add agents from Yoke for Mac." : undefined),
    ) : null,
    browserGuest ? null : withStop(),
    // The chat's agents panel, folded away from its own header, opens again from here.
    buildView() === "chat" && agentsPanelCollapsed()
      ? iconButton(PanelRightOpen, "Open the agents panel", () => { setAgentsPanelCollapsed(false); render(); }, "agents-panel-open")
      : null,
  );
  return bar;
}

/** One part of a breadcrumb: what it says and where pressing it goes. */
interface Crumb { label: string; go: () => void; says: string }

/** The project's own crumb: its Chat or Board, whichever was shown last. */
function projectCrumb(p: Project): Crumb {
  return {
    label: p.name,
    // The view first: while another page is open, its draw changes nothing on screen.
    go: () => {
      setView(lastBuildView());
      if (state.mode.kind !== "view") setMode({ kind: "view" });
    },
    says: `Open ${p.name}'s Build`,
  };
}

/** A top-level page shown with a breadcrumb instead of the project's bar: "Project › Page" for a page
 *  about one project (and "› Name" on a person's page), or "Yoke › Page" for one about none. */
function pageCrumbs(): Crumb[] | null {
  const p = selectedProject() ?? null;
  const home: Crumb = {
    label: "Yoke",
    go: () => (state.mode.kind === "view" ? setView(lastBuildView()) : setMode({ kind: "view" })),
    says: "Return to Yoke",
  };
  const top = (page: string, go: () => void): Crumb[] => [home, { label: page, go, says: `Show ${page}` }];
  const of = (project: Project, page: string, go: () => void): Crumb[] =>
    [projectCrumb(project), { label: page, go, says: `Show ${project.name}'s ${page}` }];
  switch (state.mode.kind) {
    case "settings": return top("Settings", () => setMode({ kind: "settings" }));
    case "add": return top("Add project", () => setMode({ kind: "add" }));
    case "inbox": return top("Inbox", () => setMode({ kind: "inbox" }));
    case "people": {
      const everyone = () => setMode({ kind: "people" });
      const at = p ? of(p, "People", everyone) : top("People", everyone);
      const person = shownPerson();
      const mode = state.mode;
      if (person === null || mode.kind !== "people" || mode.person === undefined) return at;
      // On a person's page, People goes back to everyone; in their inbox, their name goes back to their page.
      const page = { kind: "people" as const, person: mode.person };
      const crumbs = [...at, { label: person, go: () => setMode(page), says: `Show ${person}` }];
      return mode.inbox ? [...crumbs, { label: "Inbox", go: () => setMode(mode), says: `Show ${person}'s inbox` }] : crumbs;
    }
  }
  if (!p) return null;
  if (state.view === "library") return of(p, "Library", () => setView("library"));
  if (state.view === "memory" && featuresIn(p.id).memory) return of(p, "Memory", () => setView("memory"));
  return null;
}

/** A breadcrumb whose every part is a button; the last is the page shown, and its heading. */
function crumbNav(crumbs: Crumb[]): HTMLElement {
  const sep = () => h("span", { "aria-hidden": "true" }, " › ");
  const parts: (HTMLElement | null)[] = [];
  crumbs.forEach((c, i) => {
    const last = i === crumbs.length - 1;
    const b = withContext(button(c.label, c.go, i ? "breadcrumb-back" : "breadcrumb-back crumb-lead"), controlContext(c.says));
    b.title = c.label;
    if (i) parts.push(sep());
    if (!last) parts.push(b);
    else {
      b.setAttribute("aria-current", "page");
      parts.push(h("span", { role: "heading", "aria-level": "1" }, b));
    }
  });
  return h("nav", { class: "page-breadcrumb", "aria-label": "Breadcrumb" }, ...parts);
}

/** The bar of a top-level page: its breadcrumb, then Here/Away and the emergency Stop on the right. */
function crumbBar(crumbs: Crumb[], availability: HTMLElement | null): HTMLElement {
  return h("header", { class: "app-bar" }, crumbNav(crumbs), h("span", { class: "spacer" }), peopleInvite(), availability, browserGuest ? null : withStop());
}

/** On the People page, Invite people at the top right, beside Here/Away and Stop. */
function peopleInvite(): HTMLElement | null {
  const p = selectedProject();
  const offer = state.mode.kind === "people" && p ? inviteOffer(p) : null;
  if (!p || !offer) return null;
  const b = focusKeyed(button([icon(UserPlus), h("span", { class: "bar-word" }, "Invite people")], () => openDialog("invite", p.id), "page-invite"), "page-invite");
  b.title = offer.unavailable ?? "Invite people";
  b.setAttribute("aria-label", "Invite people");
  if (offer.unavailable) {
    b.disabled = true;
    b.setAttribute("aria-description", offer.unavailable);
  } else withShortcut(b, "invite");
  return withContext(b, controlContext(`Invite someone to ${p.name}'s chat`, p));
}

/** Chat or Board when Build is open. A guest without Owner tabs falls back to Chat. */
function buildView(): "chat" | "board" | null {
  const { view, selected } = state;
  if (view === "chat" || view === "board") return view;
  if (view === "library" || (view === "memory" && featuresIn(selected).memory)) return null;
  if (guestHere() && ((view !== "deploy" && view !== "shipped") || !admittedOwner(selected))) return "chat";
  return null;
}

/** Build's own bar under the app bar: Chat | Board, then Board's counts. */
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
  // Amber counts tasks waiting on work. Tasks a person must act on get no count here: the Inbox
  // lists them, and the tab's label still says how many.
  if (blocked && !needs) board.append(h("span", { class: "badge waiting", "aria-hidden": "true" }, blocked > 99 ? "99+" : String(blocked)));
  const seg = h("div", { class: "sub-seg build-views", role: "group", "aria-label": "Build views" }, tab("Chat", "Chat", `Show the chat with ${conciergeName(p)}`, "chat"), board);
  // Board's filters sit to the right of its tab, so no filter row is open over the lanes.
  return h("div", { class: "sub-bar build-bar" }, seg, view === "board" ? boardFilters(p.id) : null);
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

/** A room member as the person panel knows them: an invited person, by their room id. */
const memberAuthor = (m: Member): Author => ({ id: m.id, name: m.name, role: "guest" });
