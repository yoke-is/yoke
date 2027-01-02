// What Yoke says and offers when macOS hasn't let it record the screen.
import { toast } from "./components/toast";
import { button } from "./dom";

/** Why `what` can't start. A running app gets the permission only once it is reopened, and macOS
 *  answers the same until then, so the words cover it being off and it being on already. */
export const needsScreen = (what: string) =>
  `Yoke needs Screen Recording to ${what}. Turn it on for Yoke in System Settings, then reopen Yoke. If it's already on, just reopen Yoke.`;

/** Opens System Settings at Screen Recording, with Yoke in its list. */
export const screenSettingsButton = (call: (cmd: string) => Promise<unknown>) =>
  button("Open System Settings", () => void call("screenshot_open_settings").catch(() => toast("Couldn't open System Settings. Open it from the Apple menu.")), "btn primary");
