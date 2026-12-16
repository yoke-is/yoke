import { call } from "../app";
import { withAttachments, type Attachment } from "../attachLogic";
import { pngBase64 } from "../base64";
import type { Project } from "../logic";
import { isGuestIn } from "../role";
import { fitRoomImage } from "../roomImage";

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
