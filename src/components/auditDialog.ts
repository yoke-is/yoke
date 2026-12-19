// The Audit log dialog: everything that happened in a project, newest first, with who acted,
// whose agent it was, the approval in force and what it links to. Host only; read-only.
import { call } from "../app";
import { h } from "../dom";
import type { Project, UiError } from "../logic";
import { auditRows, brokenText, type AuditLog } from "../auditLogic";

const message = (e: unknown) => (e && typeof e === "object" && "message" in e ? String((e as UiError).message) : String(e));

export function auditForm(p: Project): HTMLElement {
  const root = h("div", { class: "audit-log" }, h("p", { class: "help" }, "Loading…"));
  void (async () => {
    let log: AuditLog;
    try {
      log = await call<AuditLog>("audit_log", { id: p.id });
    } catch (e) {
      root.replaceChildren(h("p", { class: "help", role: "alert" }, `Couldn't read the audit log: ${message(e)}`));
      return;
    }
    const rows = auditRows(log);
    const broken = brokenText(log);
    root.replaceChildren(
      h("p", { class: "help" }, "What happened in this project, kept on this Mac. Each entry carries a fingerprint of the one before it, so an earlier entry changed or removed later shows here. Removing the latest entries doesn't."),
      ...(broken ? [h("p", { class: "error", role: "alert" }, broken)] : []),
      rows.length
        ? h("ol", { class: "audit-rows" }, ...rows.map((r) => h(
            "li",
            { class: "audit-row" },
            h("div", { class: "audit-head" }, h("time", { datetime: new Date(r.at).toISOString() }, new Date(r.at).toLocaleString()), h("span", { class: "audit-action" }, r.action)),
            r.who ? h("div", { class: "audit-who" }, r.who) : null,
            r.terms || r.link ? h("div", { class: "audit-terms" }, [r.terms, r.link].filter(Boolean).join(" · ")) : null,
          )))
        : h("p", { class: "help" }, "Nothing has happened in this project yet."),
    );
  })();
  return root;
}
