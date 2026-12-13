// vitest globalSetup: hold one machine-wide heavy-work slot (scripts/slot.sh) for the whole run,
// so many agents starting test runs at once queue instead of swamping a shared Mac.
// It never fails a run: if the slot can't be taken, the run goes ahead without one. Watch mode
// takes no slot, since an idle watcher would hold it for the whole session.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const slotScript = fileURLToPath(new URL("./slot.sh", import.meta.url));

export default async function holdSlot(project) {
  // vitest sets watch to false only for `vitest run`; anything else is a watcher, or unknown.
  if (project?.config?.watch !== false) return () => {};
  let holder;
  try {
    holder = spawn("bash", [slotScript, "--hold", "--label", `vitest ${process.cwd()}`], {
      stdio: ["pipe", "pipe", "inherit"],
    });
  } catch {
    return () => {};
  }
  // slot.sh prints "held" once it has a slot, or once it gives up waiting; either way we go on.
  await new Promise((resolve) => {
    holder.stdout.on("data", (chunk) => {
      if (String(chunk).includes("held")) resolve();
    });
    holder.on("error", resolve);
    holder.on("exit", resolve);
  });
  // Closing stdin gives the slot back; if this process dies, stdin closes anyway.
  return () => {
    holder.stdin.end();
  };
}
