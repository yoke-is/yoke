import { cleanupStatus, runLine, type CleanupState } from "./buildCleanupLogic";
import { h } from "./dom";
import type { Call } from "./settings";
import { settingsHelp } from "./settingsDetails";

/** Settings → Disk space: whether finished work's build output is cleared, and what each run did. */
export function buildCleanupSection(call: Call): HTMLElement {
  const status = h("p", { class: "help", role: "status" });
  const runs = h("ul", { class: "cleanup-runs" });
  runs.hidden = true;
  void (async () => {
    try {
      const state = await call<CleanupState>("build_cleanup_state");
      status.textContent = cleanupStatus(state);
      runs.replaceChildren(...state.runs.map((r) => h("li", {}, runLine(r, Date.now()))));
      runs.hidden = !state.runs.length;
    } catch {
      status.textContent = "Yoke couldn't read what it cleared.";
    }
  })();
  return h("section", { class: "build-cleanup" },
    h("h2", {}, "Disk space"),
    h("p", { class: "help" }, "Yoke clears the build output of finished work on each Mac your projects run on, while Autonomy lets high-risk actions go without asking, as Senior and YOLO do."),
    settingsHelp(
      "Once a day Yoke looks at the git worktrees your agents work in. It removes only src-tauri/target and node_modules, and only when the worktree's PR is merged, the tasks its commits cite are closed, it has no unsaved changes, and nothing is running in it. Packages must also be unchanged for two days. Anything it can't check stays.",
      "Source files and the worktrees stay. Each folder goes whole: the next build or npm ci makes it again, but not a file you saved in it yourself. Stop ends it: a folder it is still checking is left whole, and one it was already deleting stays with part of it gone. Each removal, and why a run couldn't check everything, is in build-cleanups.jsonl in Yoke's folder.",
    ),
    status, runs);
}
