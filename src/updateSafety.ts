import { isReaction } from "./imageFeedbackLogic";
import { state } from "./app";
import { chat } from "./chat";
import { turns } from "./thread";
import { hasComposerDrafts } from "./components/composer";
import { messageFor } from "./components/attachments";
import { memoryBlocksRestart } from "./components/memoryView";
import { libraryBlocksRestart } from "./components/libraryView";
import { voiceBlocksRestart } from "./voice/composer";
import type { UpdateSafety } from "./updateSafetyLogic";

/** Read all conversations and parked drafts, not just the chat currently on screen. */
export function updateSafety(): UpdateSafety {
  const active = document.activeElement;
  const focusedWords = active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement
    ? !["checkbox", "radio", "button", "submit"].includes(active.type) && !!active.value.trim()
    : active instanceof HTMLElement && active.isContentEditable && !!active.textContent?.trim();
  // A reaction is feedback, and a message to people is for them: no answer to either, nor a failed
  // check for one, is a reply under way.
  const all = [...chat.threads.values()].flatMap(events => turns(events));
  const unawaited = new Set(all.filter(t => t.toPeople || isReaction(t)).map(t => t.id));
  return {
    draft: hasComposerDrafts() || memoryBlocksRestart() || state.projects.some(p => messageFor(p.id, "").sent.length > 0) ||
      [...document.querySelectorAll<HTMLTextAreaElement | HTMLInputElement>('.live-input, [data-update-draft]')].some(field => !!field.value.trim()),
    recording: voiceBlocksRestart() || libraryBlocksRestart(),
    dialog: !!document.querySelector('[role="dialog"]:not(.update-prompt), dialog[open]'),
    replying: chat.live.size > 0 || [...chat.pollError.keys()].some(id => !unawaited.has(id)) || state.projects.some(p => !chat.threads.has(p.id)) ||
      all.some(turn => !turn.answered && !turn.cancelled && !unawaited.has(turn.id)),
    editing: !state.loaded || state.setup || state.role === "fresh" || state.mode.kind !== "view" || focusedWords ||
      !!document.querySelector('.canvas-host, .is-stopped'),
    focused: document.hasFocus() && !document.hidden,
  };
}
