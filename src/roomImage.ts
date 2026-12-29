// Room messages are capped at 256 KiB after sealing and base64 encoding. Leave space for the message text and its context.
export const ROOM_IMAGE_LIMIT = 160 * 1024;

/** `picture` as a data URL of at most `limit` characters: as it is when it fits, otherwise a JPEG,
 *  first at a lower quality and then smaller, so text in a screenshot stays as sharp as it can. */
export async function fitRoomImage(picture: string, limit = ROOM_IMAGE_LIMIT): Promise<string> {
  if (picture.length <= limit) return picture;
  const image = new Image();
  image.src = picture;
  await image.decode();
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d");
  if (context) {
    const longest = Math.max(image.naturalWidth, image.naturalHeight, 1);
    for (let size = Math.min(1440, longest); size >= 1; size = Math.floor(size * 0.8)) {
      canvas.width = Math.max(1, Math.round(image.naturalWidth * size / longest));
      canvas.height = Math.max(1, Math.round(image.naturalHeight * size / longest));
      context.fillStyle = "#fff";
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      for (const quality of [0.85, 0.7, 0.55]) {
        const jpeg = canvas.toDataURL("image/jpeg", quality);
        if (jpeg.startsWith("data:image/jpeg;base64,") && jpeg.length <= limit) return jpeg;
      }
    }
  }
  throw new Error("Couldn't fit the image in the message.");
}

/** The most pictures one room message carries, and what each still has beside the others and the
 *  text files: 32 KiB, enough for a readable screenshot. */
export const ROOM_PICTURES = 5;
const PICTURE_ROOM = ROOM_IMAGE_LIMIT / ROOM_PICTURES;
export const TOO_MANY_PICTURES = `A message can carry ${ROOM_PICTURES} pictures. Send the rest in another message.`;

/** The most bytes a room message's text files may hold, as `MAX_MESSAGE_TEXT` in capture.rs: an
 *  agent's Mac takes the whole message as one command argument, which Linux limits to 128 KiB. */
const ROOM_TEXT_LIMIT = 96 * 1024;
const bytes = (text: string): number => new TextEncoder().encode(text).length;
/** What `text` adds to a room message, its line breaks and quotes escaped. */
export const roomTextSize = (text: string): number => bytes(JSON.stringify(text));
const total = (sizes: number[]) => sizes.reduce((a, b) => a + b, 0);

/** Why a room message that carries `texts` and `pictures` pictures can't also take `added`, a text
 *  file or (without `text`) a picture; "" when it can. */
export function roomRefusal(texts: string[], pictures: number, added: { name: string; text?: string }): string {
  const all = added.text === undefined ? texts : [...texts, added.text];
  const count = added.text === undefined ? pictures + 1 : pictures;
  if (count > ROOM_PICTURES) return TOO_MANY_PICTURES;
  if (total(all.map(bytes)) <= ROOM_TEXT_LIMIT && total(all.map(roomTextSize)) + count * PICTURE_ROOM <= ROOM_IMAGE_LIMIT) return "";
  return texts.length || pictures
    ? `${added.name} doesn't fit beside what's attached. Send it in another message.`
    : `${added.name} is too big: a message can carry about ${ROOM_TEXT_LIMIT >> 10} KB of text files.`;
}

/** Several pictures for one room message: each fitted to an equal share of the message's room, less
 *  what its text files take. */
export async function fitRoomImages(pictures: string[], fit = fitRoomImage, texts = 0): Promise<string[]> {
  if (pictures.length > ROOM_PICTURES) throw new Error(TOO_MANY_PICTURES);
  const share = Math.floor((ROOM_IMAGE_LIMIT - texts) / Math.max(1, pictures.length));
  return Promise.all(pictures.map((picture) => fit(picture, share)));
}
