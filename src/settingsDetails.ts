/** Keep explanatory settings copy available without filling the default view. */
export function settingsDetails(label: string, ...content: (Node | string)[]): HTMLDetailsElement {
  const details = document.createElement("details");
  details.className = "settings-more";
  const summary = document.createElement("summary");
  summary.textContent = label;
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
