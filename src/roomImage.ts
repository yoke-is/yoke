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

/** The most a room message's text files may take of `ROOM_IMAGE_LIMIT`, as `roomTextSize` counts:
 *  the pictures beside them keep the rest, and an agent's Mac takes the whole message as one
 *  command argument, which Linux limits to 128 KiB. */
export const ROOM_TEXT_LIMIT = 96 * 1024;
/** What `text` adds to a room message: its bytes, with the line breaks and quotes escaped. */
export const roomTextSize = (text: string): number => new TextEncoder().encode(JSON.stringify(text)).length;

/** The most pictures one room message carries: each still has 32 KiB, enough for a readable screenshot. */
export const ROOM_PICTURES = 5;
export const TOO_MANY_PICTURES = `A message can carry ${ROOM_PICTURES} pictures. Send the rest in another message.`;

/** Several pictures for one room message: each fitted to an equal share of the message's room, less
 *  what its text files take. */
export async function fitRoomImages(pictures: string[], fit = fitRoomImage, texts = 0): Promise<string[]> {
  if (pictures.length > ROOM_PICTURES) throw new Error(TOO_MANY_PICTURES);
  const share = Math.floor((ROOM_IMAGE_LIMIT - texts) / Math.max(1, pictures.length));
  return Promise.all(pictures.map((picture) => fit(picture, share)));
}
