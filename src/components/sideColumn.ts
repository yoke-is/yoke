// Which side panel has the column on the right of a project's view.
import type { Project } from "../logic";
import { agentChatLogPanel } from "./agentChatLogPanel";
import { agentPanel } from "./agentPanel";
import { channelSettingsPanel } from "./channelsPanel";
import { dmPanel } from "./dmPanel";
import { personPanel } from "./personPanel";
import { settingsInFront } from "../settingsFront";

/** The panel to show beside `p`'s view, or null while none is open. A channel's settings show only
 *  beside the chat (`inChat`). A panel they cover isn't drawn at all: drawing a conversation marks
 *  it read. */
export function sideColumn(p: Project, inChat: boolean): HTMLElement | null {
  const settings = () => (inChat ? channelSettingsPanel(p) : null);
  return (settingsInFront(p.id) ? settings() : null) ?? agentChatLogPanel(p) ?? personPanel(p) ?? agentPanel(p) ?? dmPanel(p) ?? settings();
}
