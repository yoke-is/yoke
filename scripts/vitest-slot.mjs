// vitest globalSetup: hold one machine-wide heavy-work slot (scripts/slot.sh) for the whole run,
// so many agents starting test runs at once queue instead of swamping a shared Mac.
// It never fails a run: if the slot can't be taken, the run goes ahead without one. Watch mode
// takes no slot, since an idle watcher would hold it for the whole session.
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { availableParallelism, loadavg } from "node:os";
import { fileURLToPath } from "node:url";

const slotScript = fileURLToPath(new URL("./slot.sh", import.meta.url));

/** What to print after a run whose peak load average passed the core count, or null. */
export function loadNote(loads, cores) {
  const peak = Math.max(...loads);
  if (peak <= cores) return null;
  return `Machine load reached ${Math.round(peak)} on ${cores} cores during this run: a timing test that failed may only be slow. Rerun the failing files alone before trusting the failure. If your branch changes code such a test uses, passing alone doesn't clear it: compare with main in one command, so that both runs share a slot and the same load: scripts/slot.sh -- bash -c 'npx vitest run FILE >LOGS/here 2>&1 & (cd MAIN_CHECKOUT && npx vitest run FILE) >LOGS/main 2>&1; wait $!' (it exits as this branch's run did)`;
}

/** vitest's own per-test default, and the most a loaded Mac stretches it to. */
export const BASE_TIMEOUT_MS = 5000;
const MAX_TIMEOUT_MS = 60000;

/** The per-test timeout for a run starting at `load` on `cores`: vitest's default while the load
 *  is within the cores, and that many times longer for each time over, up to a minute. A test that
 *  passes alone in 5 s can take far longer while other agents' builds share the Mac. A stretched one
 *  is 1 ms over, a number no test sets by hand, so `slowTests` can tell it from a test's own. */
export function loadedTimeout(load, cores) {
  const over = Math.ceil(load / Math.max(cores, 1));
  return over > 1 ? Math.min(BASE_TIMEOUT_MS * over, MAX_TIMEOUT_MS) + 1 : BASE_TIMEOUT_MS;
}

/** What to print before a run whose timeout is past vitest's default, or null. It names no load:
 *  the load the config chose the timeout from is gone by the time this runs. */
export function timeoutNote(timeout, cores) {
  if (!(timeout > BASE_TIMEOUT_MS)) return null;
  return `This Mac's load is past its ${cores} cores, so each test may take up to ${Math.round(timeout / 1000)} s instead of ${BASE_TIMEOUT_MS / 1000} s.`;
}

/** The tests in `files`, Vitest's results, that passed in more than vitest's default timeout under this
 *  run's longer one, `timeout`, so CI may stop them. The time includes their setup and teardown hooks,
 *  which the timeout doesn't. One that sets a timeout of its own keeps it on CI, and is left out. */
export function slowTests(files, timeout) {
  if (!(timeout > BASE_TIMEOUT_MS)) return [];
  const slow = [];
  const walk = (tasks, file, names) => {
    for (const task of tasks) {
      const path = [...names, task.name];
      if (task.type === "suite") walk(task.tasks, file, path);
      else if (task.result?.state === "pass" && task.result.duration > BASE_TIMEOUT_MS && task.timeout === timeout) slow.push({ file, name: path.join(" > "), ms: task.result.duration });
    }
  };
  for (const file of files) walk(file.tasks, file.name, []);
  return slow;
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
  const report = () => {
    loadReport();
    // scripts/test-affected.mjs names the file, and reads it after the run.
    const to = process.env.YOKE_SLOW_TESTS;
    if (to) writeFileSync(to, JSON.stringify(slowTests(project.vitest.state.getFiles(), project.config.testTimeout)));
  };
  const note = timeoutNote(project.config.testTimeout, availableParallelism());
  if (note) console.warn(note);
  let holder;
  try {
    holder = spawn("bash", [slotScript, "--hold", "--label", `vitest ${process.cwd()}`], {
      stdio: ["pipe", "pipe", "inherit"],
    });
  } catch {
    return report;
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
    report();
  };
}
