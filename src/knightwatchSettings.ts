// Settings > Knightwatch reviews: per project, whether Knightwatch reviews each new PR head on its
// own (Automatic), only when asked (On request), or never (Off). The choice is kept in Yoke's data
// folder, never in the reviewed repository.
import { h } from "./dom";
import { state } from "./app";
import type { Project } from "./logic";
import type { Call } from "./settings";
import { settingsHelp } from "./settingsDetails";

export type KnightwatchMode = "automatic" | "on-request" | "off";

export interface KnightwatchSettings {
  /** Mode by project id; a project that isn't listed is Automatic. */
  modes: Record<string, KnightwatchMode>;
}

const MODES: [KnightwatchMode, string][] = [
  ["automatic", "Automatic"],
  ["on-request", "On request"],
  ["off", "Off"],
];

export const COST = "Uses your Codex and Claude plan; cost not measured.";

export function modeOf(s: KnightwatchSettings, project: string): KnightwatchMode {
  return s.modes[project] ?? "automatic";
}

/** The section. `projects` are read when it draws, so it follows projects added later. */
export function knightwatchSection(call: Call, projects: () => Project[]): HTMLElement | null {
  if (state.role !== "host") return null;
  const el = h("section", { class: "knightwatch" });
  let settings: KnightwatchSettings | null = null;
  let loadError = "";
  let notice = "";

  const draw = () => {
    const rows = settings
      ? projects()
          .filter((p) => !p.remote_agent)
          .map((p) => picker(p, settings!))
      : [];
    el.replaceChildren(
      h("h2", {}, "Knightwatch reviews"),
      h("p", { class: "help" }, `Reviews each PR on this Mac. ${COST}`),
      settingsHelp(
        "Automatic reviews every new head of an open PR. On request reviews only when you ask. Off never starts a review and stops retries. A pull request from a fork is never reviewed.",
        "Knightwatch uses your Codex and Claude Code sign-ins on this Mac. Reviews also need this Mac connected to GitHub and the tools that run your agents updated to version 29 or later. Until setup is ready it shows Setup needed, never a passing review.",
      ),
      h("p", { class: "setup", role: "status" }, "Setup needed"),
      ...(loadError ? [h("p", { class: "warn", role: "alert" }, loadError)] : rows),
      ...(notice ? [h("p", { class: "notice", role: "status" }, notice)] : []),
    );
  };

  const picker = (p: Project, s: KnightwatchSettings): HTMLElement => {
    const select = h("select", { "aria-label": `Knightwatch for ${p.name}` }, ...MODES.map(([value, name]) => h("option", { value }, name)));
    select.value = modeOf(s, p.id);
    select.addEventListener("change", async () => {
      const mode = select.value as KnightwatchMode;
      try {
        settings = await call<KnightwatchSettings>("set_knightwatch_mode", { project: p.id, mode });
        notice = "";
      } catch {
        // The picker goes back to the saved mode: a choice that didn't save never shows as picked.
        notice = `Couldn't save Knightwatch for ${p.name}. It stays ${MODES.find(([m]) => m === modeOf(s, p.id))![1]}.`;
      }
      draw();
    });
    return h("label", { class: "field knightwatch-mode" }, p.name, select);
  };

  call<KnightwatchSettings>("knightwatch_settings").then(
    (s) => {
      settings = { modes: s?.modes ?? {} };
      draw();
    },
    () => {
      // A guessed default could turn a saved Off back on, so nothing is offered until it reads.
      loadError = "Can't read Knightwatch settings. Fix or delete knightwatch.json in Yoke's data folder, then reopen Settings.";
      draw();
    },
  );
  draw();
  return el;
}
