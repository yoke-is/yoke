/** The folder of a home folder that macOS guards with a permission prompt, when `path` is it or inside it. */
export function askedFolder(path: string): "Desktop" | "Documents" | "Downloads" | null {
  const name = /^(?:~|\/Users\/[^/]+)\/(Desktop|Documents|Downloads)(?:\/|$)/i.exec(path.trim())?.[1]?.toLowerCase();
  return name === "desktop" ? "Desktop" : name === "documents" ? "Documents" : name === "downloads" ? "Downloads" : null;
}
