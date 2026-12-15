// vitest globalSetup: hold one machine-wide heavy-work slot (scripts/slot.sh) for the whole run,
// so many agents starting test runs at once queue instead of swamping a shared Mac.
// It never fails a run: if the slot can't be taken, the run goes ahead without one. Watch mode
// takes no slot, since an idle watcher would hold it for the whole session.
import { spawn } from "node:child_process";
import { availableParallelism, loadavg } from "node:os";
import { fileURLToPath } from "node:url";

const slotScript = fileURLToPath(new URL("./slot.sh", import.meta.url));

/** What to print after a run whose peak load average passed the core count, or null. */
export function loadNote(loads, cores) {
  const peak = Math.max(...loads);
  if (peak <= cores) return null;
  return `Machine load reached ${Math.round(peak)} on ${cores} cores during this run: a timing test that failed may only be slow. Rerun the failing files alone before trusting the failure.`;
}

/** The 1-minute load average at the start and end of a run: an overloaded shared Mac fails
 *  timing tests that pass alone, and the note says so next to the failures. */
function watchLoad() {
  const start = loadavg()[0];
  return () => {
    const note = loadNote([start, loadavg()[0]], availableParallelism());
    if (note) console.warn(`\n${note}`);
  };
}

export default async function holdSlot(project) {
  // vitest sets watch to false only for `vitest run`; anything else is a watcher, or unknown.
  if (project?.config?.watch !== false) return () => {};
  const loadReport = watchLoad();
  let holder;
  try {
    holder = spawn("bash", [slotScript, "--hold", "--label", `vitest ${process.cwd()}`], {
      stdio: ["pipe", "pipe", "inherit"],
    });
  } catch {
    return loadReport;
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
    loadReport();
  };
}
