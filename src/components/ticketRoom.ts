// Making room beside a project for its support ticket. Apart from ticketPanel.ts, which doesn't
// otherwise need the chat that these panels bring in.
import { closeSidePanels } from "./agentPanel";
import { dropChannelSettings } from "./channelsPanel";

/** Closes every panel that would cover a ticket asked for in `project`, a channel's settings too. */
export function roomForTicket(project: string): void {
  closeSidePanels(project);
  dropChannelSettings();
}
