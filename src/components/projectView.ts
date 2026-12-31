import { selectedProject, setView, state } from "../app";
import type { Project } from "../logic";
import { admittedOwner, featuresIn, guestHere } from "../role";
import { catchUpShown } from "./catchUpView";
import { keepInlineSketch } from "./inlineSketch";

/** Chat, Live or Board when one of them is open. A guest without Owner tabs falls back to Chat. */
export function projectView(): "chat" | "live" | "board" | null {
  const { view, selected } = state;
  if (view === "chat" || view === "live" || view === "board") return view;
  const p = selectedProject();
  if (view === "library" || (view === "catchup" && p && catchUpShown(p)) || (view === "memory" && featuresIn(selected).memory)) return null;
  if (guestHere() && ((view !== "deploy" && view !== "shipped") || !admittedOwner(selected))) return "chat";
  return null;
}

/** Shows `p`'s chat, from any page. An open sketch closes, kept for the next press of Sketch. */
export function showChat(p: Project): void {
  keepInlineSketch(p.id);
  if (state.mode.kind !== "view") state.mode = { kind: "view" };
  setView("chat");
}
