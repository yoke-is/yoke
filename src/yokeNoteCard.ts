/** What the Inbox card says for a note of Yoke's own on a message, which no agent asks. */
import type { InboxCard } from "./inboxCardLogic";
import { isYokeNote, notStarted } from "./thread";

/** The title of the card for what `item` asks. A note of Yoke's own is about the message, not from someone. */
export function askTitle(item: { key: string; who: string; text: string }): string {
  const waits = notStarted(item.key, item.text);
  return waits ? `${waits.agent} hasn't started yet` : isYokeNote(item.key) ? `Message to ${item.who}` : `${item.who} asks`;
}

/** The card for Yoke's note that an agent is busy; null for any other item. */
export function waitCard(item: { key: string; text: string }): InboxCard | null {
  const waits = notStarted(item.key, item.text);
  return waits && {
    needs: `You can wait, or look at ${waits.look} to see what it's doing.`,
    why: `${waits.agent} is busy and hasn't started on ${waits.message} yet.`,
    recommend: `Wait. This goes away by itself once ${waits.agent} answers.`,
    approve: false,
    recommended: false,
  };
}
