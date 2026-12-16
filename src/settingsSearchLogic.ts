/** One thing Settings' search box can find: a section, or a setting inside one. */
export interface SettingEntry {
  section: string;
  label: string;
  /** Help text that explains the setting. */
  description: string;
  isSection?: boolean;
}

/** The entries holding every word of `query`, in their label, description or section's name,
 *  in the order given (a section before the settings inside it). */
export function matchSettings<T extends SettingEntry>(entries: T[], query: string): T[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  return entries.filter((e) => {
    const text = `${e.section} ${e.label} ${e.description}`.toLowerCase();
    return words.every((w) => text.includes(w));
  });
}
