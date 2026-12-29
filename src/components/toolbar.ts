import { availabilityControl } from "./availability";
import { boardFilters } from "../board";
import { lastBuildView, selectedProject, setMode, setView, state } from "../app";
import { controlContext, withContext } from "../context";
import { backToCatchUp, catchUpShown } from "./catchUpView";
import { button, focusKeyed, h } from "../dom";
import { chat } from "../chat";
import { conciergeName } from "../agentLogic";
import type { Project } from "../logic";
import { openDialog } from "./dialogs";
import { draw, viewing } from "./attachments";
import { ChatIcon, DiscussIcon, icon, SketchIcon, type Icon } from "./icons";
import { inlineSketch, keepInlineSketch } from "./inlineSketch";
import { needsYouTasks } from "./needsYouTasks";
import { withShortcut } from "../shortcuts";
import { browserGuest } from "../platform";
import { AudioLines, Hammer, PackageCheck, Plus, UserPlus, Rocket } from "lucide";
import { liveIn, liveOffered } from "../liveTalk";
import { inviteOffer } from "./inviteOffer";
import { memberAvatars, type Member } from "../room";
import { personPanelOpen, togglePersonPanel } from "./personPanel";
import type { Author } from "../thread";
import { admittedOwner, featuresIn, guestHere, guestShutOut, joinedIn } from "../role";
import { roleName } from "../roleNames";
import { shownPerson } from "./directoryView";
import { searchInbox } from "./inboxView";
import { spelled } from "../spelledName";
import { ownName } from "../people";

/** A project's bar: the Discuss | Build | Ship | Use tabs in its middle, "Project › Section" before
 *  them on Ship and Use, and after them the people in the project, with a plus to invite another,
 *  and Here/Away. Agents aren't among the people: the Agents panel shows each with its state and
 *  adds more. Every other page has a breadcrumb bar; People's also has Invite people, which the
 *  sidebar offers too, beside People.
 *  The Yoke logo stays in the sidebar; Chat | Sketch | Live is in `buildBar`. */
export function toolbar(): HTMLElement {
  const p = selectedProject();
  const owner = !!admittedOwner(p?.id);
  const availability = () => availabilityControl(owner);
  const crumbs = pageCrumbs();
  if (crumbs) return crumbBar(crumbs, availability());
  if (!p || p.on_mac) return h("header", { class: "app-bar" }, h("h1", {}, p?.name ?? "Yoke"), h("span", { class: "spacer" }), availabilityControl());

  const guest = guestHere();
  const room = joinedIn(p.id);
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
  const shown = projectView();
  toggle.append(discussTab(tab(DiscussIcon, "Discuss", canTalk(p.id) ? "Show Chat, Sketch and Live" : "Show Chat and Sketch", shown === "chat" || shown === "live", () => setView("chat"))));
  toggle.append(boardTab(p, tab(Hammer, "Build", "Show this project's task board", shown === "board", () => setView("board"), "board")));
  const can = featuresIn(p.id);
  if (can.deploy) toggle.append(tab(Rocket, "Ship", "Show how this project ships", state.view === "deploy", () => setView("deploy"), "deploy"));
  if (can.shipped) toggle.append(tab(PackageCheck, "Use", "Show what this project has shipped", state.view === "shipped", () => setView("shipped")));

  return h(
    "header",
    { class: owner ? "app-bar joined-owner" : "app-bar" },
    h("div", { class: "bar-side" },
      // Ship and Use say where you are as "Project › Section", like every other page.
      shown === null && (state.view === "deploy" || state.view === "shipped")
        ? crumbNav([projectCrumb(p), state.view === "deploy"
          ? { label: "Ship", go: () => setView("deploy"), says: `Show how ${p.name} ships` }
          : { label: "Use", go: () => setView("shipped"), says: `Show what ${p.name} has shipped` }])
        // The sidebar already names the project, so elsewhere the name is the page's heading for screen readers only.
        : h("h1", { class: "visually-hidden" }, p.name)),
    toggle,
    h("div", { class: "bar-side bar-end" },
      guest && room ? h("span", { class: "meta" }, h("span", { class: "meta-name" }, `You're ${spelled(room.name)}`), room.access ? `, ${roleName(room.access)}` : null) : null,
      guest ? null : memberAvatars(p, {
        open: (m) => togglePersonPanel(p, memberAuthor(m)),
        pressed: (m) => personPanelOpen(p.id, memberAuthor(m)),
      }),
      inviteButton(p, [icon(Plus, 14)], "bar-invite"),
      availability()),
  );
}

