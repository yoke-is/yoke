// Errors the window doesn't catch go to the app's log (and so into a problem report's diagnostics).
import { call } from "./app";

const describe = (e: unknown): string => (e instanceof Error ? e.stack || `${e.name}: ${e.message}` : String(e));

export function logUiErrors(target: Window = window) {
  const log = (line: string) => void call("log_ui", { line }).catch(() => {});
  target.addEventListener("error", (e) => log(e.error ? describe(e.error) : `${e.message} (${e.filename}:${e.lineno})`));
  target.addEventListener("unhandledrejection", (e) => log(`unhandled rejection: ${describe(e.reason)}`));
}
