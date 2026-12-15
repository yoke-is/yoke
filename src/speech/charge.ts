// Read-aloud's own notices; the credit notices are Settings' (aiSettings.ts). The player
// (player.ts) charges once per reply and shows them.

/** Shown when the speech engine fails on a reply that was already charged. */
export const PLAY_FAILED_NOTICE = "Couldn't read this reply aloud.";

/** Shown for a reply longer than one charge may cover. */
export const TOO_LONG_NOTICE = "This reply is too long to read aloud.";