/** Discuss's tab, with a dot while this person is in a talk: Build, Ship and Use have no Live tab to show it. */
function discussTab(tab: HTMLElement): HTMLElement {
  const at = liveIn();
  if (at === null) return tab;
  const name = state.projects.find((p) => p.id === at)?.name;
  const says = at === state.selected || !name ? "Discuss, you're live" : `Discuss, you're live in ${name}`;
  tab.setAttribute("aria-label", says);
  tab.setAttribute("title", says);
  tab.append(liveDot());
  return tab;
}

const liveDot = () => h("span", { class: "live-dot", "aria-hidden": "true" });

/** Build's tab, with the tasks that need a person or wait on work. */
function boardTab(p: Project, tab: HTMLElement): HTMLElement {
  const blocked = chat.blocked.get(p.id) ?? 0;
  const needs = needsYouTasks(p.id).length;
  const summary = [needs ? `${needs} task${needs === 1 ? " needs" : "s need"} you` : "", blocked ? `${blocked} blocked` : ""].filter(Boolean).join(", ");
  if (summary) {
    tab.setAttribute("aria-label", `Build, ${summary}`);
    tab.setAttribute("title", `Build, ${summary}`);
  }
  // Amber counts tasks waiting on work. Tasks a person must act on get no count here: the Inbox
  // lists them, and the tab's label still says how many.
  if (blocked && !needs) tab.append(h("span", { class: "badge waiting", "aria-hidden": "true" }, blocked > 99 ? "99+" : String(blocked)));
  return tab;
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
    says: `Open ${p.name}`,
  };
}

/** A top-level page shown with a breadcrumb instead of the project's bar: "Project › Page" for a page
 *  about one project (and "› Name" on a person's page), the person's name for their own Inbox, or
 *  "Yoke › Page" for one about none. */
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
    case "inbox": {
      const name = spelled(ownName());
      // Pressing it brings back the whole Inbox: a search left in it is cleared.
      return [{ label: name ? `${name}'s Inbox` : "Your Inbox", go: () => searchInbox(""), says: "Show your Inbox" }];
    }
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
  if (!p || p.on_mac) return null;
  if (state.view === "library") return of(p, "Library", () => setView("library"));
  if (state.view === "catchup" && catchUpShown(p)) return of(p, "Catch up", () => setView("catchup"));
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

/** The bar of a top-level page: its breadcrumb, then Here/Away on the right. */
function crumbBar(crumbs: Crumb[], availability: HTMLElement | null): HTMLElement {
  return h("header", { class: "app-bar" }, crumbNav(crumbs), h("span", { class: "spacer" }), peopleInvite(), availability);
}

/** On the People page, Invite people at the top right, beside Here/Away. */
function peopleInvite(): HTMLElement | null {
  const p = selectedProject();
  return state.mode.kind === "people" && p ? inviteButton(p, [icon(UserPlus), h("span", { class: "bar-word" }, "Invite people")], "page-invite") : null;
}

