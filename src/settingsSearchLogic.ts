const fields = 'input:not([type="hidden"]), select, textarea';
const status = '[role="status"], [role="alert"], p[aria-live]';
const unavailable = `[hidden], [aria-hidden="true"], ${status}`;

export interface Result {
  section: HTMLElement;
  sectionName: string;
  target: HTMLElement;
  row: HTMLElement;
  title: string;
  labelText: string;
  helpText: string;
}

export function isSettingsStatus(node: Node): boolean {
  const element = node instanceof Element ? node : node.parentElement;
  return !!element?.closest(status);
}

function isHelp(element: Element): boolean {
  return element.matches("p.help") || (element.matches("details.settings-more") &&
    element.firstElementChild?.matches("summary[aria-label]") === true);
}

// Read labels and help copy inside closed disclosures. Skip values, option lists and status text.
function copy(element: Element | null): string {
  if (!element || element.closest(unavailable)) return "";
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  const parts: string[] = [];
  while (walker.nextNode()) {
    const from = walker.currentNode.parentElement?.closest(`${unavailable}, input, textarea, select, button, svg, summary`);
    if (from && from !== element && element.contains(from)) continue;
    if (walker.currentNode.textContent?.trim()) parts.push(walker.currentNode.textContent.trim());
  }
  return parts.join(" ").replace(/\s+/g, " ");
}

function nearbyHelp(row: HTMLElement, described: Set<string>): Element[] {
  const parts: Element[] = [];
  const previous = row.previousElementSibling;
  if (previous && isHelp(previous) && !described.has(previous.id) && previous.previousElementSibling?.matches("h2, h3, h4")) {
    parts.push(previous);
  }
  for (let next = row.nextElementSibling; next && isHelp(next); next = next.nextElementSibling) {
    if (!described.has(next.id)) parts.push(next);
  }
  return parts;
}

function references(element: HTMLElement, attribute: "aria-labelledby" | "aria-describedby"): string {
  return (element.getAttribute(attribute)?.match(/\S+/g) ?? [])
    .map((id) => copy(element.ownerDocument.getElementById(id))).join(" ");
}

const normalized = (text: string): string => text.toLowerCase().replace(/['’]/g, "").match(/[\p{L}\p{N}]+/gu)?.join(" ") ?? "";

function indexSection(section: HTMLElement): Result[] {
  const heading = section.querySelector<HTMLElement>("h2");
  const sectionName = copy(heading);
  if (!heading || !sectionName) return [];

  const result = (target: HTMLElement, row: HTMLElement, title: string, label: string, help: string[]): Result => ({
    section, sectionName, target, row, title, labelText: normalized(`${title} ${label}`), helpText: normalized(help.join(" ")),
  });
  const described = new Set([...section.querySelectorAll("[aria-describedby]")]
    .flatMap((part) => part.getAttribute("aria-describedby")?.match(/\S+/g) ?? []));
  const attached = new Set<Element>();
  const results: Result[] = [];
  for (const target of section.querySelectorAll<HTMLElement>(`h3, h4, summary, ${fields}, button, .field:not(label)`)) {
    if (target.closest(unavailable)) continue;
    if (target.matches('details.settings-more > summary[aria-label]')) continue;
    if (target.matches("button") && target.closest("label")) continue;
    if (target.matches("button.help-ask")) continue;
    if (target.matches(".field:not(label)") && target.querySelector(fields)) continue;
    const label = target instanceof HTMLInputElement || target instanceof HTMLSelectElement || target instanceof HTMLTextAreaElement
      ? target.labels?.[0] ?? null : null;
    const declared = target.getAttribute("aria-label") || references(target, "aria-labelledby");
    const primaryLabel = label?.querySelector(fields) === target ? label : null;
    const displayed = target.matches(fields) ? copy(primaryLabel) : copy(target);
    const title = displayed || declared;
    if (!title) continue;

    const row = label ?? target;
    const block = row.closest<HTMLElement>(".row, .field, .check") ?? row;
    const helpNodes = [...row.querySelectorAll(":scope > p.help"), ...nearbyHelp(row, described)];
    if (block !== row) helpNodes.push(...nearbyHelp(block, described));
    for (const part of helpNodes) attached.add(part);
    const help = [references(target, "aria-describedby"), ...helpNodes.map(copy)];
    if (target.matches("summary") && target.parentElement) {
      help.push(...[...target.parentElement.querySelectorAll("p.help, dd")].map(copy));
    }
    results.push(result(target, row, title, declared, help));
  }
  const sectionHelp = [...section.children].filter((part) => isHelp(part) && !described.has(part.id) && !attached.has(part)).map(copy);
  return [result(heading, heading, sectionName, "", sectionHelp), ...results];
}

export function findSettings(sections: HTMLElement[], query: string): Result[] {
  const terms = normalized(query).match(/\S+/g) ?? [];
  if (!terms.length) return [];
  return sections.flatMap(indexSection).filter((item) =>
    terms.every((term) => item.labelText.includes(term) || item.helpText.includes(term)));
}
