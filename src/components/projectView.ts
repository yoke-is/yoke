import { selectedProject, setView, state } from "../app";
import type { Project } from "../logic";
import { admittedOwner, featuresIn, guestHere } from "../role";
import { catchUpShown } from "./catchUpView";
import { keepInlineSketch } from "./inlineSketch";

/** Chat, Live or Board when shown; guests fall back to Chat from a project tab they cannot use. */
export function projectView(): "chat" | "live" | "board" | null {
  const { view, selected } = state;
  if (view === "chat" || view === "live" || view === "board") return view;
  const p = selectedProject();
  if (view === "library" || (view === "catchup" && p && catchUpShown(p)) || (view === "memory" && featuresIn(selected).memory)) return null;
  if (guestHere() && !(view === "deploy" && featuresIn(selected).deploy) && !(view === "shipped" && admittedOwner(selected))) return "chat";
  return null;
}

/** Shows `p`'s chat, from any page. An open sketch closes, kept for the next press of Sketch. */
export function showChat(p: Project): void {
  keepInlineSketch(p.id);
  if (state.mode.kind !== "view") state.mode = { kind: "view" };
  setView("chat");
}
