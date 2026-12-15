let settingsRoot: HTMLElement | null = null;

/** Limit disclosure restoration to the current Settings view. */
export function bindSettingsDetails(root: HTMLElement | null) { settingsRoot = root; }

/** Keep explanatory settings copy available without filling the default view. */
export function settingsDetails(label: string, ...content: (Node | string)[]): HTMLDetailsElement {
  return keyedSettingsDetails(label, label, ...content);
}

export function keyedSettingsDetails(key: string, label: string, ...content: (Node | string)[]): HTMLDetailsElement {
  const details = document.createElement("details");
  details.className = "settings-more";
  details.dataset.settingsCopy = key;
  const previous = [...settingsRoot?.querySelectorAll<HTMLDetailsElement>("details.settings-more") ?? []]
    .find((item) => item.dataset.settingsCopy === key);
  details.open = previous?.open ?? false;
  const summary = document.createElement("summary");
  summary.textContent = label;
  const context = typeof content[0] === "string" ? content[0] : content[0]?.textContent ?? "";
  if (label === "More" && context) summary.setAttribute("aria-label", `More: ${context.split(". ")[0].slice(0, 80)}`);
  details.append(summary, ...content);
  return details;
}

export function settingsHelp(...paragraphs: string[]): HTMLDetailsElement {
  return keyedSettingsDetails(paragraphs.join("\n"), "More", ...paragraphs.map((text) => {
    const paragraph = document.createElement("p");
    paragraph.className = "help";
    paragraph.textContent = text;
    return paragraph;
  }));
}
