// The sidebar's project status lights: every project's agents, read every
// LIGHT_MS while the window is visible (the chat view's own refresh only
// covers the project on screen).

import { call, render, state, statusWriter } from "./app";
import { statusLight, type Light } from "./agentLogic";
import { isUnreachable, type KitchenStatus, type Project, type UiError } from "./logic";

export const LIGHT_MS = 15000;

/** Projects whose read is still out: a hung host skips only its own next read. */
const reading = new Set<string>();

export function lightOf(p: Project): Light | null {
  const st = state.status.get(p.id);
  if (!st || st === "loading") return null;
  if ("kind" in st) return isUnreachable(st) ? statusLight(null, p.kitchen.host) : null;
  return statusLight(st.agents, null);
}

async function readAll() {
  await Promise.allSettled(
    state.projects
      .filter((p) => !reading.has(p.id))
      .map(async (p) => {
        reading.add(p.id);
        const publish = statusWriter(p.id);
        try {
          publish(await call<KitchenStatus>("kitchen_status", { id: p.id }));
        } catch (e) {
          // A failed read shows only where nothing better is known, or where the host is gone.
          const had = state.status.get(p.id);
          if (!had || had === "loading" || "kind" in had || isUnreachable(e as UiError)) state.status.set(p.id, e as UiError);
        } finally {
          reading.delete(p.id);
        }
        render();
      }),
  );
}

/** Read now when a project has no reading yet (first load, a new project). */
export function ensureLights() {
  if (state.projects.some((p) => !state.status.has(p.id) && !reading.has(p.id))) void readAll();
}

export function startLights() {
  window.setInterval(() => {
    if (!document.hidden) void readAll();
  }, LIGHT_MS);
}