/** Opens the project's invite, or says why it can't yet; null for someone who can't invite here. */
function inviteButton(p: Project, content: Node[], cls: string): HTMLElement | null {
  const offer = inviteOffer(p);
  if (!offer) return null;
  const b = focusKeyed(button(content, () => openDialog("invite", p.id), cls), cls);
  b.title = offer.unavailable ?? "Invite people";
  b.setAttribute("aria-label", "Invite people");
  if (offer.unavailable) {
    b.disabled = true;
    b.setAttribute("aria-description", offer.unavailable);
  } else withShortcut(b, "invite");
  return withContext(b, controlContext(`Invite someone to ${p.name}'s chat`, p));
}

/** Whether `project` has a Live tab for this person. */
export const canTalk = (project: string): boolean => liveOffered(project) && !guestShutOut(project);

/** Chat, Live or Board when one of them is open. A guest without Owner tabs falls back to Chat. */
function projectView(): "chat" | "live" | "board" | null {
  const { view, selected } = state;
  if (view === "chat" || view === "live" || view === "board") return view;
  const p = selectedProject();
  if (view === "library" || (view === "catchup" && p && catchUpShown(p)) || (view === "memory" && featuresIn(selected).memory)) return null;
  if (guestHere() && ((view !== "deploy" && view !== "shipped") || !admittedOwner(selected))) return "chat";
  return null;
}

/** The bar under the app bar: Chat | Sketch | Live on Discuss, the board's filters on Build. */
export function buildBar(p: Project): HTMLElement {
  if (projectView() === "board") return h("div", { class: "sub-bar build-bar" }, backToCatchUp(p), boardFilters(p.id));
  // A Viewer can't attach a sketch, and someone shut out has no message box to draw over.
  // The web app can't either: sketches are kept by Yoke for Mac.
  const canSketch = !browserGuest && !viewing(p.id) && !guestShutOut(p.id);
  const live = projectView() === "live";
  const sketching = !live && canSketch && !!inlineSketch(p.id);
  const tab = (glyph: Icon, word: string, says: string, pressed: boolean, go: () => void) => {
    const b = button([icon(glyph, 14), word], go, "");
    b.setAttribute("title", word);
    b.setAttribute("aria-pressed", String(pressed));
    return withContext(b, controlContext(says, p));
  };
  return h("div", { class: "sub-bar build-bar" }, live ? null : backToCatchUp(p),
    h("div", { class: "sub-seg discuss-views", role: "group", "aria-label": "Discuss views" },
      withShortcut(tab(ChatIcon, "Chat", `Show the chat with ${conciergeName(p)}`, !live && !sketching, () => showChat(p)), "chat"),
      canSketch ? tab(SketchIcon, "Sketch", "Draw a sketch for your next message", sketching, () => void openSketch(p)) : null,
      canTalk(p.id) ? liveTab(p, tab(AudioLines, "Live", "Talk together while agents show what they make", live, () => setView("live"))) : null));
}

/** Live's tab, with a dot while this person is in the project's talk. */
function liveTab(p: Project, tab: HTMLElement): HTMLElement {
  if (liveIn() !== p.id) return tab;
  tab.setAttribute("aria-label", "Live, you're in it");
  tab.append(liveDot());
  return tab;
}

/** Discuss's Sketch: the drawing canvas over `p`'s message box, whose Attach puts it in the next message. */
function openSketch(p: Project): Promise<unknown> {
  if (state.view !== "chat") setView("chat");
  return draw(p);
}

/** Back to the chat from an open sketch, which is kept for the next press of Sketch. */
function showChat(p: Project) {
  keepInlineSketch(p.id);
  setView("chat");
}

/** Puts that bar at the top of a project's Chat, Live or Board; every other main is left as it is. */
export function withBuildBar(main: HTMLElement, p: Project | undefined): HTMLElement {
  if (p && state.mode.kind === "view" && ["chat", "live", "board"].some((c) => main.classList.contains(c))) main.prepend(buildBar(p));
  return main;
}

/** A room member as the person panel knows them: an invited person, by their room id. */
const memberAuthor = (m: Member): Author => ({ id: m.id, name: m.name, role: "guest" });
