// Moving between the pictures of one message in the image viewer. Each picture opens from its own
// button, in its own viewer (a screenshot's actions, a PDF's pages), so a step presses the next
// one's button, and the viewer that opens then takes the place of the one on screen.
import { ChevronLeft, ChevronRight } from "lucide";
import { h } from "../dom";
import { iconButton } from "./icons";

/** A viewer, on screen or put aside while the person looks at another picture. It is kept whole, so
 *  a caption typed or an annotation made in it is still there when they step back. */
export interface StepView {
  park: () => void;
  resume: () => void;
}

/** A viewer's arrows and its place among the pictures ("2 of 4"). */
export interface StepControls {
  count: HTMLElement;
  arrows: HTMLButtonElement[];
  step: (by: -1 | 1) => void;
}

const BUTTONS = ".message-image, .attach-open";
/** What holds one message's pictures, the message box's, or a task's. */
const HOLDERS = ".msg, .vc-box, .task-media-grid";
/** A quoted message's picture isn't one of the message that quotes it. */
const QUOTE = ".reply-quote-media";

interface Shown extends StepView, StepControls {}
interface Steps {
  buttons: HTMLElement[];
  /** The button of the picture on screen. */
  at: HTMLElement;
  views: Map<HTMLElement, Shown>;
  /** The button pressed for a step, until its picture opens: it may have to be fetched first. */
  to: HTMLElement | null;
  by: -1 | 1;
  /** An arrow was pressed, so the focus stays on that arrow. */
  onArrow: boolean;
}
let steps: Steps | null = null;
/** A picture still being fetched for a step when the viewer closed. */
let late: HTMLElement | null = null;

/** Whether `button` was pressed for a step whose picture hasn't opened. */
export const steppingTo = (button: HTMLElement) => steps?.to === button;

/** Whether a viewer opening from `opener` takes the place of the one on screen. */
export function opensAsStep(opener: HTMLElement | null): boolean {
  // A redraw may have replaced the button that was pressed.
  return !!steps?.to && !!opener && (steps.to === opener || !steps.to.isConnected);
}

/** Whether `opener`'s picture arrived for a step the person has since closed the viewer on. */
export function cameLate(opener: HTMLElement | null): boolean {
  if (!late || late !== opener) return false;
  late = null;
  return true;
}

/** `button`'s picture couldn't be shown: go on to the one after it. */
export function stepFailed(button: HTMLElement) {
  if (late === button) late = null;
  if (!steps || steps.to !== button) return;
  steps.to = null;
  if ((button as HTMLButtonElement).disabled) step(steps.by);
  refresh();
}

/** The viewer closed: the ones put aside go with it. */
export function endSteps() {
  late = steps?.to ?? null;
  steps = null;
}

/** The arrows and count for the viewer that is opening from `opener`, or null when its picture
 *  stands alone. `step`: it takes the place of the one on screen. */
export function joinSteps(opener: HTMLElement | null, view: StepView, step: boolean): StepControls | null {
  if (step && steps?.to) {
    steps.views.get(steps.at)?.park();
    steps.at = steps.to;
    steps.to = null;
  } else {
    const holder = opener?.matches(BUTTONS) && !opener.closest(QUOTE) ? opener.closest(HOLDERS) : null;
    const buttons = [...(holder?.querySelectorAll<HTMLElement>(BUTTONS) ?? [])].filter((b) => !b.closest(QUOTE));
    steps = opener && usable(buttons).length > 1 ? { buttons, at: opener, views: new Map(), to: null, by: 1, onArrow: false } : null;
  }
  if (!steps) return null;
  const shown = { ...view, ...controls() };
  steps.views.set(steps.at, shown);
  refresh();
  return shown;
}

/** Give the arrow that was pressed the focus in the viewer now on screen; false when none was, or
 *  there is nothing further that way. */
export function focusArrow(): boolean {
  if (!steps?.onArrow) return false;
  const arrow = steps.views.get(steps.at)?.arrows[steps.by < 0 ? 0 : 1];
  if (!arrow || arrow.hidden) return false;
  arrow.focus();
  return true;
}

const usable = (buttons: HTMLElement[]) => buttons.filter((b) => !(b as HTMLButtonElement).disabled);

function step(by: -1 | 1) {
  if (!steps) return;
  const list = usable(steps.buttons);
  const next = list[list.indexOf(steps.at) + by];
  if (!next) return;
  steps.by = by;
  steps.onArrow = !!document.activeElement?.matches(".viewer-step");
  const kept = steps.views.get(next);
  if (!kept) {
    steps.to = next;
    next.click();
    return;
  }
  steps.views.get(steps.at)?.park();
  steps.at = next;
  steps.to = null;
  refresh();
  kept.resume();
}

function controls(): StepControls {
  const arrow = (by: -1 | 1) => iconButton(by < 0 ? ChevronLeft : ChevronRight, by < 0 ? "Previous" : "Next", () => step(by), `viewer-step ${by < 0 ? "previous" : "next"}`);
  return { count: h("span", { class: "viewer-count" }), arrows: [arrow(-1), arrow(1)], step };
}

/** Say where the picture on screen stands now, and offer only the ways there is a picture. */
function refresh() {
  const view = steps?.views.get(steps.at);
  if (!steps || !view) return;
  const list = usable(steps.buttons);
  const n = list.indexOf(steps.at);
  view.count.textContent = `${n + 1} of ${list.length}`;
  view.arrows[0].hidden = n <= 0;
  view.arrows[1].hidden = n >= list.length - 1;
}
