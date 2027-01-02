// Room messages are capped at 256 KiB after sealing and base64 encoding. Leave space for the message text and its context.
export const ROOM_IMAGE_LIMIT = 160 * 1024;

/** `picture` as a data URL of at most `limit` characters: as it is when it fits, otherwise a JPEG,
 *  first at a lower quality and then smaller, so text in a screenshot stays as sharp as it can. */
export async function fitRoomImage(picture: string, limit = ROOM_IMAGE_LIMIT): Promise<string> {
  // The kinds a message can show; any other (HEIC, TIFF) is drawn as a JPEG.
  if (picture.length <= limit && /^data:image\/(png|jpeg|gif|webp);/.test(picture)) return picture;
  const image = new Image();
  image.src = picture;
  await image.decode().catch(() => { throw new Error("Couldn't read it as a picture."); });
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

/** The most pictures one room message carries: each still has 32 KiB, enough for a readable screenshot. */
export const ROOM_PICTURES = 5;
export const TOO_MANY_PICTURES = `A message can carry ${ROOM_PICTURES} pictures. Send the rest in another message.`;

/** Several pictures for one room message, the smallest file first: each fitted to an equal share of
 *  the room left, so what a simple picture doesn't need goes to a detailed one. */
export async function fitRoomImages(pictures: string[], fit = fitRoomImage): Promise<string[]> {
  if (pictures.length > ROOM_PICTURES) throw new Error(TOO_MANY_PICTURES);
  const fitted: string[] = [];
  let room = ROOM_IMAGE_LIMIT, left = pictures.length;
  for (const [n, picture] of [...pictures.entries()].sort(([, a], [, b]) => a.length - b.length)) {
    fitted[n] = await fit(picture, Math.floor(room / left--));
    room -= fitted[n].length;
  }
  return fitted;
}
