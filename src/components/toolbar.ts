import { showsAgentChats, saveAgentChats } from "../agentChatLogic";
import { chatPreferencePerson } from "../agentChatPreference";
import { availabilityControl } from "./availability";
import { render, selectedProject, setMode, setView, state } from "../app";
import { controlContext, withContext, type View } from "../context";
import { button, h } from "../dom";
import { chat } from "../chat";
import { conciergeName, kindOf } from "../agentLogic";
import { kitchenLabel, type Project } from "../logic";
import { openDialog } from "./dialogs";
import { icon, MemoryIcon } from "./icons";
import { kindIcon } from "./kindIcon";
import { markColor } from "./agentColor";
import { stopButton } from "../stop";
import { withShortcut } from "../shortcuts";
import { BotPlus, MessageSquare, SquareKanban, UserPlus, Rocket } from "lucide";

// Keeping the checkbox itself lets the app's focus keeper restore it after polling redraws.
const chatChecks = new Map<string, HTMLInputElement>();

function chatCheckbox(person: string): HTMLInputElement {
  let check = chatChecks.get(person);
  if (!check) {
    const made = h("input", { type: "checkbox" });
    made.addEventListener("change", () => {
      const focused = document.activeElement === made;
      saveAgentChats(person, made.checked);
      render();
      if (focused) made.focus({ preventScroll: true });
    });
    chatChecks.set(person, (check = made));
  }
  check.checked = showsAgentChats(person);
  return check;
}

/** Shared by every view: the Concierge's mark + project, the Chat | Board | Memory icons, and the
 *  host's Invite people and Add agent. The Yoke logo stays in the sidebar. */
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
  const boardLabel = blocked ? `Board, ${blocked} blocked` : "Board";
  // Memory sends the chat to Sparkle, which only the host can turn on.
  const views: View[] = state.role === "guest" ? ["chat", "board"] : ["chat", "board", "memory", "deploy"];
  for (const v of views) {
    const [glyph, word, label, says] =
      v === "chat"
        ? [MessageSquare, "Chat", "Chat", `Show the chat with ${conciergeName(p)}`]
        : v === "board"
          ? [SquareKanban, "Board", boardLabel, `Show this project's task board${blocked ? ` (${blocked} blocked)` : ""}`]
          : v === "memory" ? [MemoryIcon, "Memory", "Memory", "Show what this project's chat decided, remembered and assigned"]
          : [Rocket, "Deploy", "Deploy", "Show how this project ships"];
    // Each tab names itself: an icon alone left Memory easy to miss.
    const tab = button([icon(glyph), h("span", { class: "view-word" }, word)], () => setView(v), "");
    tab.setAttribute("aria-label", label);
    tab.setAttribute("title", label);
    withShortcut(tab, v);
    const b = withContext(tab, controlContext(says, p));
    if (v === "board" && blocked) b.append(h("span", { class: "badge", "aria-hidden": "true" }, blocked > 99 ? "99+" : String(blocked)));
    b.setAttribute("aria-pressed", String(state.view === v));
    if (v === "chat") {
      const person = chatPreferencePerson();
      const check = chatCheckbox(person);
      toggle.append(h("span", { class: "chat-tab", "data-active": String(state.view === "chat") }, b,
        h("label", { class: "agent-chat-toggle" }, check, "Show agent chats")));
    } else toggle.append(b);
  }

  const bar = h(
    "header",
    { class: "app-bar" },
    conciergeMark(p),
    h("h1", {}, p.name),
    toggle,
    h("span", { class: "meta" }, state.role === "guest" ? `The host's ${conciergeName(p)}${state.joined ? ` · you're ${state.joined.name}, a guest` : ""}` : `${conciergeName(p)} · ${kitchenLabel(p)}`),
    h("span", { class: "spacer" }),
    availabilityControl(),
    // Rooms and bots are the host's (D9).
    state.role === "guest"
      ? null
      : h(
          "span",
          { class: "bar-acts" },
          // Until the room relay answers, an invite could only fail.
          state.relayUp ? withContext(withShortcut(button([icon(UserPlus), "Invite people"], () => openDialog("invite", p.id), "bar-act"), "invite"), controlContext(`Invite someone to ${p.name}'s chat`, p)) : null,
          withContext(withShortcut(button([icon(BotPlus), "Add agent"], () => openDialog("bots", p.id), "bar-act"), "add-agent"), controlContext("Add a bot from a Plow chat, such as Grok or Codex", p)),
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
  const shown = sous ? markColor(p.id, sous) : null;
  const label = shown ? `${conciergeName(p)}, ${shown.why}` : conciergeName(p);
  mark.setAttribute("role", "img");
  mark.setAttribute("title", label);
  mark.setAttribute("aria-label", label);
  return h("span", { class: `concierge-mark mark-${shown?.color ?? "gray"}` }, mark);
}
