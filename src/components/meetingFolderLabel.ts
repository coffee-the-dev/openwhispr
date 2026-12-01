import type { FolderItem, MeetingDestinationContext } from "../types/electron";
import { folderPathLabel } from "./notes/shared";
const key = (name: string) => `meetingNotification.folders.${name}`;
// Every space is the user's private one, so a location is "Private" plus the folder.
export function meetingLocationLabel(
  folderName: string | null,
  t: (key: string) => string
): string {
  return `${t(key("private"))}${folderName ? ` / ${folderName}` : ""}`;
}
export function meetingFolderLabel(
  context: Pick<MeetingDestinationContext, "folders">,
  folder: FolderItem,
  t: (key: string) => string
): string {
  return meetingLocationLabel(folderPathLabel(folder, context.folders, t), t);
}
