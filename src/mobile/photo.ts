import { closesCodeFence, codeFenceMarker } from "../markdown";

/** A camera picture small enough to travel in the phone's existing 64 KiB message.
 * Repainting strips location/EXIF data; the original file never leaves the phone. */
const MAX_PHOTO = 40 * 1024;
export async function preparePhoto(file: File): Promise<string> {
  if (!file.type.startsWith("image/") || file.size > 20 * 1024 * 1024) throw new Error("Choose a photo under 20 MB.");
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode().catch(() => { throw new Error("That photo couldn't be read. Choose a JPEG or PNG photo."); });
    if (!image.naturalWidth || !image.naturalHeight || image.naturalWidth * image.naturalHeight > 64_000_000) throw new Error("That photo is too large to prepare. Choose a smaller one.");
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("That photo couldn't be prepared. Try again.");
    for (const side of [1280, 1024, 800, 640, 480, 320]) {
      const scale = Math.min(1, side / Math.max(image.naturalWidth, image.naturalHeight));
      canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
      ctx.fillStyle = "white"; ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
      for (const quality of [0.82, 0.65, 0.45]) {
        const data = canvas.toDataURL("image/jpeg", quality);
        if (data.startsWith("data:image/jpeg;base64,") && data.length <= Math.floor(MAX_PHOTO / 3) * 4 + 23) return data;
      }
    }
    throw new Error("That photo is too large to send. Try a closer crop.");
  } finally { URL.revokeObjectURL(url); }
}

/** The photo is a separate block even if the line ends with an unfinished code sample. */
export function withPhoto(text: string, photo: string): string {
  let fence: string | undefined;
  for (const line of text.split("\n")) {
    if (fence) { if (closesCodeFence(line, fence)) fence = undefined; }
    else fence = codeFenceMarker(line);
  }
  return [text.trim(), fence ?? "", `![Photo](${photo})`].filter(Boolean).join("\n\n");
}
