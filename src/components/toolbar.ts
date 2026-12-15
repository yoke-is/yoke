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
import { BotPlus, Hammer, MessageSquare, Monitor, PackageCheck, SquareKanban, UserPlus, Rocket } from "lucide";
import { readAloudSwitch } from "./readAloudSwitch";
import { AGENT_CHAT_LOG_TITLE, agentChatLogOpen, toggleAgentChatLog } from "./agentChatLogPanel";
import { memberAvatars } from "../room";

/** Shared by every view: the Concierge's mark + project, the Build | Deploy | Shipped tabs (Build
 *  holding Chat and Board), and the host's Invite people and Add agent. The Yoke logo stays in the sidebar. */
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
  const blocked = chat.blocked.get(p.id) ?? 0;
  const needs = needsYouTasks(p.id).length;
  const summary = [needs ? `${needs} task${needs === 1 ? " needs" : "s need"} you` : "", blocked ? `${blocked} blocked` : ""].filter(Boolean).join(", ");
  // A guest is always on Build: main.ts shows them Chat for any view of the host's.
  const view = state.role === "guest" && state.view !== "board" ? "chat" : state.view;
  const building = view === "chat" || view === "board";
  const tab = (glyph: Icon, word: string, label: string, says: string, pressed: boolean, go: () => void, key?: string) => {
    // Each tab names itself: an icon alone is easy to miss.
    const b = button([icon(glyph), h("span", { class: "view-word" }, word)], go, "");
    b.setAttribute("aria-label", label);
    b.setAttribute("title", label);
    b.setAttribute("aria-pressed", String(pressed));
    if (key) withShortcut(b, key);
    return withContext(b, controlContext(says, p));
  };
  // Red counts only the tasks a person must act on, as its own button after the tab that steps
  // through them; otherwise amber counts tasks waiting on work. Both sit on Board, or on Build while
  // Board's tab is out of sight.
  const counted = (b: HTMLElement) => {
    if (blocked && !needs) b.append(h("span", { class: "badge waiting", "aria-hidden": "true" }, blocked > 99 ? "99+" : String(blocked)));
    return needs ? [b, needsYouCount(p.id, needs)] : [b];
  };
  const build = tab(Hammer, "Build", building || !summary ? "Build" : `Build, ${summary}`, "Show Chat or Board", building, () => setView(lastBuildView()));
  if (building) {
    // Open, Build's segment holds its own Chat | Board toggle under its name.
    const sub = h("span", { class: "build-views", role: "group", "aria-label": "Build views" });
    sub.append(tab(MessageSquare, "Chat", "Chat", `Show the chat with ${conciergeName(p)}`, view === "chat", () => setView("chat"), "chat"));
    sub.append(...counted(tab(SquareKanban, "Board", summary ? `Board, ${summary}` : "Board", `Show this project's task board${summary ? ` (${summary})` : ""}`, view === "board", () => setView("board"), "board")));
    toggle.append(h("span", { class: "build-seg" }, build, sub));
  } else toggle.append(...counted(build));
  // Deploy and the products it shipped are the host's (D9).
  if (state.role !== "guest") {
    toggle.append(tab(Rocket, "Deploy", "Deploy", "Show how this project ships", state.view === "deploy", () => setView("deploy"), "deploy"));
    toggle.append(tab(PackageCheck, "Shipped", "Shipped", "Show what this project has shipped", state.view === "shipped", () => setView("shipped")));
  }
  const stepper = needsYouStepper(p.id);
  if (stepper) {
    toggle.append(stepper);
    toggle.querySelector(".needs-step")?.setAttribute("aria-describedby", "needs-you-position");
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
