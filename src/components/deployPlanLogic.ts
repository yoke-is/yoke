/** What a deploy of a folder sends, as `site_deploy::plan` works it out (`site_deploy::Shown`):
 * the folder published, relative to the project (empty for the project folder, or for a Worker
 * with no assets folder), or null with nothing to deploy and `refused` saying why when it can. */
export interface Sends { site: string | null; worker?: string | null; refused?: string | null; without_worker?: string | null }

/** The Deploy tab's line for what the next deploy sends. */
export function sendsLine(v: Sends): string {
  if (v.site === null) return v.refused ?? "No site found. Add an index.html, or build into dist, build, out or public.";
  const site = v.site ? `${v.site}/` : "the project folder";
  if (v.without_worker) return `Publishes ${site} without the Worker in ${v.without_worker}: Yoke's server can't host a project's own Worker yet. New previews are Permissioned.`;
  if (v.worker) return `Builds the Worker in ${v.worker} with the project's own wrangler, then publishes it${v.site ? ` with ${v.site}/` : ""}. New previews are Permissioned.`;
  return `Publishes ${site}. New previews are Permissioned.`;
}
