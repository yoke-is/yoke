import { listen } from "@tauri-apps/api/event";
import { setMode } from "./app";

/** The native menu and the window keyboard both open the same Settings screen. */
export function installSettingsShortcut(): () => void {
  let disposed = false;
  const open = () => { if (!disposed) setMode({ kind: "settings" }); };
  const keydown = (event: KeyboardEvent) => {
    if (event.key !== "," || !event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || event.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) open();
  };
  // Window capture runs before focused fields, terminal panes and modal key handlers.
  window.addEventListener("keydown", keydown, true);
  const unlisten = listen("open-settings", open).catch((error) => {
    console.error("Settings menu events unavailable", error);
    return () => {};
  });
  return () => {
    if (disposed) return;
    disposed = true;
    window.removeEventListener("keydown", keydown, true);
    void unlisten.then((remove) => remove());
  };
}
