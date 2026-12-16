import { call } from "../app";
import { withAttachments, type Attachment } from "../attachLogic";
import { pngBase64 } from "../base64";
import type { Project } from "../logic";
import { isGuestIn } from "../role";

// Room messages are capped at 256 KiB after sealing and base64 encoding. Leave space for the question and its context.
const ROOM_IMAGE_LIMIT = 160 * 1024;

async function fitRoomImage(picture: string): Promise<string> {
  if (picture.length <= ROOM_IMAGE_LIMIT) return picture;
  const image = new Image();
  image.src = picture;
  await image.decode();
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d");
  if (context) {
    const longest = Math.max(image.naturalWidth, image.naturalHeight, 1);
    for (let size = Math.min(640, longest); size >= 1; size = Math.floor(size * 0.75)) {
      canvas.width = Math.max(1, Math.round(image.naturalWidth * size / longest));
      canvas.height = Math.max(1, Math.round(image.naturalHeight * size / longest));
      context.fillStyle = "#fff";
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      const jpeg = canvas.toDataURL("image/jpeg", 0.85);
      if (jpeg.startsWith("data:image/jpeg;base64,") && jpeg.length <= ROOM_IMAGE_LIMIT) return jpeg;
    }
  }
  throw new Error("Couldn't fit the image in the room message.");
}

/** An invited person can include an image in the question without a file on the owner's Mac. */
export async function attachQuestionImage(project: Project, text: string, name: string, picture: string, roomPicture?: string): Promise<string> {
  if (isGuestIn(project.id)) {
    const alt = roomPicture ? "Screenshot" : name.replace(/[\[\]\r\n]/g, " ");
    return `${text}\n\n![${alt}](${roomPicture ?? await fitRoomImage(picture)})`;
  }
  const path = await call<string>("drawing_save", { png: pngBase64(picture) });
  const file = await call<Attachment>("chat_attach", { id: project.id, path });
  return withAttachments(text, [{ ...file, name }]);
}
