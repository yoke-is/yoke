const EMBEDDED_IMAGE = /!\[([^\]\r\n]*)\]\((?:data:image\/[\w.+-]+;base64,[A-Za-z0-9+/]+={0,2}|yoke-image:[A-Za-z0-9]+(?:\.\d+)+)\)/gi;

/** A message's words with each picture in them as its caption, for a place that can't show it: no
 *  local reference or image bytes. */
export const imageCaptions = (text: string): string =>
  text.replace(EMBEDDED_IMAGE, (_image, caption: string) => `[Image: ${caption || "image"}]`);
