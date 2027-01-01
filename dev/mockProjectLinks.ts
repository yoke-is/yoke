// The mock's links between projects, answering as the core does. `mode` is ?projectlinks: null without
// the flag, as in a released build, or "admin" for someone who is an Admin of each project.
import type { LinksView, ProjectLink, ShareData } from "../src/components/projectLinks";

const settings = new Map<string, ShareData>([["mock-launch", "owner"], ["mock-secret", "none"]]);
const others = [{ id: "mock-plans", name: "Plans" }, { id: "mock-launch", name: "Launch" }, { id: "mock-secret", name: "Quiet" }];
let links = [
  { id: "lnk_1", reader: "01SEEDLOCAL", source: "mock-launch", by: "m0", by_name: "Priya Nair", at: 1_767_000_000_000 },
  { id: "lnk_2", reader: "01SEEDLOCAL", source: "mock-secret", by: "", by_name: "Me", at: 1_767_000_000_000 },
];

export function projectLinksMock(cmd: string, a: Record<string, string>, mode: string | null, listed: { id: string; name: string }[]): LinksView {
  if (mode === null) return { on: false };
  const admin = mode === "admin";
  const projects = [...listed, ...others];
  const share = (id: string) => settings.get(id) ?? "admins";
  const offered = (id: string) => id !== a.project && !links.some((l) => l.reader === a.project && l.source === id) && (admin ? share(id) === "admins" : share(id) !== "none");
  if (cmd === "project_links_set") settings.set(a.project, a.share_data as ShareData);
  if (cmd === "project_link_add") {
    if (!offered(a.source)) throw { kind: "refused", message: "You can't link that project." };
    links.push({ id: `lnk_${Date.now()}`, reader: a.project, source: a.source, by: admin ? "m0" : "", by_name: admin ? "Priya Nair" : "Me", at: Date.now() });
  }
  if (cmd === "project_link_remove") links = links.filter((l) => l.id !== a.id);
  return {
    on: true, share_data: share(a.project), may_set: !admin,
    links: links.filter((l) => l.reader === a.project || l.source === a.project).map((l): ProjectLink => {
      const [way, project] = l.reader === a.project ? ["reads" as const, l.source] : ["read_by" as const, l.reader];
      const paused = share(l.source) === "none" ? "locked" : share(l.source) === "owner" && l.by ? "owner_only" : null;
      return { id: l.id, way, project, name: projects.find((p) => p.id === project)?.name ?? project, by_name: l.by_name, at: l.at, paused, may_remove: true };
    }),
    offers: projects.filter((p) => offered(p.id)).map((p) => ({ project: p.id, name: p.name })),
    left_out: "elsewhere",
  };
}
