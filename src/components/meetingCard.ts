// A time an agent heard people settle on, under its reply, with a button that opens it in the
// reader's own calendar app. Each person adds it for themselves; nothing is added without that.
import { call, render } from "../app";
import { button, focusKeyed, h } from "../dom";
import { calendarFile, meetingWhen, type Meeting } from "../meetingLogic";
import { browserGuest } from "../platform";

/** What the last press on each card came to, by `key`. */
const said = new Map<string, { text: string; failed: boolean }>();
let version = 0;

/** Changes whenever what a card draws from here does. */
export const meetingsVersion = (): number => version;

function say(key: string, text: string, failed: boolean) {
  said.set(key, { text, failed });
  version++;
  render();
}

/** `message` is the id of the message the agent's reply is on, `at` when that reply came. */
export function meetingCard(meeting: Meeting | null, message: string, at: number): HTMLElement {
  if (!meeting) {
    return h("section", { class: "meeting-card", "aria-label": "Suggested calendar event" },
      h("p", { class: "meeting-said" }, "An agent suggested a calendar event here, but its time couldn't be read. Ask it to suggest the event again."));
  }
  const key = `meeting:${message}:${meeting.start}`;
  const result = said.get(key);
  const add = async () => {
    try {
      await call("calendar_open", { text: calendarFile(meeting, message, at) });
      say(key, browserGuest ? "Downloaded. Open the file to add it to your calendar." : "Opened in your calendar app. Confirm it there to add it.", false);
    } catch (e) {
      console.warn("yoke: calendar event", e);
      say(key, browserGuest ? "The event couldn't be downloaded. Press the button to try again." : "Yoke couldn't open the event. Check that this Mac has a calendar app set up, then press the button again.", true);
    }
  };
  return h("section", { class: "meeting-card", "aria-label": "Suggested calendar event" },
    h("div", { class: "meeting-what" },
      h("b", {}, meeting.title),
      h("span", { class: "meeting-when" }, meetingWhen(meeting, at))),
    focusKeyed(button("Add to my calendar", () => void add(), "btn meeting-add"), key),
    h("p", { class: "meeting-said", role: result?.failed ? "alert" : "status" }, result?.text ?? "Each person adds it to their own calendar."));
}
