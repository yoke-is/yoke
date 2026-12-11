// The sidebar's project status lights: every project's beads, read every
// LIGHT_MS while the window is visible (the board's own poll only covers the
// project on screen).

import { call, render, state } from "./app";
import { statusLight, type Light } from "./agentLogic";
import type { Bead } from "./boardLogic";
import { isUnreachable, type Project, type UiError } from "./logic";

export const LIGHT_MS = 15000;

/** Beads per project id: the list, or the error kind that stopped the read. */
const beads = new Map<string, Bead[] | UiError>();
/** Projects whose read is still out: a hung host skips only its own next read. */
const reading = new Set<string>();

export function lightOf(p: Project): Light | null {
  const st = state.status.get(p.id);
  const b = beads.get(p.id);
  const down = (st && typeof st === "object" && "kind" in st && isUnreachable(st)) || (b && "kind" in b && isUnreachable(b));
  return statusLight(Array.isArray(b) ? b : null, down ? p.kitchen.host : null);
}

async function readAll() {
  await Promise.allSettled(
    state.projects
      .filter((p) => !reading.has(p.id))
      .map(async (p) => {
        reading.add(p.id);
        try {
          beads.set(p.id, await call<Bead[]>("beads_list", { id: p.id }));
        } catch (e) {
          beads.set(p.id, e as UiError);
        } finally {
          reading.delete(p.id);
        }
        render();
      }),
  );
  const ids = new Set(state.projects.map((p) => p.id));
  for (const id of beads.keys()) if (!ids.has(id)) beads.delete(id);
}

/** Read now when a project has no reading yet (first load, a new project). */
export function ensureLights() {
  if (state.projects.some((p) => !beads.has(p.id) && !reading.has(p.id))) void readAll();
}

export function startLights() {
  window.setInterval(() => {
    if (!document.hidden) void readAll();
  }, LIGHT_MS);
}
