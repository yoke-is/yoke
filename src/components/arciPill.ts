// An ARCI letter ([A], [R], [C], [I]) as a coloured square; its role is said on hover and to
// screen readers.
import { h, type Child } from "../dom";
import { ARCI, splitArci, type ArciLetter } from "../arciLogic";

export function arciPill(letter: ArciLetter): HTMLElement {
  return h("span", { class: `arci arci-${letter.toLowerCase()}`, title: ARCI[letter], "aria-label": `${ARCI[letter]}:`, role: "img" }, letter);
}

/** `decorate`, with any ARCI letters in the run drawn as squares first. */
export function withArci(decorate: (text: string) => Child[]): (text: string) => Child[] {
  return (text) => splitArci(text).flatMap((r) => ("letter" in r ? [arciPill(r.letter)] : decorate(r.text)));
}
