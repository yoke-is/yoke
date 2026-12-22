import { confirmDialog } from "./confirmDialog";
import illustration from "../assets/emergency-stop.svg";
import "./emergencyStop.css";

let dismiss: (() => void) | undefined;

/** Close a stale confirmation when the keyboard or another device has already stopped work. */
export function dismissEmergencyStop() { dismiss?.(); }

/** ⌘⇧. and the app menu's Emergency Stop… ask once; the native modal keeps focus and blocks the background. */
export function confirmEmergencyStop(onStop: () => void) {
  const from = document.activeElement as HTMLElement | null;
  dismiss = confirmDialog({ look: "emergency-stop", art: illustration, title: "Stop all agent work?", yes: "Stop everything", from, act: onStop }) ?? dismiss;
}
