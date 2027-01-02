import { call, render, state } from "../app";
import { roleIn } from "../role";
import { chat, replaceThread } from "../chat";
import { button, h } from "../dom";
import type { Project } from "../logic";
import type { PageMedia } from "../pageMediaLogic";
import { read } from "../messageReads";
import { publishedPages } from "../pagePublicationLogic";
import { connectionsRunning, connectionPauseReason, onStop } from "../stopSignal";
import type { ChatEvent } from "../thread";
import { packLine } from "./deployPackLogic";
import { dismissible, leave } from "./dismiss";
import { noteDeployed, readSite, type SiteState } from "./sitePreview";
import { deployWithKeys } from "./workerKeys";
import type { PageAccess } from "./pagePreview";

export function pageDeployAccess(id: string | null, guest: boolean): Pick<PageAccess, "deploy" | "publications"> {
  if (!id) return {};
  const publications = read(() => publishedPages(chat.threads.get(id) ?? []));
  const project = state.projects?.find(p => p.id === id);
  return { publications, ...(!guest && roleIn(id) === "host" && project?.kitchen.host === "local"
    ? { deploy: (page: PageMedia) => deployPage(project, page) } : {}) };
}

/** Publishing and room sharing are separate steps: retry a failed share without paying
 * for or uploading the build again. Closing or Stop invalidates late sharing work and
 * drops that retry, which lives only in this dialog, so the dialog says so before it is
 * dropped. An older deployment is never shared as is: its room binding may be stale. */
export function deployPage(project: Project, page: PageMedia): Promise<void> {
  return new Promise(resolve => {
    let site: SiteState | undefined, busy = false, reading = false, cancelled = false, deployed: string | null = null;
    const status = h("p", { role: "status" }, "Reading preview settings…");
    const facts = h("div");
    const close = button("Close", () => leave(dialog), "btn");
    const deploy = button("Deploy and share", () => void act(), "btn primary");
    const refresh = button("Refresh", () => void load(), "btn");
    const dialog = h("dialog", { class: "page-deploy-dialog", "aria-label": "Share a built preview" },
      h("h2", {}, "Share a built preview"), facts, status, h("div", { class: "page-tools" }, deploy, refresh, close));
    const unsubscribe = onStop(() => finish());
    function finish() { cancelled = true; unsubscribe(); dialog.close(); dialog.remove(); resolve(); }
    function controls() {
      deploy.disabled = busy || !site?.local || site.site === null;
      refresh.disabled = busy;
      deploy.textContent = reading ? "Reading settings…" : busy ? "Sharing…" : deployed ? "Retry sharing" : "Deploy and share";
      close.textContent = deployed ? "Close without sharing" : "Close";
    }
    const notDeployed = "The preview wasn't deployed. Try again.";
    const shareFailed = "Preview deployed, but its link wasn't shared. Retry sharing without deploying again. Closing or Stop drops this retry: sharing later uploads the build again.";
    const withRetry = (text: string) => deployed ? `${text} ${shareFailed}` : text;
    async function load() {
      if (cancelled) return;
      if (!connectionsRunning()) { status.textContent = withRetry(connectionPauseReason("reading preview settings")); return; }
      busy = reading = true; controls();
      try {
        const value = await readSite(project.id);
        if (cancelled) return;
        site = value;
        if (deployed && value.live !== deployed) deployed = null;
        // One the relay took down, or that predates its sign-in gate, starts over as a new one.
        const keeps = value.live && value.access !== "ungated" && value.pack?.state !== "down";
        facts.replaceChildren(
          h("p", {}, value.site === null ? value.refused ?? "No built site found. Build the project before deploying." : value.without_worker ? `Publishes ${value.site || "the project folder"} without the Worker in ${value.without_worker}: Yoke's server can't host a project's own Worker yet.` : value.worker ? `Builds the Worker in ${value.worker}, then publishes it${value.site ? ` with ${value.site}/` : ""}. This shares the Worker and uploaded files, not the dev server.` : `Publishes ${value.site || "the project folder"}. This shares uploaded files, not the dev server.`),
          h("p", {}, keeps ? value.access === "public" ? "The existing preview is Public: anyone with its address can open it." : value.access === "permissioned" ? "Only signed-in project members, and anyone who used a link from Use, can open this preview." : value.access === "admins" ? "Only the project's owner and Admins, signed in, and anyone who used a link from Use, can open this preview." : "The existing preview keeps its current access setting, which couldn't be read." : "New previews are Permissioned: only signed-in project members can open them."),
          h("p", {}, packLine(value.pack, !!value.live).text));
        status.textContent = !value.local ? "Deploy this project from its owner's Mac." : deployed ? shareFailed : "";
      } catch { status.textContent = withRetry("Couldn't read preview settings. Refresh to try again."); }
      finally { busy = reading = false; if (!cancelled) controls(); }
    }
    async function act() {
      if (busy || cancelled) return;
      if (!connectionsRunning()) { status.textContent = connectionPauseReason("sharing a preview"); return; }
      busy = true; controls(); status.textContent = "Sharing the preview…";
      try {
        if (!deployed) {
          // Even a deploy that failed may have reached the relay: other copies read it again.
          const entry = await deployWithKeys(project.id).finally(() => noteDeployed(project.id));
          if (cancelled) return;
          if (!entry.ok || !entry.url) { status.textContent = entry.reason || notDeployed; return; }
          deployed = entry.url;
        }
        if (cancelled || !connectionsRunning()) return;
        const event = await call<ChatEvent>("page_preview_share", { id: project.id, url: deployed,
          source: { id: page.id, url: page.publishedFrom ?? page.src, title: page.alt, revision: page.revision } });
        if (cancelled) return;
        const events = chat.threads.get(project.id) ?? [];
        if (!events.some(e => e.type === "posted" && e.id === event.id)) replaceThread(project.id, [...events, event]);
        render(); finish();
      } catch (error) {
        const err = error as { kind?: string; message?: string } | null;
        const why = (err?.kind === "invalid" || err?.kind === "stopped") && err.message ? err.message : notDeployed;
        if (!cancelled) status.textContent = deployed ? shareFailed : why;
      } finally { busy = false; if (!cancelled) controls(); }
    }
    dismissible(dialog, {
      close: finish,
      // Sharing under way, or a preview up whose link hasn't been shared yet.
      unsaved: () => (busy && !reading) || !!deployed,
      question: () => ({ title: "Close without sharing?", detail: "The preview's link won't be posted. Sharing later uploads the build again.", yes: "Close without sharing" }),
    });
    document.body.append(dialog); dialog.showModal(); controls(); void load();
  });
}
