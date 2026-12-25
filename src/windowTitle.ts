import { call } from "./app";
import type { Project } from "./logic";

/** The window's title: the project on screen as "Name: subtitle", its name alone when it has no
 *  subtitle, and "Yoke" with none. */
export function windowTitle(p: Pick<Project, "name" | "subtitle"> | null | undefined): string {
  const [name, subtitle] = [p?.name, p?.subtitle].map((s) => (s ?? "").replace(/\s+/g, " ").trim());
  if (!name) return "Yoke";
  return subtitle ? `${name}: ${subtitle}` : name;
}

/** The last title sent; none at first, since the Mac's window keeps its title when the page reloads. */
let shown = "";
let wanted = "Yoke";
let sending = false;

/** Title the window for `p`. Called on every draw, so it asks only when the title changes. One ask
 *  is out at a time: two could finish in either order and leave the project before this one named. */
export function showWindowTitle(p: Project | null | undefined) {
  wanted = windowTitle(p);
  if (!sending) void send();
}

async function send() {
  sending = true;
  while (wanted !== shown) {
    const title = wanted;
    // A title that couldn't be set isn't asked for again until it changes.
    await call("set_title", { title }).catch(() => {});
    shown = title;
  }
  sending = false;
}
