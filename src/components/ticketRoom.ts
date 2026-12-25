// Making room beside a project for its support ticket. Apart from ticketPanel.ts, which doesn't
// otherwise need the chat that these panels bring in.
import { closeSidePanels } from "./agentPanel";
import { dropChannelSettings } from "./channelsPanel";
import { closeSupport } from "../supportDm";
import { dropThread } from "../threadOpen";

/** Closes every panel that would cover a ticket asked for in `project`: a conversation with the Yoke
 *  team, a channel's settings and an open thread too, which stays in front of a panel already open. */
export function roomForTicket(project: string): void {
  closeSidePanels(project);
  closeSupport();
  dropChannelSettings();
  dropThread();
}
