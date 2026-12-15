/** Keep explanatory settings copy available without filling the default view. */
export function settingsDetails(label: string, ...content: (Node | string)[]): HTMLDetailsElement {
  const details = document.createElement("details");
  details.className = "settings-more";
  const context = typeof content[0] === "string" ? content[0] : content[0]?.textContent ?? "";
  const key = `${label}\n${context}`;
  details.dataset.settingsCopy = key;
  // A redraw replaces its nodes, but keeps the person's disclosure choice.
  const previous = [...document.querySelectorAll<HTMLDetailsElement>("details.settings-more")]
    .find((item) => item.dataset.settingsCopy === key);
  details.open = previous?.open ?? false;
  const summary = document.createElement("summary");
  summary.textContent = label;
  summary.setAttribute("aria-label", label === "More" ? `More: ${context.split(". ")[0]}` : label);
  details.append(summary, ...content);
  return details;
}

export function settingsHelp(...paragraphs: string[]): HTMLDetailsElement {
  return settingsDetails("More", ...paragraphs.map((text) => {
    const paragraph = document.createElement("p");
    paragraph.className = "help";
    paragraph.textContent = text;
    return paragraph;
  }));
}
