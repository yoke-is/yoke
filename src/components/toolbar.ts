import { availabilityControl } from "./availability";
import { lastBuildView, selectedProject, setMode, setView, state } from "../app";
import { controlContext, withContext } from "../context";
import { button, h } from "../dom";
import { chat } from "../chat";
import { conciergeName, kindOf } from "../agentLogic";
import { kitchenLabel, type Project } from "../logic";
import { openDialog } from "./dialogs";
import { icon, iconButton, type Icon } from "./icons";
import { kindIcon } from "./kindIcon";
import { markColor } from "./agentColor";
import { needsYouTasks } from "./needsYouTasks";
import { needsYouCount, needsYouStepper } from "./needsYouStepper";
import { stopButton } from "../stop";
import { withShortcut } from "../shortcuts";
import { BotPlus, Hammer, Monitor, PackageCheck, UserPlus, Rocket } from "lucide";
import { readAloudSwitch } from "./readAloudSwitch";
import { AGENT_CHAT_LOG_TITLE, agentChatLogOpen, toggleAgentChatLog } from "./agentChatLogPanel";
import { memberAvatars } from "../room";

/** Shared by every view: the Concierge's mark + project, the Build | Deploy | Shipped tabs, and the
 *  host's Invite people and Add agent. The Yoke logo stays in the sidebar; Chat | Board is in `buildBar`. */
export function toolbar(): HTMLElement {
  const p = selectedProject();
  if (state.mode.kind === "kitchens") {
    const back = withContext(button("Yoke", () => setMode({ kind: "view" }), "breadcrumb-back"), controlContext("Return from Swarms to Yoke"));
    return h("header", { class: "app-bar" }, h("nav", { class: "swarms-breadcrumb", "aria-label": "Breadcrumb" },
      back, h("span", { "aria-hidden": "true" }, " › "), h("span", { role: "heading", "aria-level": "1", "aria-current": "page" }, "Swarms"),
    ), h("span", { class: "spacer" }), availabilityControl(), stopButton());
  }
  if (state.mode.kind === "settings") {
    const back = withContext(button("Yoke", () => setMode({ kind: "view" }), "breadcrumb-back"), controlContext("Return from Settings to Yoke"));
    return h("header", { class: "app-bar" }, h("nav", { class: "settings-breadcrumb", "aria-label": "Breadcrumb" },
      back, h("span", { "aria-hidden": "true" }, " › "), h("span", { role: "heading", "aria-level": "1", "aria-current": "page" }, "Settings"),
    ), h("span", { class: "spacer" }), availabilityControl());
  }
  if (state.mode.kind === "add") return h("header", { class: "app-bar" }, h("h1", {}, "Add a project"), h("span", { class: "spacer" }), availabilityControl());
  if (!p) return h("header", { class: "app-bar" }, h("h1", {}, "Yoke"), h("span", { class: "spacer" }), availabilityControl());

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
  // Deploy and the products it shipped are the host's (D9).
  if (state.role !== "guest") {
    toggle.append(tab(Rocket, "Deploy", "Show how this project ships", state.view === "deploy", () => setView("deploy"), "deploy"));
    toggle.append(tab(PackageCheck, "Shipped", "Show what this project has shipped", state.view === "shipped", () => setView("shipped")));
  }

  const bar = h(
    "header",
    { class: "app-bar" },
    conciergeMark(p),
    h("h1", {}, p.name),
    toggle,
    state.role === "guest" ? null : memberAvatars(p),
    h("span", { class: "meta", ...(state.role === "guest" ? {} : { title: `${conciergeName(p)} · ${kitchenLabel(p)}` }) }, state.role === "guest" ? `The host's ${conciergeName(p)}${state.joined ? ` · you're ${state.joined.name}, a guest` : ""}` : conciergeName(p)),
    h("span", { class: "spacer" }),
    availabilityControl(),
    agentChatLogButton(p),
    readAloudSwitch(),
    // Rooms and bots are the host's (D9).
    state.role === "guest"
      ? null
      : h(
          "span",
          { class: "bar-acts" },
          // Until the room relay answers, an invite could only fail.
          state.relayUp ? withContext(withShortcut(button([icon(UserPlus), h("span", { class: "bar-word" }, "Invite people")], () => openDialog("invite", p.id), "bar-act"), "invite"), controlContext(`Invite someone to ${p.name}'s chat`, p)) : null,
          withContext(withShortcut(button([icon(BotPlus), h("span", { class: "bar-word" }, "Add agent")], () => openDialog("bots", p.id), "bar-act"), "add-agent"), controlContext("Add a bot from a Plow chat, such as Grok or Codex", p)),
        ),
    withStop(),
  );
  for (const action of bar.querySelectorAll<HTMLButtonElement>(".bar-acts button")) {
    const label = action.textContent?.trim() ?? "";
    action.title = label;
    action.setAttribute("aria-label", label);
  }
  return bar;
}

/** Chat or Board when Build is open, else null. A guest is always on Build: main.ts shows them Chat
 *  for any view of the host's. */
function buildView(): "chat" | "board" | null {
  const view = state.role === "guest" && state.view !== "board" ? "chat" : state.view;
  return view === "chat" || view === "board" ? view : null;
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

/** Opens and closes the agent-to-agent chat log beside the current view. */
// One button per project, kept across redraws so keyboard focus stays on it.
const logButtons = new Map<string, HTMLButtonElement>();

function agentChatLogButton(p: Project): HTMLElement {
  let b = logButtons.get(p.id);
  if (!b) {
    b = iconButton(Monitor, AGENT_CHAT_LOG_TITLE, () => toggleAgentChatLog(p.id), "bar-icon agent-log-toggle");
    logButtons.set(p.id, b);
  }
  b.setAttribute("aria-pressed", String(agentChatLogOpen(p.id)));
  return withContext(b, controlContext("Show what the agents in this project said to each other", p));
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
