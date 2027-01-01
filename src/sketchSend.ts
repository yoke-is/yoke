// The one press a sketch's canvas makes in the message box. It imports nothing, as the message box
// and what is attached to it import each other.

/** Presses Send in project `id`'s message box with `words` in it, once the box is in `spot` (a thread
 *  or channel, see threadOpen.ts) and `alone` says it holds only the sketch; false when it can't get
 *  there now, or holds a message being written, which stays there. */
type SendBox = (id: string, spot: string, words: string, alone: () => boolean) => Promise<boolean>;

let press: SendBox = async () => false;
/** The message box gives how it is sent (composer.ts). */
export const sendsWith = (f: SendBox) => void (press = f);
export const sendBox: SendBox = (id, spot, words, alone) => press(id, spot, words, alone);
