import catalog from "./momentCatalog.json";

/** Labels also cover disabled candidates when an organization already detects them. */
const labels = new Map(catalog.moments.map((m) => [m.name, m.label]));
export const catalogKinds = new Set(labels.keys());
export function momentLabel(kind: string): string {
  return labels.get(kind) ?? ({ decision: "Decision", action: "Action", memory: "Memory", "request.do": "Action request", work_item: "Work item", next_steps: "Next steps" } as Record<string, string>)[kind] ?? kind.replace(/[_.]/g, " ");
}
