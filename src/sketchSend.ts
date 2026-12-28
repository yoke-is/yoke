// The one press a sketch's canvas makes in the message box. It imports nothing, as the message box
// and what is attached to it import each other.

/** Presses Send in project `id`'s message box with `words` in it; false when the box isn't in
 *  `thread` ("" for the channel), or holds a message being written, which stays there. */
type SendBox = (id: string, thread: string, words: string) => boolean;

let press: SendBox = () => false;
/** The message box gives how it is sent (composer.ts). */
export const sendsWith = (f: SendBox) => void (press = f);
export const sendBox: SendBox = (id, thread, words) => press(id, thread, words);
