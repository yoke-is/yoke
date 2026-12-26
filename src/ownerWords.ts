/** `text` with the project's owner called by `name` where it says "the owner", "the project owner" or, as
 *  an older Yoke does, "the host"; as it is while no name is known. For Yoke's own words only, never
 *  what a person wrote. */
export function ownerWords(text: string, name: string | null | undefined): string {
  const known = name?.trim();
  return known ? text.replace(/\b[Tt]he (?:project owner|owner|project host|host)(?![\w-]| Mac\b)/g, () => known) : text;
}
